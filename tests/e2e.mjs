#!/usr/bin/env node
/**
 * KALAPA — end-to-end checks for the built offline page.
 *
 *   node tests/e2e.mjs            (starts its own server on :4179)
 *
 * Covers: static offline deliverable rules (no external URLs, local assets +
 * vendored Three.js present), layered visual states, wheel/keyboard/touch input
 * state machine (hero scrub → handoff → suppression → queue → cooldown),
 * carousel controls, lazy story video, idle compositing, reduced motion,
 * the 25 fps fallback pipeline and mobile / tablet layouts. Every browser
 * context blocks non-local requests to prove the page works offline.
 */
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = join(ROOT, 'tests', 'shots');
const PORT = Number(process.env.TEST_PORT || 4179);
const URL = `http://localhost:${PORT}/`;

const localAsset = (p) => URL + 'assets/' + p;
const localVendor = (p) => URL + 'vendor/' + p;
const HERO_POSTER_URL = localAsset('images/hero-poster.png');
const STORY_POSTER_URL = localAsset('images/story-poster.png');
const STORY_VIDEO_URL = localAsset('videos/story-loop.mp4');
const CLIP_A_60 = localAsset('videos/clip-a-60.mp4');
const CLIP_B_60 = localAsset('videos/clip-b-60.mp4');
const CLIP_A_25 = localAsset('videos/clip-a-25.mp4');
const CLIP_B_25 = localAsset('videos/clip-b-25.mp4');
const CHUNKS_URL = localAsset('images/chunks-sheet.png');
const THREE_CORE = localVendor('three/build/three.module.js');
const THREE_ADDONS = localVendor('three/examples/jsm/');

const FLAVOURS = [
  { name: 'Classic', ink: 'rgb(235, 190, 124)', desc: 'Fresh coconut milk and eggs, stirred until silky.' },
  { name: 'Pandan', ink: 'rgb(174, 212, 130)', desc: 'Fresh pandan leaves, stirred in for a soft green perfume.' },
  { name: 'Gula Melaka', ink: 'rgb(217, 150, 94)', desc: 'Dark palm sugar, cooked low until deep and glossy.' },
  { name: 'Coffee', ink: 'rgb(207, 160, 122)', desc: 'Slow-roasted kopi beans folded into silky kaya.' },
  { name: 'Salted', ink: 'rgb(244, 237, 223)', desc: 'A pinch of sea salt over fresh coconut cream.' },
  { name: 'Ube', ink: 'rgb(190, 146, 242)', desc: 'Purple yam, cooked low until smooth and velvety.' },
];

/* ----------------------------------------------------------------- harness */

const results = [];
let suiteName = '';
function suite(name) {
  suiteName = name;
  console.log(`\n── ${name}`);
}
function fmt(v) {
  if (typeof v === 'string') return v.length > 240 ? v.slice(0, 240) + '…' : v;
  try { return JSON.stringify(v); } catch { return String(v); }
}
function check(cond, msg, detail) {
  const ok = !!cond;
  results.push({ suite: suiteName, msg, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${msg}${ok ? '' : `  → got ${fmt(detail)}`}`);
  return ok;
}
function eq(actual, expected, msg) {
  return check(actual === expected, msg, `expected ${fmt(expected)}, got ${fmt(actual)}`);
}
function near(actual, expected, tol, msg) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tol;
  return check(ok, msg, `expected ${expected} ± ${tol}, got ${actual}`);
}
function between(actual, lo, hi, msg) {
  const ok = Number.isFinite(actual) && actual >= lo && actual <= hi;
  return check(ok, msg, `expected ${lo}..${hi}, got ${actual}`);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('Chrome not found. Set CHROME_PATH to a Chrome/Chromium executable.');
}

async function startServer() {
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'serve.mjs')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(URL, { method: 'HEAD' });
      if (res.ok) return child;
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill();
  throw new Error(`server did not start on ${URL}`);
}

/* ---------------------------------------------------------- page utilities */

async function openPage(browser, contextOptions) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  const errors = [];
  const warnings = [];
  const requests = [];
  const failed = [];
  const external = [];
  // Offline guard: the page must work with every non-local request blocked.
  await ctx.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(URL) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    external.push(u);
    return route.abort();
  });
  page.on('console', (m) => {
    const text = m.text();
    if (m.type() === 'error') errors.push(text);
    else if (m.type() === 'warning' && !/GL Driver Message|GPU stall|KHR_parallel_shader_compile/.test(text)) warnings.push(text);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requests.push(r.url()));
  page.on('requestfailed', (r) => {
    const reason = (r.failure() && r.failure().errorText) || '';
    if (!/ERR_ABORTED/.test(reason)) failed.push(`${r.url()} ${reason}`);
  });
  return { ctx, page, errors, warnings, requests, failed, external };
}

async function installHelpers(page) {
  await page.evaluate(() => {
    const stage = document.getElementById('stage');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const E = {
      wheel(dy, mode = 0) {
        const e = new WheelEvent('wheel', { deltaY: dy, deltaMode: mode, bubbles: true, cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      },
      key(key, code, target) {
        const el = typeof target === 'string' ? document.querySelector(target) : (target || window);
        const ev = new KeyboardEvent('keydown', { key, code: code || key, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        return ev.defaultPrevented;
      },
      touch(type, id, x, y, target) {
        const t = new Touch({ identifier: id, target: target || stage, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y });
        const ended = type === 'touchend' || type === 'touchcancel';
        const ev = new TouchEvent(type, {
          bubbles: true, cancelable: true,
          touches: ended ? [] : [t],
          targetTouches: ended ? [] : [t],
          changedTouches: [t],
        });
        (target || stage).dispatchEvent(ev);
        return ev.defaultPrevented;
      },
    };
    window.__e2e = E;
    window.__e2eSleep = sleep;
    window.__e2eWait = async (cond, limit = 6000, step = 10) => {
      const t0 = performance.now();
      while (!cond()) {
        if (performance.now() - t0 > limit) return false;
        await sleep(step);
      }
      return true;
    };
    window.__e2eFrames = (n = 2) => new Promise((resolve) => {
      let i = 0;
      const tick = () => { if (++i >= n) resolve(); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    window.__e2eInfo = () => {
      const k = window.__kalapa;
      return {
        T: k.T, Tt: k.Tt, idle: k.idle, queued: k.queued,
        heroP: k.heroP, heroTarget: k.heroTarget, heroMode: k.heroMode,
      };
    };
  });
}

const snapLayers = (page) => page.evaluate(() => window.__kalapa.layers);

// Sets T on the live page and waits for the app's rAF loop to paint the new
// state (headless SwiftShader can stall a frame for several hundred ms).
async function applyT(page, t, frames = 2) {
  await page.evaluate((v) => window.__kalapa.setT(v), t);
  if (frames > 0) {
    await page.evaluate((n) => new Promise((resolve) => {
      let i = 0;
      const tick = () => { if (++i >= n) resolve(); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }), frames);
  }
}

async function waitJarReady(page, timeout = 90000) {
  await page.waitForFunction(() => window.__kalapa && window.__kalapa.jarWorld.ready, null, { timeout });
}

async function waitHeroFrame(page, timeout = 60000) {
  await page.waitForFunction(() => window.__kalapa && window.__kalapa.heroStats.hasFrame, null, { timeout });
}

async function shot(page, name, settle = 450) {
  await page.waitForTimeout(settle);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/* ---------------------------------------------------------------- static */

async function staticChecks() {
  suite('Static deliverable (index.html)');
  const html = await readFile(join(ROOT, 'index.html'), 'utf8');
  const bytes = Buffer.byteLength(html);
  between(bytes, 100 * 1024, 2 * 1024 * 1024, 'index.html is a compact self-contained page shell (100 KB – 2 MB)');
  check(!/<script[^>]+\bsrc\s*=/i.test(html), 'no external <script src> tags');
  check(!/<link[^>]+rel=["']?stylesheet/i.test(html), 'no external stylesheet links');
  eq((html.match(/@font-face/g) || []).length, 3, 'exactly three @font-face rules');
  eq((html.match(/data:font\/woff2;base64,/g) || []).length, 3, 'three WOFF2 fonts embedded as base64');
  eq((html.match(/font-display:swap/g) || []).length, 3, 'all embedded fonts use font-display: swap');
  check(!/\.woff2['")]/i.test(html.replace(/data:font\/woff2;base64,[A-Za-z0-9+/=]+/g, '')), 'no external font file URLs remain');
  check(html.includes('"three": "./vendor/three/build/three.module.js"'), 'import map maps "three" to the local vendored three@0.170.0 build');
  check(html.includes('"three/addons/": "./vendor/three/examples/jsm/"'), 'import map maps "three/addons/" to local vendored examples/jsm/');
  check(html.includes('asset("models/jar-")') && html.includes('asset("images/jars/classic.png")'), 'jar GLBs and label stills resolve to local assets/ paths');
  for (const [label, rel] of [
    ['hero poster', 'images/hero-poster.png'],
    ['story poster', 'images/story-poster.png'],
    ['coconut chunk sheet', 'images/chunks-sheet.png'],
    ['60 fps clip A', 'videos/clip-a-60.mp4'],
    ['60 fps clip B', 'videos/clip-b-60.mp4'],
    ['25 fps clip A', 'videos/clip-a-25.mp4'],
    ['25 fps clip B', 'videos/clip-b-25.mp4'],
    ['story loop', 'videos/story-loop.mp4'],
  ]) {
    check(html.includes(`"${rel}"`), `${label} references local assets/${rel}`);
  }
  check(html.includes('__CACHE_WORKER_SRC__') === false, 'worker source has been inlined (no build-time define left)');
  check(/new Worker\(/.test(html) && /requestVideoFrameCallback/.test(html), 'WebCodecs cache worker + rVFC 25 fps fallback present');
  check(!/react|vue|jquery|gsap|lottie/i.test(html.slice(html.indexOf('<script>\n') >= 0 ? html.indexOf('<script>\n') : 0)), 'no framework / animation library bundled');

  // Offline: the built page must contain no external URL literals at all.
  const urls = [...html.matchAll(/https?:\/\/[^\s"'`)<>\\]+/g)].map((m) => m[0]);
  eq(urls.length, 0, 'no external http(s) URLs remain in the built page');
  if (urls.length) console.log('    external URLs:', urls.slice(0, 8));

  // Offline: every local runtime file must exist next to index.html.
  const requiredFiles = [
    'assets/images/hero-poster.png',
    'assets/images/story-poster.png',
    'assets/images/chunks-sheet.png',
    ...['classic', 'pandan', 'gula', 'coffee', 'salted', 'ube'].flatMap((k) => [
      `assets/images/jars/${k}.png`,
      `assets/models/jar-${k}.glb`,
    ]),
    'assets/videos/clip-a-60.mp4',
    'assets/videos/clip-b-60.mp4',
    'assets/videos/clip-a-25.mp4',
    'assets/videos/clip-b-25.mp4',
    'assets/videos/story-loop.mp4',
    'vendor/three/build/three.module.js',
    'vendor/three/examples/jsm/loaders/GLTFLoader.js',
    'vendor/three/examples/jsm/utils/BufferGeometryUtils.js',
    'vendor/three/examples/jsm/libs/meshopt_decoder.module.js',
    'vendor/three/examples/jsm/environments/RoomEnvironment.js',
  ];
  const missing = requiredFiles.filter((rel) => !existsSync(join(ROOT, rel)));
  eq(missing.length, 0, `all ${requiredFiles.length} local runtime files exist under assets/ and vendor/`, missing);

  for (const f of FLAVOURS) check(html.includes(`name: "${f.name}"`), `flavour copy present: ${f.name}`);
  check(html.includes('FROM A HAWKER') && html.includes('to your weekend table') && html.includes('Shop now'), 'story copy and CTA present');
  check(html.includes('COCONUT KAYA') && html.includes('MADE BY THE SPOON'), 'headline copy present');
  return html;
}

/* ------------------------------------------------------------ desktop boot */

async function desktopBoot(page, requests, errors) {
  suite('Desktop 1440×900 — boot & layers');
  const layout = await page.evaluate(() => window.__kalapa.layout);
  eq(layout.mobile, false, 'desktop layout is not mobile');
  near(layout.U, 1, 1e-6, 'U = 1 at 1440×900');
  near(layout.frameW, 1600, 0.01, 'hero frame width 1600 (cover)');
  near(layout.frameX, -80, 0.01, 'hero frame centred horizontally');
  near(layout.frameH, 900, 0.01, 'hero frame height 900');
  near(layout.hero.x, 719.2, 0.5, 'hero jar x at 49.95% of frame width');
  near(layout.orbit.x, 720, 0.01, 'orbit jar centred x');
  near(layout.orbit.y, 409.5, 0.01, 'orbit jar y = 45.5% vh');
  near(layout.orbit.h, 420, 0.01, 'orbit jar height 420U');
  near(layout.orbit.rz, -15, 1e-9, 'orbit jar tilt −15°');
  near(layout.car.x, 720, 0.01, 'carousel centre x');
  near(layout.car.y, 405, 0.01, 'carousel centre y = 45% vh');
  near(layout.car.h, 340, 0.01, 'carousel front jar height 340U');
  near(layout.ringR, 268.8, 0.01, 'orbit ring radius 0.64 × ring jar height');

  const jar = await page.evaluate(() => window.__kalapa.jarWorld);
  check(jar.ready && jar.readyCount === 6 && !jar.error, 'six GLB jars built with labels', jar);

  await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 10000 });
  const fonts = await page.evaluate(() => ({
    cormorant: document.fonts.check('500 26px "Cormorant Garamond"'),
    parisienne: document.fonts.check('400 30px "Parisienne"'),
    figtree: document.fonts.check('400 15px "Figtree"'),
    figtree600: document.fonts.check('600 14px "Figtree"'),
    brandFamily: getComputedStyle(document.querySelector('#brand span')).fontFamily,
    flavFamily: getComputedStyle(document.getElementById('flavName')).fontFamily,
  }));
  check(fonts.cormorant && fonts.parisienne && fonts.figtree && fonts.figtree600, 'all three embedded font families are loaded', fonts);
  check(/Cormorant Garamond/.test(fonts.brandFamily), 'brand wordmark uses Cormorant Garamond', fonts.brandFamily);
  check(/Parisienne/.test(fonts.flavFamily), 'flavour name uses Parisienne', fonts.flavFamily);

  await page.waitForTimeout(250);
  const layers = await snapLayers(page);
  eq(layers.heroCv, 'visible', 'hero canvas visible at T=0');
  eq(layers.heroImg, 'hidden', 'hero poster hidden once the first worker frame is on the canvas');
  eq(layers.nav, 'visible', 'nav visible at T=0');
  eq(layers.hint, 'visible', 'SCROLL hint visible at T=0');
  for (const k of ['gl', 'story', 'dissA', 'dissB', 'glow', 'orbitBack', 'orbit', 'chunks', 'car', 'storyUI']) {
    eq(layers[k], 'hidden', `#${k} hidden at T=0`);
  }
  eq(layers.bg, 'rgb(222, 213, 196)', 'stage background is #DED5C4 at T=0');
  const hintOp = await page.evaluate(() => +getComputedStyle(document.getElementById('hint')).opacity);
  near(hintOp, 0.6, 0.01, 'hint opacity 0.6');

  const heroInfo = await page.evaluate(() => ({
    mode: window.__kalapa.heroStats.mode,
    src: document.getElementById('heroImg').currentSrc,
    drawing: (() => {
      const c = document.getElementById('heroCv');
      const x = c.getContext('2d');
      const d = x.getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    })(),
    sizes: (() => { const c = document.getElementById('heroCv'); return [c.width, c.height]; })(),
  }));
  eq(heroInfo.mode, 'worker', 'hero pipeline runs in WebCodecs worker mode on localhost');
  eq(heroInfo.src, HERO_POSTER_URL, 'hero poster uses local assets/images/hero-poster.png');
  eq(heroInfo.sizes[0], 1440, 'hero canvas backing store 1440 px wide at dpr 1');
  check(heroInfo.drawing[3] === 255 && heroInfo.drawing[0] + heroInfo.drawing[1] + heroInfo.drawing[2] > 0, 'hero canvas has painted pixels', heroInfo.drawing);

  const story = await page.evaluate(() => ({
    state: window.__kalapa.storyState,
    hasSrcAttr: document.getElementById('storyVid').hasAttribute('src'),
    hasPosterAttr: document.getElementById('storyVid').hasAttribute('poster'),
    xOrigin: document.getElementById('storyVid').crossOrigin,
    loop: document.getElementById('storyVid').loop,
    muted: document.getElementById('storyVid').muted,
    playsInline: document.getElementById('storyVid').playsInline,
  }));
  eq(story.state.entered, false, 'story video is lazy: not entered at boot');
  eq(story.hasSrcAttr, false, 'story <video> has no src attribute at boot');
  eq(story.hasPosterAttr, false, 'story <video> has no poster attribute at boot');
  eq(story.xOrigin, 'anonymous', 'story video uses crossorigin=anonymous');
  check(story.loop && story.muted && story.playsInline, 'story video is muted, looping and playsinline', story);

  const isLocalRequest = (u) => u.startsWith(URL) || u.startsWith('data:') || u.startsWith('blob:');
  const reqChecks = {
    heroPoster: requests.includes(HERO_POSTER_URL),
    anyStoryVideo: requests.some((u) => u.startsWith(STORY_VIDEO_URL)),
    anyFonts: requests.some((u) => /\.woff2(\?|$)/i.test(u)),
    anyGlb: requests.some((u) => u === localAsset('models/jar-classic.glb')),
    clipA: requests.includes(CLIP_A_60),
    allowedOnly: requests.every(isLocalRequest),
  };
  check(reqChecks.heroPoster, 'hero poster requested locally from assets/images/hero-poster.png');
  eq(reqChecks.anyStoryVideo, false, 'story video not requested before entering the story state');
  eq(reqChecks.anyFonts, false, 'no network font requests (fonts are embedded)');
  check(reqChecks.anyGlb, 'GLB jars requested locally from assets/models/');
  check(reqChecks.clipA, '60 fps hero clip A requested locally from assets/videos/clip-a-60.mp4');
  check(reqChecks.allowedOnly, 'all requests stay on the local server (plus local data/blob URLs)', requests.filter((u) => !isLocalRequest(u)));
  const localImages = requests.filter((u) => u.startsWith(localAsset('images/')));
  check(localImages.length > 0 && localImages.every((u) => /\/assets\/images\/.+\.png$/.test(u)), 'every image request loads a local PNG from assets/images/', localImages.slice(0, 4));
  check(localImages.includes(CHUNKS_URL) && localImages.includes(HERO_POSTER_URL) && localImages.some((u) => u === localAsset('images/jars/classic.png')), 'chunk sheet, hero poster and jar stills load from local assets/images/');

  const errorsNow = errors.slice();
  eq(errorsNow.length, 0, 'no console errors / page errors during boot', errorsNow);
}

/* -------------------------------------------------------- wheel state machine */

async function wheelSuite(page) {
  suite('Input — hero scrub, handoff & inertia suppression');

  const hero = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, waitFrames = window.__e2eFrames, wait = window.__e2eWait;
    const log = {};
    k.setT(0); await waitFrames(2);
    log.prevented = E.wheel(600);
    log.target0 = +k.heroTarget.toFixed(4);
    // heroP eases on rAF ticks; at boot the hero worker can stall frames for a
    // while, so wait for the ease to make progress instead of a fixed sleep.
    await wait(() => k.heroP > 0.12, 5000, 10);
    log.p0 = +k.heroP.toFixed(3);
    log.TtMid = k.Tt;
    // line-mode delta: 120 lines × 40 / 2400 = +2, clamped to 1
    log.linePrevented = E.wheel(120, 1);
    log.targetClamp = k.heroTarget;
    log.TtBeforeHandoff = k.Tt;
    // Keep streaming wheel events every ~15 ms: the stream that drove the hero
    // to the end must not carry into Tt=2. On a loaded headless machine a long
    // main-thread hitch can make the stream genuinely quiet (>= 180 ms gap =
    // fresh gesture by design), so an attempt is only valid while the stream
    // stayed unbroken after handoff; retry the stream otherwise.
    let attempt = 0, last = null;
    while (attempt < 8) {
      attempt++;
      k.setT(0); await waitFrames(2); await sleep(50);
      E.wheel(2400); // fills heroTarget to 1; the stream below keeps it there
      const t0 = performance.now();
      let prevEventAt = t0, handoffAt = -1, queuedMax = 0, ttChanged = false, handoffP = 0;
      let maxGapAfterHandoff = 0;
      while (performance.now() - t0 < 15000) {
        E.wheel(150);
        const now = performance.now();
        if (handoffAt >= 0) maxGapAfterHandoff = Math.max(maxGapAfterHandoff, now - prevEventAt);
        prevEventAt = now;
        if (handoffAt < 0 && k.Tt === 1) { handoffAt = now - t0; handoffP = k.heroP; }
        if (handoffAt >= 0) {
          queuedMax = Math.max(queuedMax, Math.abs(k.queued));
          if (k.Tt !== 1) ttChanged = true;
          if (now - t0 > handoffAt + 450 && k.T > 0) break;
        }
        await sleep(15);
      }
      last = {
        attempt,
        handoffAt: Math.round(handoffAt),
        handoffP: +handoffP.toFixed(3),
        queuedMax,
        ttChanged,
        maxGapAfterHandoff: Math.round(maxGapAfterHandoff),
        TtEnd: k.Tt,
        TEnd: +k.T.toFixed(3),
      };
      if (handoffAt >= 0 && maxGapAfterHandoff < 175) break;
    }
    Object.assign(log, last);
    return log;
  });
  eq(hero.prevented, true, 'wheel preventDefault in hero mode');
  near(hero.target0, 0.25, 1e-3, '600 px wheel → heroTarget +0.25');
  check(hero.p0 > 0.12 && hero.p0 < 0.25, 'heroP eases toward heroTarget', hero.p0);
  eq(hero.TtMid, 0, 'still at T=0 while scrubbing');
  eq(hero.linePrevented, true, 'line-mode wheel preventDefault');
  eq(hero.targetClamp, 1, 'heroTarget clamps to 1');
  eq(hero.TtBeforeHandoff, 0, 'handoff waits until heroP > 0.985');
  check(hero.handoffAt > 0 && hero.handoffP > 0.985, 'handoff begins only once heroP nears 1', hero);
  eq(hero.queuedMax, 0, 'inertia stream after handoff never queues a step');
  eq(hero.ttChanged, false, 'Tt stays 1 throughout the suppressed stream');
  check(hero.TEnd > 0 && hero.TEnd <= 1, 'T tweens 0 → 1 during handoff', hero.TEnd);

  await page.waitForFunction(() => window.__kalapa.idle && window.__kalapa.T === 1 && window.__kalapa.Tt === 1, null, { timeout: 8000 });
  const handoffDur = await page.evaluate(() => ({ T: window.__kalapa.T, Tt: window.__kalapa.Tt, queued: window.__kalapa.queued }));
  eq(handoffDur.T, 1, 'handoff arrives at T=1');
  eq(handoffDur.queued, 0, 'queue stays empty after the suppressed stream');

  await page.waitForTimeout(230);
  const fresh = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, waitFrames = window.__e2eFrames;
    E.wheel(100);
    const immediately = { Tt: k.Tt, T: +k.T.toFixed(3), queued: k.queued };
    await waitFrames(3);
    return { immediately, T: +k.T.toFixed(3), Tt: k.Tt };
  });
  eq(fresh.immediately.Tt, 2, 'first wheel after a ≥180 ms quiet gap is a fresh gesture → 1→2 fires at once');
  near(fresh.immediately.T, 1, 0.02, 'the fresh step starts from T=1');
  check(fresh.T > 1, 'T is moving toward 2', fresh.T);
  await page.waitForFunction(() => window.__kalapa.idle && window.__kalapa.T === 2 && window.__kalapa.Tt === 2, null, { timeout: 4000 });

  suite('Input — queued step, latest-intent reversal, spike detection');
  const queueSeq = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const log = {};
    k.setT(2); await sleep(240);
    E.wheel(120);              // quiet gap → fires 2→3
    log.fireTt = k.Tt; log.fireT = +k.T.toFixed(2);
    await sleep(220);
    E.wheel(120);              // fresh gesture during the 1.6 s tween → queued +1
    log.q1 = k.queued; log.ttAfterQ1 = k.Tt;
    await sleep(30);
    E.wheel(120);              // steady stream, no spike
    log.q2 = k.queued;
    await sleep(30);
    E.wheel(-400);             // momentum spike in the reverse direction → overwrite slot
    log.q3 = k.queued;
    const t0 = performance.now();
    await wait(() => k.Tt === 2, 4000, 8);
    log.revTt = k.Tt; log.revT = +k.T.toFixed(3); log.revAfter = Math.round(performance.now() - t0);
    await wait(() => k.idle && k.T === 2 && k.Tt === 2, 4000, 8);
    log.finalT = k.T; log.finalTt = k.Tt; log.queued = k.queued;
    return log;
  });
  eq(queueSeq.fireTt, 3, 'fresh wheel gesture at T=2 fires 2→3');
  eq(queueSeq.q1, 1, 'one deep queue: step requested mid-tween is held (queued = +1)');
  eq(queueSeq.q2, 1, 'steady stream does not replace the queued step');
  eq(queueSeq.q3, -1, 'reverse momentum spike overwrites the slot with the latest intent (−1)');
  eq(queueSeq.revTt, 2, 'on arrival at 3 the queued reversal fires (Tt = 2)');
  near(queueSeq.revT, 3, 0.02, 'reversal starts exactly from the integer boundary T=3');
  eq(queueSeq.finalT, 2, 'reversal completes back at T=2');
  eq(queueSeq.queued, 0, 'queue is empty after firing');

  suite('Input — carousel cooldown (1100 ms) & tween timing (750 ms)');
  const cd = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const log = {};
    k.setT(3); await sleep(80);
    // first wheel: 3→4
    E.wheel(120);
    const tFire = performance.now();
    log.ttA = k.Tt;
    await wait(() => k.idle && k.T === 4, 2500, 6);
    const tArr = performance.now();
    log.dur1 = Math.round(tArr - tFire);
    // second wheel immediately after arrival (gap > 180 ms from the first)
    E.wheel(120);
    log.queuedAfterArrive = k.queued;
    log.ttAfterArrive = k.Tt;
    log.firedImmediately = k.Tt === 5;
    await wait(() => k.Tt === 5, 3000, 5);
    const tFive = performance.now();
    log.gap = Math.round(tFive - tFire);
    log.TatFive = +k.T.toFixed(3);
    await wait(() => k.idle && k.T === 5, 2500, 6);
    log.finalT = k.T; log.finalTt = k.Tt; log.queued = k.queued;
    return log;
  });
  eq(cd.ttA, 4, 'wheel at T=3 fires 3→4');
  // 750 ms authored in rAF time. Wall clock runs from the wheel event, which
  // can land just after the frame that starts the tween, so the measured span
  // can be up to one (possibly ~40 ms headless) frame shorter than 750 ms.
  between(cd.dur1, 650, 1200, 'carousel step tween lasts ≈ 750 ms (wall clock incl. hitches)');
  eq(cd.firedImmediately, false, 'wheel right after arrival does not fire immediately (cooldown)');
  eq(cd.queuedAfterArrive, 1, 'step requested during cooldown is queued');
  eq(cd.ttAfterArrive, 4, 'Tt stays 4 during cooldown');
  between(cd.gap, 1040, 1750, 'queued step fires ~1100 ms after the previous fired step (never earlier)');
  near(cd.TatFive, 4, 0.01, 'queued step starts from the integer boundary T=4');
  eq(cd.finalT, 5, 'carousel reaches T=5');
  eq(cd.queued, 0, 'queue drained');

  suite('Input — hero keys');
  const heroKeys = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep;
    const out = {};
    k.setT(0); await sleep(80);
    out.downPrev = E.key('ArrowDown', 'ArrowDown');
    out.t1 = +k.heroTarget.toFixed(3);
    E.key('PageDown', 'PageDown'); out.t2 = +k.heroTarget.toFixed(3);
    E.key('ArrowDown', 'ArrowDown'); out.t3 = +k.heroTarget.toFixed(3);
    E.key(' ', 'Space'); out.t4 = +k.heroTarget.toFixed(3);
    out.spaceOnButton = E.key(' ', 'Space', '#basketBtn');
    out.t5 = +k.heroTarget.toFixed(3);
    E.key('ArrowUp', 'ArrowUp'); out.t6 = +k.heroTarget.toFixed(3);
    E.key('ArrowUp', 'ArrowUp'); E.key('ArrowUp', 'ArrowUp'); E.key('ArrowUp', 'ArrowUp'); E.key('ArrowUp', 'ArrowUp'); E.key('ArrowUp', 'ArrowUp');
    out.t7 = +k.heroTarget.toFixed(3);
    return out;
  });
  eq(heroKeys.downPrev, true, 'hero ArrowDown is prevented');
  near(heroKeys.t1, 0.16, 1e-3, 'ArrowDown / PageDown / Space add +0.16 to heroTarget');
  near(heroKeys.t2, 0.32, 1e-3, 'PageDown adds +0.16');
  near(heroKeys.t3, 0.48, 1e-3, 'second ArrowDown adds +0.16');
  near(heroKeys.t4, 0.64, 1e-3, 'Space adds +0.16');
  near(heroKeys.t5, 0.64, 1e-3, 'Space on a focused button does not scrub the hero');
  eq(heroKeys.spaceOnButton, false, 'Space on a button is left to the button (not prevented)');
  near(heroKeys.t6, 0.48, 1e-3, 'ArrowUp subtracts 0.16');
  eq(heroKeys.t7, 0, 'heroTarget clamps at 0');
}

/* -------------------------------------------------- buttons / flavours / keys */

async function carouselSuite(page) {
  suite('Carousel — arrows, flavours, basket');
  await applyT(page, 3);
  await page.waitForTimeout(120);
  const at3 = await page.evaluate(() => ({
    prev: document.getElementById('prevBtn').disabled,
    next: document.getElementById('nextBtn').disabled,
    basket: document.getElementById('basketBtn').disabled,
    prevPe: getComputedStyle(document.getElementById('prevBtn')).pointerEvents,
    nextPe: getComputedStyle(document.getElementById('nextBtn')).pointerEvents,
    basketPe: getComputedStyle(document.getElementById('basketBtn')).pointerEvents,
    prevOp: getComputedStyle(document.querySelector('#prevBtn svg')).opacity,
  }));
  eq(at3.prev, true, 'prev arrow disabled at T=3');
  eq(at3.next, false, 'next arrow enabled at T=3');
  eq(at3.basket, false, 'Add to basket pill enabled at T=3');
  eq(at3.prevPe, 'none', 'disabled arrow has pointer-events: none');
  eq(at3.nextPe, 'auto', 'enabled arrow accepts pointer events');
  eq(at3.basketPe, 'auto', 'pill accepts pointer events');
  near(parseFloat(at3.prevOp), 0.2, 0.03, 'disabled arrow chevron dimmed');

  await page.click('#nextBtn');
  // Wait for the app's rAF loop to actually start the tween (T leaves 3);
  // a fixed sleep can race a slow frame on a loaded headless machine.
  await page.waitForFunction(() => {
    const k = window.__kalapa;
    return k.T > 3 && k.T < 4;
  }, null, { timeout: 2500 });
  const mid = await page.evaluate(() => ({
    Tt: window.__kalapa.Tt, T: window.__kalapa.T,
    prev: document.getElementById('prevBtn').disabled,
    next: document.getElementById('nextBtn').disabled,
    nextPe: getComputedStyle(document.getElementById('nextBtn')).pointerEvents,
  }));
  eq(mid.Tt, 4, 'next arrow click steps 3→4');
  check(mid.T > 3 && mid.T < 4, 'tween is running', mid.T);
  check(mid.prev && mid.next && mid.nextPe === 'none', 'both arrows locked while the carousel is in motion', mid);
  await page.waitForFunction(() => {
    const k = window.__kalapa;
    return k.idle && k.T === 4 && k.Tt === 4 && k.flavourIndex === 1;
  }, null, { timeout: 3000 });
  await page.evaluate(() => window.__e2eFrames(1));
  const at4 = await page.evaluate(() => ({
    prev: document.getElementById('prevBtn').disabled,
    next: document.getElementById('nextBtn').disabled,
    name: document.getElementById('flavName').textContent,
    desc: document.getElementById('flavDesc').textContent,
    color: document.getElementById('flavName').style.color,
    index: window.__kalapa.flavourIndex,
    prevPe: getComputedStyle(document.getElementById('prevBtn')).pointerEvents,
  }));
  eq(at4.prev, false, 'prev arrow enabled at T=4');
  eq(at4.name, 'Pandan', 'flavour name switches to Pandan');
  eq(at4.desc, FLAVOURS[1].desc, 'flavour description switches to Pandan copy');
  eq(at4.color, 'rgb(174, 212, 130)', 'flavour name ink #AED482');
  eq(at4.index, 1, 'flavourIndex = 1');

  await page.click('#prevBtn');
  await page.waitForFunction(() => window.__kalapa.idle && window.__kalapa.T === 3 && window.__kalapa.Tt === 3, null, { timeout: 3000 });
  eq(await page.evaluate(() => document.getElementById('flavName').textContent), 'Classic', 'prev arrow returns to Classic');

  // Basket pill is a visual counter inside 3..8.
  await applyT(page, 4);
  await page.waitForTimeout(120);
  await page.click('#basketBtn');
  await page.click('#basketBtn');
  eq(await page.evaluate(() => document.getElementById('basketBtn').dataset.count), '2', 'Add to basket pill registers clicks');

  // Every integer state 3..8 shows its own flavour copy / ink colour.
  const flavourStates = await page.evaluate(async () => {
    const k = window.__kalapa, wait = window.__e2eWait, waitFrames = window.__e2eFrames;
    const out = [];
    for (let t = 3; t <= 8; t++) {
      k.setT(t);
      await waitFrames(2);
      // The app applies flavour copy on its own rAF callback; wait for that
      // paint explicitly so a slow frame cannot race the snapshot.
      await wait(() => k.T === t && k.flavourIndex === t - 3, 2000, 10);
      out.push({
        t, index: k.flavourIndex,
        name: document.getElementById('flavName').textContent,
        desc: document.getElementById('flavDesc').textContent,
        color: document.getElementById('flavName').style.color,
        nameOp: +getComputedStyle(document.getElementById('flavName')).opacity,
      });
    }
    return out;
  });
  flavourStates.forEach((s, i) => {
    eq(s.name, FLAVOURS[i].name, `T=${s.t}: flavour name ${FLAVOURS[i].name}`);
    eq(s.desc, FLAVOURS[i].desc, `T=${s.t}: description copy`);
    eq(s.color, FLAVOURS[i].ink, `T=${s.t}: ink colour ${FLAVOURS[i].ink}`);
    eq(s.index, i, `T=${s.t}: flavourIndex ${i}`);
    check(s.nameOp > 0.99, `T=${s.t}: flavour text fully visible`, s.nameOp);
  });

  const at8 = await page.evaluate(async () => {
    const k = window.__kalapa;
    k.setT(8);
    await window.__e2eWait(() => k.T === 8 && k.flavourIndex === 5 && k.layers.car === 'visible', 2000, 10);
    return {
      prev: document.getElementById('prevBtn').disabled,
      next: document.getElementById('nextBtn').disabled,
      basket: document.getElementById('basketBtn').disabled,
    };
  });
  check(!at8.prev && at8.next && !at8.basket, 'T=8: prev enabled, next disabled, basket enabled', at8);

  const at9 = await page.evaluate(async () => {
    const k = window.__kalapa;
    k.setT(9);
    await window.__e2eWait(() => k.T === 9 && k.layers.car === 'hidden', 2000, 10);
    return {
      car: window.__kalapa.layers.car,
      prev: document.getElementById('prevBtn').disabled,
      next: document.getElementById('nextBtn').disabled,
      basket: document.getElementById('basketBtn').disabled,
      basketPe: getComputedStyle(document.getElementById('basketBtn')).pointerEvents,
    };
  });
  eq(at9.car, 'hidden', 'carousel layer hidden at T=9');
  check(at9.prev && at9.next && at9.basket && at9.basketPe === 'none', 'all carousel controls disabled & non-interactive at T=9', at9);

  const at29 = await page.evaluate(async () => {
    const k = window.__kalapa;
    k.setT(2.9);
    await window.__e2eWait(() => k.T === 2.9 && k.layers.car === 'visible' && k.layers.orbit === 'hidden', 2000, 10);
    return {
      basket: document.getElementById('basketBtn').disabled,
      basketPe: getComputedStyle(document.getElementById('basketBtn')).pointerEvents,
      basketOp: +getComputedStyle(document.getElementById('controlsWrap') || document.getElementById('basketBtn')).opacity,
    };
  });
  check(at29.basket && at29.basketPe === 'none', 'controls not clickable below T=3', at29);

  suite('Input — post-hero keyboard');
  const keys = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const log = {};
    k.setT(4); await sleep(80);
    log.prev = E.key('ArrowDown', 'ArrowDown');
    log.tt1 = k.Tt;
    await sleep(40);
    E.key('ArrowUp', 'ArrowUp'); log.qRev = k.queued;
    E.key(' ', 'Space', '#basketBtn'); log.qAfterBtnSpace = k.queued;
    await wait(() => k.idle && k.T === 4 && k.Tt === 4, 4000, 8);
    log.afterRev = { T: k.T, Tt: k.Tt, queued: k.queued };
    k.setT(6); await sleep(80);
    E.key(' ', 'Space'); log.spaceTt = k.Tt;
    k.setT(6); await sleep(300);
    E.key('PageDown', 'PageDown'); log.pdTt = k.Tt;
    await sleep(40); E.key('PageUp', 'PageUp'); log.puQueued = k.queued;
    await wait(() => k.idle && k.T === 6 && k.Tt === 6, 4000, 8);
    log.end = { T: k.T, Tt: k.Tt, queued: k.queued };
    return log;
  });
  eq(keys.prev, true, 'post-hero ArrowDown is prevented');
  eq(keys.tt1, 5, 'ArrowDown steps 4→5');
  eq(keys.qRev, -1, 'ArrowUp mid-tween queues a reversal');
  eq(keys.qAfterBtnSpace, -1, 'Space on a focused button leaves the queue untouched');
  check(keys.afterRev.T === 4 && keys.afterRev.queued === 0, 'queued reversal returns to T=4', keys.afterRev);
  eq(keys.spaceTt, 7, 'Space on window steps 6→7');
  eq(keys.pdTt, 7, 'PageDown steps 6→7');
  eq(keys.puQueued, -1, 'PageUp mid-tween queues a reversal');
  check(keys.end.T === 6 && keys.end.Tt === 6, 'keyboard reversal settles at T=6', keys.end);
}

/* ------------------------------------------------------------ story video */

async function storySuite(page, requests, errors) {
  suite('Story — lazy video, playback, reveals & leaving');
  const before = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep;
    k.setT(8); await sleep(180);
    return { s: k.storyState, layers: k.layers };
  });
  eq(before.s.entered, false, 'T=8: story video still not requested');
  check(before.s.src === null, 'T=8: no src on story video', before.s.src);
  eq(before.layers.story, 'hidden', 'T=8: story layer hidden');
  eq(before.layers.car, 'visible', 'T=8: carousel layer still visible');

  const at840 = await page.evaluate(async () => {
    window.__kalapa.setT(8.4); await new Promise((r) => setTimeout(r, 160));
    const k = window.__kalapa;
    return { entered: k.storyState.entered, layer: k.layers.story, ui: k.layers.storyUI };
  });
  eq(at840.entered, false, 'T=8.4 (not > 8.4): story entry has not triggered');
  eq(at840.layer, 'hidden', 'T=8.4: story layer hidden');
  eq(at840.ui, 'hidden', 'T=8.4: story UI hidden');

  // Enter through the real state transition 8→9 (2.0 s tween).
  const entering = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep, wait = window.__e2eWait;
    k.setT(8); await sleep(120);
    const fired = k.requestStep(1);
    const t0 = performance.now();
    const log = { fired, tt: k.Tt };
    // wait until the tween passes T = 8.45 (story layer becomes visible)
    await wait(() => k.T > 8.45, 2500, 8);
    log.at = k.T;
    await sleep(60);
    log.entered = k.storyState.entered;
    log.layer = k.layers.story;
    log.ui = k.layers.storyUI;
    log.opacityMid = parseFloat(k.storyState.opacity);
    log.srcSet = !!k.storyState.src;
    await wait(() => k.T > 8.56, 2000, 8);
    await sleep(60);
    log.uiLater = k.layers.storyUI;
    log.titleOpacityMid = parseFloat(getComputedStyle(document.getElementById('storyTitle')).opacity);
    await wait(() => k.idle && k.T === 9 && k.Tt === 9, 3000, 10);
    log.durationMs = Math.round(performance.now() - t0);
    await sleep(350);
    log.final = { T: k.T, Tt: k.Tt, src: k.storyState.src, poster: k.storyState.poster, layer: k.layers.story, ui: k.layers.storyUI };
    return log;
  });
  eq(entering.fired, true, 'requestStep(1) at T=8 starts 8→9');
  eq(entering.tt, 9, 'Tt = 9');
  between(entering.at, 8.45, 8.6, 'T crossed 8.45 mid-tween');
  eq(entering.entered, true, 'story entered as soon as T > 8.4');
  eq(entering.srcSet, true, 'story video src assigned lazily on entry');
  eq(entering.layer, 'visible', 'story layer visible at T > 8.45');
  check(entering.opacityMid > 0 && entering.opacityMid < 1, 'story video fades in (opacity between 0 and 1 mid-tween)', entering.opacityMid);
  eq(entering.ui, 'hidden', 'story UI still hidden before T = 8.55');
  eq(entering.uiLater, 'visible', 'story UI becomes visible at T ≥ 8.55');
  check(entering.titleOpacityMid >= 0 && entering.titleOpacityMid < 1, 'story title is mid-reveal at T ≈ 8.56', entering.titleOpacityMid);
  // Wall-clock windows are generous: the 2.0 s tween integrates rAF dt capped
  // at 0.1 s, so a headless frame hitch while the story video starts loading
  // can add a couple of hundred ms without changing the authored duration.
  between(entering.durationMs, 1900, 2900, '8→9 tween lasts ≈ 2.0 s (2000 ms authored; wall clock incl. hitches)');
  eq(entering.final.src, STORY_VIDEO_URL, 'story video src is the local assets/videos/story-loop.mp4');
  eq(entering.final.poster, STORY_POSTER_URL, 'story poster is the local assets/images/story-poster.png');
  eq(entering.final.layer, 'visible', 'story layer visible at T=9');
  eq(entering.final.ui, 'visible', 'story UI visible at T=9');

  // Playback actually runs.
  const play = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const v = document.getElementById('storyVid');
    const ready = await wait(() => v.readyState >= 2 && !v.paused, 15000, 50);
    const t1 = v.currentTime;
    await sleep(500);
    const t2 = v.currentTime;
    return {
      ready, readyState: v.readyState, paused: v.paused, t1, t2, dur: v.duration, loop: v.loop,
      opacity: +getComputedStyle(v).opacity,
      titleOp: +getComputedStyle(document.getElementById('storyTitle')).opacity,
      scriptOp: +getComputedStyle(document.getElementById('storyScript')).opacity,
      paraOp: +getComputedStyle(document.getElementById('storyPara')).opacity,
      ruleOp: +getComputedStyle(document.getElementById('storyRule')).opacity,
      statOps: [...document.querySelectorAll('#storyStats .stat')].map((el) => +getComputedStyle(el).opacity),
      shopOp: +getComputedStyle(document.getElementById('shopBtn')).opacity,
      shopDisabled: document.getElementById('shopBtn').disabled,
      shopPe: getComputedStyle(document.getElementById('shopBtn')).pointerEvents,
      shopBg: getComputedStyle(document.getElementById('shopBtn')).backgroundColor,
      shopColor: getComputedStyle(document.getElementById('shopBtn')).color,
      bg: getComputedStyle(document.getElementById('bg')).backgroundColor,
      title: document.getElementById('storyTitle').innerText.replace(/\s+/g, ' ').trim(),
      stats: [...document.querySelectorAll('#storyStats .stat')].map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
    };
  });
  check(play.ready, 'story video is ready and playing at T=9', play);
  check(play.t2 > play.t1 + 0.2, 'story video currentTime advances', `${play.t1} → ${play.t2}`);
  const storyReqsAtPlay = requests.filter((u) => u.startsWith(STORY_VIDEO_URL)).length;
  check(storyReqsAtPlay >= 1, 'local story video requested on first entry', storyReqsAtPlay);
  near(play.opacity, 1, 0.001, 'story video opacity reaches 1');
  for (const [name, val] of [['title', play.titleOp], ['script', play.scriptOp], ['paragraph', play.paraOp], ['rule', play.ruleOp], ['pill', play.shopOp]]) {
    check(val > 0.99, `story reveal complete: ${name}`, val);
  }
  check(play.statOps.every((o) => o > 0.99), 'all three stat columns revealed', play.statOps);
  eq(play.shopDisabled, false, 'Shop now pill enabled at T=9');
  eq(play.shopPe, 'auto', 'Shop now pill accepts pointer events at T=9');
  eq(play.shopBg, 'rgb(81, 55, 43)', 'Shop now pill background is ink #51372B');
  eq(play.shopColor, 'rgb(243, 238, 230)', 'Shop now pill text is cream #F3EEE6');
  eq(play.bg, 'rgb(231, 223, 210)', 'stage background is story #E7DFD2 at T=9');
  check(play.title.replace(/\s+/g, ' ').trim() === 'FROM A HAWKER STALL', 'story title reads FROM A HAWKER / STALL', play.title);
  eq(play.stats.join('|'), '5 ingredients|30 jars a batch|250g every jar', 'stat columns copy & order');

  await page.click('#shopBtn');
  eq(await page.evaluate(() => document.getElementById('shopBtn').dataset.clicked), 'true', 'Shop now click handled at T=9');

  // Reveal at the story UI boundary: hidden at 8.49, visible but near-zero at 8.56.
  const bounds = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep;
    const out = {};
    k.setT(8.49); await sleep(160);
    out.a = k.layers.storyUI;
    k.setT(8.56); await sleep(160);
    out.b = k.layers.storyUI;
    out.titleOp = +getComputedStyle(document.getElementById('storyTitle')).opacity;
    out.shopDisabled = document.getElementById('shopBtn').disabled;
    return out;
  });
  eq(bounds.a, 'hidden', 'story UI hidden at T=8.49');
  check(bounds.b === 'visible' && bounds.titleOp < 0.2 && bounds.shopDisabled === true, 'T=8.56: UI just appearing, title still faint, pill not yet clickable', bounds);

  // Leave to 8.0: pause, hide, keep src.
  const left = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep;
    k.setT(8.0); await sleep(260);
    const v = document.getElementById('storyVid');
    const kids = ['storyTitle', 'storyScript', 'storyPara', 'storyRule', 'storyStats', 'shopBtn'].map((id) => document.getElementById(id));
    const out = {
      paused: v.paused, active: k.storyState.active, layer: k.layers.story, ui: k.layers.storyUI,
      src: k.storyState.src, hasSrcAttr: v.hasAttribute('src'), car: k.layers.car,
      shopDisabled: document.getElementById('shopBtn').disabled,
      kidsHidden: kids.every((el) => getComputedStyle(el).visibility === 'hidden'),
      kidsVis: kids.map((el) => getComputedStyle(el).visibility),
    };
    const tA = v.currentTime; await sleep(350); out.frozen = v.currentTime === tA;
    return out;
  });
  eq(left.paused, true, 'story video pauses when leaving the story state');
  eq(left.active, false, 'storyActive false after leaving');
  eq(left.layer, 'hidden', 'story layer hidden at T=8.0');
  eq(left.ui, 'hidden', 'story UI hidden at T=8.0');
  eq(left.kidsHidden, true, 'story text / stats / CTA children are hidden again after leaving (no inline-visibility leak)', left.kidsVis);
  eq(left.hasSrcAttr, true, 'story video keeps its src after leaving (no reload)');
  eq(left.frozen, true, 'paused story video does not advance');
  eq(left.car, 'visible', 'carousel layer visible again at T=8.0');

  // Re-enter: plays again without re-requesting media; count story requests.
  const reenter = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep, wait = window.__e2eWait;
    k.setT(9); await sleep(150);
    const v = document.getElementById('storyVid');
    const ok = await wait(() => !v.paused && v.readyState >= 2, 4000, 40);
    const t1 = v.currentTime; await sleep(300);
    return { ok, paused: v.paused, advanced: v.currentTime > t1, layer: k.layers.story };
  });
  check(reenter.ok && !reenter.paused && reenter.advanced && reenter.layer === 'visible', 're-entering at T=9 resumes playback', reenter);
  const storyReqs = requests.filter((u) => u.startsWith(STORY_VIDEO_URL));
  eq(storyReqs.length, storyReqsAtPlay, 'leaving and re-entering the story does not re-request the video');

  // 9→8 via step request: 2.0 s tween, story pauses on the way down.
  const back = await page.evaluate(async () => {
    const k = window.__kalapa, wait = window.__e2eWait;
    k.setT(9); await window.__e2eSleep(220);
    const fired = k.requestStep(-1);
    const t0 = performance.now();
    const midTt = k.Tt;
    await wait(() => k.T > 8.3 && k.T < 8.7, 2500, 6);
    const Tstory = k.T;
    await wait(() => k.idle && k.T === 8, 3000, 8);
    const out = { fired, midTt, Tstory: +Tstory.toFixed(3), dur: Math.round(performance.now() - t0), T: k.T, paused: document.getElementById('storyVid').paused, layer: k.layers.story };
    return out;
  });
  eq(back.fired, true, 'requestStep(-1) at T=9 steps back');
  eq(back.midTt, 8, 'Tt = 8 on the way back');
  between(back.dur, 1900, 2900, '9→8 tween lasts ≈ 2.0 s (wall clock incl. hitches)');
  eq(back.T, 8, 'arrives back at T=8');
  eq(back.paused, true, 'story video pauses when stepping back');
  eq(back.layer, 'hidden', 'story layer hidden at T=8');
  eq(errors.length, 0, 'no console/page errors across story suite', errors);
}

/* ---------------------------------------------- idle compositing & rendering */

async function idleSuite(page) {
  suite('Idle compositing — hidden layers, render-on-change');
  const res = await page.evaluate(async () => {
    const k = window.__kalapa, sleep = window.__e2eSleep, waitFrames = window.__e2eFrames, wait = window.__e2eWait;
    const out = {};
    const frames = async (ms) => {
      const a = { e: k.heroStats.drawn, r: k.jarWorld.renders };
      await sleep(ms);
      const b = { e: k.heroStats.drawn, r: k.jarWorld.renders };
      return { heroDrawnDelta: b.e - a.e, glRendersDelta: b.r - a.r, renders: b.r, drawn: b.e };
    };
    // Wait until the app's rAF loop has applied the new T (two frames), then
    // give any settle work a moment before counting idle renders.
    const settle = async (v) => { k.setT(v); await waitFrames(2); await sleep(140); };

    // T = 9 (story)
    await settle(9);
    out.at9 = { layers: k.layers, stable: await frames(900) };

    // T = 4 (carousel, idle)
    await settle(4);
    out.at4 = { layers: k.layers, stable: await frames(900), glowOpacity: +k.layers.glow === 'visible' ? +getComputedStyle(document.getElementById('glow')).opacity : 0 };

    // Mid-carousel non-integer T (T=4.5) settles after the tween.
    await settle(4.5);
    out.at45 = { T: k.T, stable: await frames(800) };

    // T = 0.5: hero layers off, 3D stage on, flat orbit colour
    await settle(0.5);
    out.at05 = { layers: k.layers, bg: getComputedStyle(document.getElementById('bg')).backgroundColor, stable: await frames(700) };

    // T = 2.7: carousel entering, dark stage
    await settle(2.7);
    out.at27 = { layers: k.layers, bg: getComputedStyle(document.getElementById('bg')).backgroundColor };

    // Orbit round-trip: callouts appear at 1.9, then a jump to 2.7 must hide
    // every revealed child (they carry inline visibility).
    k.setT(1.9); await waitFrames(2); await sleep(120);
    out.orbitOn = {
      layer: k.layers.orbit,
      callouts: [...document.querySelectorAll('#orbit .callout')].map((el) => getComputedStyle(el).visibility),
      title: getComputedStyle(document.getElementById('orbitTitle')).visibility,
    };
    k.setT(2.7); await waitFrames(2); await sleep(120);
    out.orbitOff = {
      layer: k.layers.orbit,
      callouts: [...document.querySelectorAll('#orbit .callout')].map((el) => getComputedStyle(el).visibility),
      title: getComputedStyle(document.getElementById('orbitTitle')).visibility,
      sub: getComputedStyle(document.getElementById('orbitSub')).visibility,
    };

    // Back to T = 0: hero canvas re-activates and repaints frame 0
    k.setT(0);
    await wait(() => k.layers.heroCv === 'visible' && k.heroStats.lastDrawn === 0, 9000, 30);
    await waitFrames(2); await sleep(140);
    out.back0 = {
      layers: k.layers, stats: { lastDrawn: k.heroStats.lastDrawn, active: k.heroStats.active },
      bg: getComputedStyle(document.getElementById('bg')).backgroundColor, stable: await frames(700),
      storyKidsHidden: ['storyTitle', 'storyScript', 'storyPara', 'storyRule', 'storyStats', 'shopBtn']
        .every((id) => getComputedStyle(document.getElementById(id)).visibility === 'hidden'),
    };
    return out;
  });

  // T=9
  eq(res.at9.layers.story, 'visible', 'T=9: story visible');
  eq(res.at9.layers.storyUI, 'visible', 'T=9: story UI visible');
  for (const k of ['heroCv', 'heroImg', 'gl', 'dissA', 'dissB', 'glow', 'orbitBack', 'orbit', 'chunks', 'car', 'nav', 'hint']) {
    eq(res.at9.layers[k], 'hidden', `T=9: #${k} hidden`);
  }
  eq(res.at9.stable.heroDrawnDelta, 0, 'T=9: hero canvas not redrawn while idle');
  eq(res.at9.stable.glRendersDelta, 0, 'T=9: WebGL stage not rendering while hidden/idle');

  // T=4
  eq(res.at4.layers.gl, 'visible', 'T=4: WebGL canvas visible');
  eq(res.at4.layers.car, 'visible', 'T=4: carousel layer visible');
  eq(res.at4.layers.glow, 'visible', 'T=4: flavour glow visible');
  eq(res.at4.layers.heroCv, 'hidden', 'T=4: hero canvas hidden');
  eq(res.at4.layers.heroImg, 'hidden', 'T=4: hero poster hidden');
  eq(res.at4.layers.story, 'hidden', 'T=4: story layer hidden');
  eq(res.at4.layers.nav, 'hidden', 'T=4: nav hidden');
  eq(res.at4.layers.orbit, 'hidden', 'T=4: orbit layer hidden');
  eq(res.at4.layers.chunks, 'hidden', 'T=4: chunks hidden');
  eq(res.at4.layers.orbitBack, 'hidden', 'T=4: orbit ring hidden');
  eq(res.at4.layers.dissA, 'hidden', 'T=4: dissolve A hidden');
  eq(res.at4.layers.dissB, 'hidden', 'T=4: dissolve B hidden');
  eq(res.at4.layers.hint, 'hidden', 'T=4: hint hidden');
  eq(res.at4.layers.bg, 'rgb(23, 19, 10)', 'T=4: stage background #17130A');
  eq(res.at4.stable.glRendersDelta, 0, 'T=4: WebGL renders zero times during 0.9 s idle');
  eq(res.at4.stable.heroDrawnDelta, 0, 'T=4: hero canvas not redrawn while idle');
  eq(res.at45.stable.glRendersDelta, 0, 'T=4.5: WebGL settles and stops rendering');
  eq(res.at45.stable.heroDrawnDelta, 0, 'T=4.5: hero canvas idle');

  // T=0.5
  eq(res.at05.layers.heroCv, 'hidden', 'T=0.5: hero canvas released after the dissolve');
  eq(res.at05.layers.heroImg, 'hidden', 'T=0.5: hero poster hidden after the dissolve');
  eq(res.at05.layers.dissA, 'hidden', 'T=0.5: dissolve A hidden after completion');
  eq(res.at05.layers.nav, 'hidden', 'T=0.5: nav hidden');
  eq(res.at05.layers.gl, 'visible', 'T=0.5: WebGL jar canvas visible');
  eq(res.at05.bg, 'rgb(246, 243, 238)', 'T=0.5: stage background #F6F3EE');
  eq(res.at05.stable.glRendersDelta, 0, 'T=0.5: WebGL idle after settling');
  eq(res.at05.stable.heroDrawnDelta, 0, 'T=0.5: hero canvas not decoding/redrawing while inactive');

  // T=2.7
  eq(res.at27.bg, 'rgb(23, 19, 10)', 'T=2.7: stage background #17130A');
  eq(res.at27.layers.car, 'visible', 'T=2.7: carousel layer fading in');
  eq(res.at27.layers.glow, 'visible', 'T=2.7: glow fading in');
  eq(res.at27.layers.orbitBack, 'hidden', 'T=2.7: orbit ring gone');
  eq(res.at27.layers.gl, 'visible', 'T=2.7: jar visible');

  // Orbit round-trip
  eq(res.orbitOn.layer, 'visible', 'T=1.9: orbit layer visible');
  eq(res.orbitOn.title, 'visible', 'T=1.9: orbit title revealed');
  check(res.orbitOn.callouts.every((v) => v === 'visible'), 'T=1.9: all five callouts revealed', res.orbitOn.callouts);
  eq(res.orbitOff.layer, 'hidden', 'jump out of the orbit range: orbit layer hidden');
  check(res.orbitOff.callouts.every((v) => v === 'hidden'), 'orbit callouts hidden after leaving the orbit range', res.orbitOff.callouts);
  check(res.orbitOff.title === 'hidden' && res.orbitOff.sub === 'hidden', 'orbit title & subtitle hidden after leaving the orbit range', res.orbitOff);

  // Back at 0
  eq(res.back0.layers.heroCv, 'visible', 'back at T=0: hero canvas re-activates and repaints');
  eq(res.back0.layers.heroImg, 'hidden', 'back at T=0: poster stays hidden when the canvas is ready');
  eq(res.back0.layers.nav, 'visible', 'back at T=0: nav visible');
  eq(res.back0.layers.hint, 'visible', 'back at T=0: SCROLL hint visible');
  eq(res.back0.layers.gl, 'hidden', 'back at T=0: WebGL canvas hidden');
  eq(res.back0.layers.story, 'hidden', 'back at T=0: story hidden');
  eq(res.back0.storyKidsHidden, true, 'back at T=0: story text / stats / CTA children hidden (no bleed over the hero)');
  eq(res.back0.stats.lastDrawn, 0, 'back at T=0: frame 0 drawn from cache');
  eq(res.back0.bg, 'rgb(222, 213, 196)', 'back at T=0: stage background #DED5C4');
  eq(res.back0.stable.heroDrawnDelta, 0, 'back at T=0: hero canvas stable while idle');
  eq(res.back0.stable.glRendersDelta, 0, 'back at T=0: WebGL idle while hidden');
}

/* ------------------------------------------------------------- screenshots */

async function desktopShots(page) {
  suite('Desktop screenshots (tests/shots)');
  const states = [
    ['hero-t0', 0], ['t-0_25', 0.25], ['t-0_6', 0.6], ['t-1_2', 1.2], ['t-1_6', 1.6], ['t-1_9', 1.9],
    ['t-2_2', 2.2], ['t-2_6', 2.6], ['t-3', 3], ['t-3_5', 3.5], ['t-4', 4], ['t-5', 5], ['t-6', 6],
    ['t-7', 7], ['t-8_2', 8.2], ['t-8_35', 8.35], ['t-8_8', 8.8], ['t-9', 9],
  ];
  for (const [name, t] of states) {
    await applyT(page, t);
    await page.waitForTimeout(320);
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  }
  check(true, `${states.length} desktop screenshots written for visual review`);
}

/* -------------------------------------------------------------- mobile etc. */

async function mobileSuite(browser) {
  suite('Mobile 390×844 (lite) — layout, callouts, touch');
  const { ctx, page, errors } = await openPage(browser, {
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  await page.goto(URL + '?no3d', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
  await installHelpers(page);
  const boot = await page.evaluate(() => ({
    mobile: document.documentElement.classList.contains('is-mobile'),
    no3d: window.__kalapa.no3d,
    layout: window.__kalapa.layout,
    hint: window.__kalapa.layers.hint,
  }));
  eq(boot.mobile, true, 'root has .is-mobile');
  eq(boot.no3d, true, 'mobile input suite runs in ?no3d lite mode (no WebGL stalls)');
  const L = boot.layout;
  eq(L.mobile, true, 'layout.mobile true');
  near(L.U, 390 / 1440, 1e-6, 'U = 390/1440 on mobile');
  near(L.uM, 1, 1e-6, 'uM = 1 at 390×844');
  near(L.heroS, Math.min(1.9 * 390, 1.15 * 844) / 1920, 1e-6, 'hero frame fits inside 1.9vw × 1.15vh');
  near(L.frameW, 741, 0.01, 'mobile hero frame width 741');
  near(L.frameH, 416.81, 0.01, 'mobile hero frame height ≈ 416.8');
  near(L.hero.x, 194.6295, 0.01, 'hero jar x anchored at 49.95% of the fitted frame');
  near(L.orbit.x, 195, 0.01, 'orbit centred at 50vw');
  near(L.orbit.y, 0.4 * 844, 0.01, 'orbit y at 40vh');
  near(L.orbit.h, 210, 0.01, 'orbit jar 210uM');
  near(L.orbit.rz, -15, 1e-9, 'orbit tilt −15°');
  near(L.car.x, 195, 0.01, 'carousel centre 50vw');
  near(L.car.y, 0.43 * 844, 0.01, 'carousel y at 43vh');
  near(L.car.h, 230, 0.01, 'carousel jar 230uM');
  near(L.ringR, 210 * 0.66, 0.01, 'mobile ring radius 0.66 × ring jar height');

  // Touch: hero scrub with a single finger.
  const touchHero = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep;
    const out = {};
    k.setT(0); await sleep(80);
    E.touch('touchstart', 1, 195, 620);
    let prevented = false;
    for (let i = 0; i < 10; i++) {
      if (E.touch('touchmove', 1, 195, 620 - 40 * (i + 1))) prevented = true;
      await sleep(12);
    }
    E.touch('touchend', 1, 195, 220);
    out.targetAfterScrub = +k.heroTarget.toFixed(3);
    out.prevented = prevented;
    out.TtMid = k.Tt;
    // second gesture pushes the hero to the end; the handoff fires once heroP
    // nears 1 (can take ~1 s of easing after heroTarget reaches 1)
    E.touch('touchstart', 2, 195, 800);
    for (let i = 0; i < 140 && k.Tt === 0; i++) {
      E.touch('touchmove', 2, 195, Math.max(40, 800 - 60 * (i + 1)));
      await sleep(14);
    }
    out.ttAfterPush = k.Tt;
    out.targetEnd = k.heroTarget;
    // One more move after the handoff must be ignored (gesture aborted mid-touch).
    E.touch('touchmove', 2, 195, 40);
    out.ttAfterHandoffMove = k.Tt;
    E.touch('touchend', 2, 195, 40);
    return out;
  });
  eq(touchHero.prevented, true, 'touchmove is prevented in hero mode');
  near(touchHero.targetAfterScrub, 0.4, 0.03, '40 px swipe steps add 0.04 each (×2.4 scaling → 0.4)');
  eq(touchHero.TtMid, 0, 'hero still at T=0 after a partial swipe');
  eq(touchHero.ttAfterPush, 1, 'long swipe drives the hero to handoff (Tt=1)');
  eq(touchHero.targetEnd, 1, 'heroTarget reaches 1');
  eq(touchHero.ttAfterHandoffMove, 1, 'remaining touch movement after handoff does not queue another step');
  await page.waitForFunction(() => window.__kalapa.idle && window.__kalapa.T === 1 && window.__kalapa.Tt === 1, null, { timeout: 7000 });

  // Touch: post-hero gesture = one step max, 70 px threshold, per-gesture accumulator.
  const touchPost = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const out = {};
    k.setT(1); await sleep(80);
    // tiny wiggle below threshold → nothing
    E.touch('touchstart', 3, 195, 500);
    E.touch('touchmove', 3, 195, 475); E.touch('touchmove', 3, 195, 490); E.touch('touchmove', 3, 195, 478);
    E.touch('touchend', 3, 195, 478);
    out.afterWiggleTt = k.Tt;
    // one upward gesture beyond threshold steps once (1→2, 1.8 s tween)
    E.touch('touchstart', 4, 195, 700);
    E.touch('touchmove', 4, 195, 625);   // 75 px → fires
    out.ttAfterFire = k.Tt;
    const extraBefore = k.Tt;
    for (let i = 0; i < 6; i++) { E.touch('touchmove', 4, 195, 625 - 40 * (i + 1)); await sleep(16); }
    out.ttAfterExtra = k.Tt; out.extraSame = extraBefore === k.Tt;
    E.touch('touchend', 4, 195, 385);
    out.queued = k.queued;
    await wait(() => k.idle && k.T === 2 && k.Tt === 2, 4000, 10);
    out.arrived = { T: k.T, Tt: k.Tt };
    // downward swipe steps back 2→1
    E.touch('touchstart', 5, 195, 300);
    for (let i = 0; i < 3; i++) { E.touch('touchmove', 5, 195, 300 + 30 * (i + 1)); await sleep(16); }
    out.backTt = k.Tt;
    E.touch('touchend', 5, 195, 390);
    await wait(() => k.idle && k.T === 1 && k.Tt === 1, 4000, 10);
    out.back = { T: k.T, Tt: k.Tt };
    return out;
  });
  eq(touchPost.afterWiggleTt, 1, 'touch movement below 70 px never steps');
  eq(touchPost.ttAfterFire, 2, '70 px+ upward swipe fires one step (1→2)');
  eq(touchPost.extraSame, true, 'continued movement in the same touch does not fire again');
  eq(touchPost.queued, 0, 'no queued step from the same touch gesture');
  check(touchPost.arrived.T === 2 && touchPost.backTt === 1 && touchPost.back.T === 1, 'downward swipe returns 2→1', touchPost);

  // Callouts at T=1.9: all visible, within the viewport and not overlapping.
  await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 10000 });
  await applyT(page, 1.9);
  await page.waitForTimeout(500);
  const callouts = await page.evaluate(() => {
    const k = window.__kalapa;
    const items = [...document.querySelectorAll('#orbit .callout')].map((el) => {
      const r = el.getBoundingClientRect();
      const kids = [...el.children].map((c) => c.tagName.toLowerCase() + '.' + c.className);
      return { x: r.left, y: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, op: +el.style.opacity, vis: getComputedStyle(el).visibility, kids };
    });
    const title = document.getElementById('orbitTitle').getBoundingClientRect();
    const sub = document.getElementById('orbitSub').getBoundingClientRect();
    return { items, title: { top: title.top, bottom: title.bottom, left: title.left, right: title.right, op: +getComputedStyle(document.getElementById('orbitTitle')).opacity }, sub: { top: sub.top, bottom: sub.bottom }, vw: innerWidth, vh: innerHeight };
  });
  eq(callouts.items.length, 5, 'five callouts rendered');
  callouts.items.forEach((c, i) => {
    check(c.vis === 'visible' && c.op > 0.95, `callout ${i} revealed at T=1.9`, c);
    check(c.x >= 7.5 && c.r <= callouts.vw - 7.5 && c.y >= 0 && c.b <= callouts.vh, `callout ${i} clamped inside the 8px viewport margins`, c);
  });
  const expectedDots = ['after', 'before', 'after', 'before', 'before'];
  callouts.items.forEach((c, i) => {
    const hasDotAfter = c.kids[0].startsWith('span') && c.kids[1].startsWith('i');
    eq(hasDotAfter, expectedDots[i] === 'after', `callout ${i} dot placement (${expectedDots[i]})`);
  });
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 5; j++) {
      const a = callouts.items[i], b = callouts.items[j];
      const overlap = a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5;
      check(!overlap, `callouts ${i} & ${j} do not overlap`);
    }
  }
  check(callouts.title.op > 0.99 && callouts.title.top > Math.max(...callouts.items.map((c) => c.b)) - 28, 'orbit title sits below the callouts and is fully revealed', { title: callouts.title, maxCalloutBottom: Math.max(...callouts.items.map((c) => c.b)) });
  check(callouts.title.left >= 0 && callouts.title.right <= 390, 'orbit title inside viewport', callouts.title);

  // Mobile carousel controls are reachable and tappable.
  await applyT(page, 3);
  await page.waitForTimeout(450);
  const carM = await page.evaluate(() => {
    const ids = ['prevBtn', 'basketBtn', 'nextBtn'];
    return ids.map((id) => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return { id, x: r.left, y: r.top, r: r.right, b: r.bottom, disabled: el.disabled, pe: getComputedStyle(el).pointerEvents, fs: getComputedStyle(el).fontSize };
    });
  });
  for (const c of carM) check(c.x >= 0 && c.r <= 390 && c.y > 0 && c.b <= 844, `mobile control ${c.id} inside viewport`, c);
  check(carM[0].disabled === true && carM[2].disabled === false, 'mobile arrows: prev disabled, next enabled at T=3');
  await page.tap('#nextBtn');
  await page.waitForFunction(() => window.__kalapa.idle && window.__kalapa.T === 4 && window.__kalapa.Tt === 4, null, { timeout: 3000 });
  eq(await page.evaluate(() => document.getElementById('flavName').textContent), 'Pandan', 'tap on next arrow advances to Pandan');
  await page.tap('#basketBtn');
  eq(await page.evaluate(() => document.getElementById('basketBtn').dataset.count), '1', 'tap on Add to basket increments counter');

  // Mobile story: video in the top 54 %, copy below, everything on screen.
  await applyT(page, 9);
  await page.waitForFunction(() => {
    const k = window.__kalapa, v = document.getElementById('storyVid');
    return k.storyState.entered && !v.paused && v.readyState >= 2;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(500);
  const storyM = await page.evaluate(() => {
    const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { x: +b.left.toFixed(1), y: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
    return {
      vid: r('#storyVid'), text: r('#storyText'), title: r('#storyTitle'), shop: r('#shopBtn'), stats: r('#storyStats'),
      vidObjectFit: getComputedStyle(document.getElementById('storyVid')).objectFit,
      vidH: document.getElementById('storyVid').getBoundingClientRect().height,
      paused: document.getElementById('storyVid').paused,
      ui: window.__kalapa.layers.storyUI,
      shopDisabled: document.getElementById('shopBtn').disabled,
    };
  });
  near(storyM.vid.y, 0, 0.5, 'mobile story video pinned to the top');
  near(storyM.vid.h, 0.54 * 844, 1.5, 'mobile story video occupies 54% of the viewport height');
  eq(storyM.vid.w, 390, 'mobile story video spans the full width');
  check(storyM.text.y >= 0.5 * 844, 'mobile story text block starts below the video (top 56%)', storyM.text.y);
  check(storyM.shop.b <= 844 && storyM.shop.x >= 0 && storyM.stats.b <= storyM.shop.y + 1, 'mobile story content fits on screen', { shop: storyM.shop, stats: storyM.stats });
  eq(storyM.ui, 'visible', 'mobile story UI visible at T=9');
  check(storyM.shopDisabled === false, 'mobile Shop now enabled');
  check(storyM.paused === false, 'mobile story video playing');
  eq(errors.length, 0, 'no console/page errors on mobile (lite)', errors);
  await ctx.close();
}

async function mobileShotsSuite(browser) {
  suite('Mobile 390×844 (full 3D) — screenshots');
  const { ctx, page, errors } = await openPage(browser, {
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
  const boot = await page.evaluate(() => ({ no3d: window.__kalapa.no3d, mobile: window.__kalapa.layout.mobile }));
  check(boot.no3d === false && boot.mobile === true, 'full mobile page has mobile layout with 3D enabled', boot);
  await waitHeroFrame(page);
  await waitJarReady(page);
  await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 10000 });
  for (const t of [0, 0.6, 1.2, 1.9, 3, 4, 5.5, 8.2, 8.8, 9]) {
    await applyT(page, t);
    if (t >= 8.8) {
      await page.waitForFunction(() => {
        const v = document.getElementById('storyVid');
        return v.readyState >= 2;
      }, null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(600);
    } else {
      await page.waitForTimeout(420);
    }
    await page.screenshot({ path: join(SHOTS, `mobile-t${String(t).replace('.', '_')}.png`) });
  }
  const jar = await page.evaluate(() => window.__kalapa.jarWorld);
  check(jar.ready && jar.readyCount === 6 && !jar.error, 'mobile full page built all six 3D jars', jar);
  eq(errors.length, 0, 'no console/page errors on full mobile page', errors);
  await ctx.close();
}

async function tabletSuite(browser) {
  suite('Tablet 768×1024 — layout & screenshots');
  const { ctx, page, errors } = await openPage(browser, {
    viewport: { width: 768, height: 1024 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
  const info = await page.evaluate(() => ({ mobile: window.__kalapa.layout.mobile, U: window.__kalapa.layout.U, uM: window.__kalapa.layout.uM, orbit: window.__kalapa.layout.orbit, ringR: window.__kalapa.layout.ringR, hint: window.__kalapa.layers.hint }));
  eq(info.mobile, true, '768×1024 portrait uses the mobile layout');
  near(info.uM, 1.21327, 0.001, 'uM scales with viewport (768/390 capped by height/844 → 1024/844)');
  await waitJarReady(page);
  await waitHeroFrame(page);
  await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 10000 });
  await applyT(page, 1.9);
  await page.waitForTimeout(500);
  const co = await page.evaluate(() => [...document.querySelectorAll('#orbit .callout')].map((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, r: r.right, b: r.bottom, vis: getComputedStyle(el).visibility }; }));
  co.forEach((c, i) => check(c.vis === 'visible' && c.x >= 7 && c.r <= 761 && c.y >= 0 && c.b <= 1024, `tablet callout ${i} inside viewport`, c));
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) {
    const a = co[i], b = co[j];
    check(!(a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5), `tablet callouts ${i}/${j} do not overlap`);
  }
  for (const t of [0, 1.9, 3, 4, 9]) {
    await applyT(page, t);
    if (t >= 9) {
      await page.waitForFunction(() => document.getElementById('storyVid').readyState >= 2, null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(500);
    } else {
      await page.waitForTimeout(420);
    }
    await page.screenshot({ path: join(SHOTS, `tablet-t${String(t).replace('.', '_')}.png`) });
  }
  eq(errors.length, 0, 'no console/page errors on tablet', errors);
  await ctx.close();
}

/* --------------------------------------------------------------- reduced */

async function reducedSuite(browser) {
  suite('Reduced motion — snap dissolves & 0.25 s steps');
  const { ctx, page, errors } = await openPage(browser, {
    viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce',
  });
  await page.goto(URL + '?no3d', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
  await installHelpers(page);
  eq(await page.evaluate(() => window.__kalapa.reducedMotion), true, 'prefers-reduced-motion is detected');
  eq(await page.evaluate(() => window.__kalapa.no3d), true, 'timing suite runs with ?no3d (no WebGL stalls)');

  const snaps = await page.evaluate(async () => {
    const k = window.__kalapa, waitFrames = window.__e2eFrames;
    // Wait for the app's own rAF pass to apply each jump before snapshotting:
    // a fixed sleep can race a slow frame while the hero worker is busy.
    const jump = async (v) => { k.setT(v); await waitFrames(3); };
    const out = {};
    const state = () => ({ dissA: k.layers.dissA, dissB: k.layers.dissB, layerA: getComputedStyle(document.getElementById('dissA')).visibility, layerB: getComputedStyle(document.getElementById('dissB')).visibility });
    // White dissolve 0 → 0.45: raw < .5 → p = 0; raw ≥ .5 → p = 1 held.
    await jump(0.2); out.a0 = state();
    await jump(0.25); out.a1 = state();
    await jump(0.46); out.a2 = { ...state(), bg: getComputedStyle(document.getElementById('bg')).backgroundColor };
    // Dark dissolve 2 → 2.35.
    await jump(2.14); out.d0 = state();
    await jump(2.25); out.d1 = state();
    await jump(2.36); out.d2 = { ...state(), bg: getComputedStyle(document.getElementById('bg')).backgroundColor };
    // Cream dissolve 8 → 8.45.
    await jump(8.15); out.c0 = state();
    await jump(8.3); out.c1 = state();
    await jump(8.46); out.c2 = { ...state(), bg: getComputedStyle(document.getElementById('bg')).backgroundColor, story: k.layers.story };
    return out;
  });
  eq(snaps.a0.dissA, 'hidden', 'white dissolve hidden while raw progress < 0.5');
  eq(snaps.a1.dissA, 'visible', 'white dissolve snaps to full fill at raw progress ≥ 0.5');
  eq(snaps.a2.dissA, 'hidden', 'white dissolve releases once the stage colour catches up (T ≥ 0.45)');
  eq(snaps.a2.bg, 'rgb(246, 243, 238)', 'stage is #F6F3EE after the snap (T=0.46)');
  eq(snaps.d0.dissA, 'hidden', 'dark dissolve hidden before the midpoint');
  eq(snaps.d1.dissA, 'visible', 'dark dissolve snaps full at raw ≥ 0.5 (T=2.25)');
  eq(snaps.d2.dissA, 'hidden', 'dark dissolve releases at T ≥ 2.35');
  eq(snaps.d2.bg, 'rgb(23, 19, 10)', 'stage is #17130A after the dark snap');
  eq(snaps.c0.dissB, 'hidden', 'cream dissolve hidden before the midpoint');
  eq(snaps.c1.dissB, 'visible', 'cream dissolve snaps full at raw ≥ 0.5 (T=8.3)');
  eq(snaps.c2.dissB, 'hidden', 'cream dissolve releases at T ≥ 8.45');
  eq(snaps.c2.bg, 'rgb(231, 223, 210)', 'stage is #E7DFD2 after the cream snap');
  eq(snaps.c2.story, 'visible', 'story layer visible at T=8.46');

  const timing = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const out = {};
    k.setT(2); await sleep(80);
    let t0 = performance.now();
    E.wheel(120);
    out.tt = k.Tt;
    await wait(() => k.idle && k.T === 3, 1500, 6);
    out.step23 = Math.round(performance.now() - t0);
    k.setT(3); await sleep(80);
    t0 = performance.now();
    E.wheel(120);
    await wait(() => k.idle && k.T === 4, 1500, 6);
    out.step34 = Math.round(performance.now() - t0);
    k.setT(8); await sleep(120);
    t0 = performance.now();
    k.requestStep(1);
    await wait(() => k.idle && k.T === 9, 1500, 6);
    out.step89 = Math.round(performance.now() - t0);
    return out;
  });
  // 250 ms authored in rAF time. The tween clock starts at the previous frame's
  // timestamp, so wall clock measured from the trigger can be up to one frame
  // interval shorter; sparse frames / hitches can stretch it (dt capped 0.1 s).
  between(timing.step23, 150, 900, 'reduced-motion 2→3 step ≈ 0.25 s (wall clock incl. hitches)');
  between(timing.step34, 150, 900, 'reduced-motion carousel step ≈ 0.25 s (wall clock incl. hitches)');
  between(timing.step89, 150, 900, 'reduced-motion 8→9 step ≈ 0.25 s (wall clock incl. hitches)');

  // Cooldown between carousel states still applies in reduced motion.
  const cd = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const out = {};
    k.setT(5); await sleep(80);
    E.wheel(120);
    await wait(() => k.idle && k.T === 6, 1000, 5);
    E.wheel(120);
    out.queued = k.queued; out.tt = k.Tt;
    await wait(() => k.Tt === 7, 2000, 5);
    await wait(() => k.idle && k.T === 7, 1000, 5);
    out.finalT = k.T;
    return out;
  });
  check(cd.queued === 1 && cd.tt === 6 && cd.finalT === 7, 'carousel cooldown (1100 ms) still gates the next step in reduced motion', cd);
  eq(errors.length, 0, 'no console/page errors in reduced-motion context', errors);
  await ctx.close();
}

/* --------------------------------------------------------------- fallback */

async function fallbackSuite(browser) {
  suite('Hero fallback pipeline (25 fps <video> → rVFC capture)');
  const { ctx, page, errors, requests, external } = await openPage(browser, {
    viewport: { width: 1440, height: 900 },
  });
  await page.goto(URL + '?no3d', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
  await installHelpers(page);
  eq(await page.evaluate(() => window.__kalapa.no3d), true, 'fallback suite runs with ?no3d (no WebGL stalls)');
  const beforeStart = requests.length;
  const t0 = Date.now();
  await page.evaluate(() => window.__kalapa.startFallback('e2e-forced'));
  await page.waitForTimeout(250);
  const sixtyAfterStart = requests.slice(beforeStart).filter((u) => u === CLIP_A_60 || u === CLIP_B_60);
  eq(sixtyAfterStart.length, 0, 'no 60 fps clip requests are issued once fallback takes over');
  const early = await page.evaluate(() => ({ mode: window.__kalapa.heroStats.mode, fallbackMode: window.__kalapa.heroStats.fallbackMode, totals: window.__kalapa.heroStats.totals }));
  eq(early.mode, 'fallback', 'fallback mode engages on worker failure');
  eq(early.fallbackMode, true, 'fallbackMode flag set');
  eq(early.totals.A, 130, 'fallback clip A uses 130 frames (25 fps)');
  eq(early.totals.B, 130, 'fallback clip B uses 130 frames (25 fps)');

  await page.waitForFunction(() => window.__kalapa.heroStats.hasFrame, null, { timeout: 30000 });
  const firstAt = Date.now() - t0;
  await page.waitForFunction(() => window.__kalapa.heroStats.clipDone.A && window.__kalapa.heroStats.clipDone.B, null, { timeout: 120000 });
  const doneAt = Date.now() - t0;
  const stats = await page.evaluate(() => window.__kalapa.heroStats);
  eq(stats.receivedA, 130, 'all 130 frames captured from clip A');
  eq(stats.receivedB, 130, 'all 130 frames captured from clip B');
  eq(stats.error, 'e2e-forced', 'fallback reason recorded');
  check(requests.includes(CLIP_A_25) && requests.includes(CLIP_B_25), 'fallback fetched the two local 25 fps clips', requests.filter((u) => /clip-[ab]-25\.mp4$/.test(u)));
  const gen = [...new Set(requests.filter((u) => /\/assets\/videos\/clip-[ab]-(25|60)\.mp4$/.test(u)))];
  check(gen.includes(CLIP_A_25) && gen.includes(CLIP_B_25) && gen.every((u) => u === CLIP_A_25 || u === CLIP_B_25 || u === CLIP_A_60 || u === CLIP_B_60), 'fallback video URLs resolve to the local 25 fps clips', gen);
  console.log(`    (fallback first frame ${firstAt} ms, both clips ${doneAt} ms)`);

  // Worker-style progress mapping still addresses fallback frames.
  const mapped = await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep, wait = window.__e2eWait;
    const out = {};
    k.setT(0); await sleep(100);
    E.wheel(720); // +0.3
    await wait(() => k.heroP > 0.29, 2000, 16);
    await wait(() => Math.abs(k.heroStats.lastDrawn - Math.round((k.heroP / 0.66) * 129)) <= 1, 2000, 16);
    out.p1 = +k.heroP.toFixed(3); out.drawn1 = k.heroStats.lastDrawn; out.expect1 = Math.round((k.heroP / 0.66) * 129);
    // directly probe a clip-B position without triggering handoff
    await sleep(40);
    E.wheel(1200); // target 0.8
    await wait(() => k.heroP > 0.78, 2000, 16);
    const idx = 130 + Math.round(((k.heroP - 0.66) / 0.34) * 129);
    await wait(() => Math.abs(k.heroStats.lastDrawn - (130 + Math.round(((k.heroP - 0.66) / 0.34) * 129))) <= 1, 2500, 16);
    out.p2 = +k.heroP.toFixed(3); out.drawn2 = k.heroStats.lastDrawn; out.expect2 = 130 + Math.round(((k.heroP - 0.66) / 0.34) * 129);
    out.visible = k.layers.heroCv;
    return out;
  });
  check(mapped.visible === 'visible', 'fallback frames are painted on the hero canvas', mapped.visible);
  near(mapped.drawn1, mapped.expect1, 2, 'fallback clip A frame maps to progress (split 0.66)');
  near(mapped.drawn2, mapped.expect2, 2, 'fallback clip B frame maps to progress (split 0.66)');

  // Screenshots from the fallback pipeline for visual comparison.
  await page.evaluate(() => window.__kalapa.setT(0));
  await page.waitForTimeout(100);
  await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep;
    k.setT(0); await sleep(60);
    E.wheel(720); await sleep(900);
  });
  await page.screenshot({ path: join(SHOTS, 'fallback-p30.png') });
  await page.evaluate(async () => {
    const k = window.__kalapa, E = window.__e2e, sleep = window.__e2eSleep;
    k.setT(0); await sleep(60);
    E.wheel(1920); await sleep(1100);
  });
  await page.screenshot({ path: join(SHOTS, 'fallback-p80.png') });
  eq(external.length, 0, 'no external network requests attempted in fallback pipeline', external);
  eq(errors.length, 0, 'no console/page errors in fallback pipeline', errors);
  await ctx.close();
}

/* ------------------------------------------------------------------- main */

async function main() {
  await mkdir(SHOTS, { recursive: true });
  await staticChecks();

  const server = await startServer();
  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: [
      '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required', '--mute-audio',
    ],
  });
  try {
    // ---- A. full desktop page: 3D jars, hero worker, idle compositing, shots
    const d = await openPage(browser, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = d.page;
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
    await installHelpers(page);
    await waitHeroFrame(page);
    await waitJarReady(page);
    await desktopBoot(page, d.requests, d.errors);
    await idleSuite(page);
    await desktopShots(page);
    suite('Desktop — final request & error audit');
    eq(d.errors.length, 0, 'no console errors / page errors over the whole desktop session', d.errors);
    eq(d.failed.length, 0, 'no failed network requests', d.failed);
    const outside = d.requests.filter((u) => !u.startsWith(URL) && !u.startsWith('data:') && !u.startsWith('blob:'));
    eq(outside.length, 0, 'no requests outside the local server for the whole session', outside);
    eq(d.external.length, 0, 'no external requests attempted (offline guard) over the whole desktop session', d.external);
    const threeAddons = d.requests.filter((u) => u.startsWith(THREE_ADDONS));
    check(threeAddons.length >= 4 && threeAddons.every((u) => /\/vendor\/three\/examples\/jsm\/.+\.js$/.test(u)), 'three.js addons loaded from the local vendored import-map path', threeAddons);
    check(d.requests.includes(THREE_CORE), 'three core loaded from the local vendored import-map path');
    const glbs = [...new Set(d.requests.filter((u) => /\/assets\/models\/jar-/.test(u)))].sort();
    eq(glbs.length, 6, 'all six jar GLBs requested from local assets/models/', glbs);
    check(glbs.every((u) => /^http:\/\/localhost:\d+\/assets\/models\/jar-(classic|pandan|gula|coffee|salted|ube)\.glb$/.test(u)), 'GLB URLs match the local assets/models/jar-<key>.glb template', glbs);
    const clips = d.requests.filter((u) => u === CLIP_A_60 || u === CLIP_B_60);
    check(clips.length >= 2, '60 fps hero clips fetched locally from assets/videos/');
    await d.ctx.close();

    // ---- B. lite desktop pages (?no3d): deterministic input, queue & story timing
    suite('Lite desktop (?no3d) — WebGL stage skipped');
    const openLite = async () => {
      const o = await openPage(browser, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      await o.page.goto(URL + '?no3d', { waitUntil: 'domcontentloaded' });
      await o.page.waitForFunction(() => window.__kalapa, null, { timeout: 15000 });
      await installHelpers(o.page);
      return o;
    };
    const l = await openLite();
    const lite = l.page;
    const liteBoot = await lite.evaluate(() => ({ no3d: window.__kalapa.no3d, gl: window.__kalapa.layers.gl, hero: window.__kalapa.heroStats.mode, ready: window.__kalapa.jarWorld.ready }));
    eq(liteBoot.no3d, true, '?no3d flag active');
    eq(liteBoot.gl, 'hidden', '#gl stays hidden in lite mode');
    eq(liteBoot.ready, false, 'jar world not initialised in lite mode');
    eq(liteBoot.hero, 'worker', 'hero WebCodecs worker still starts in lite mode');
    eq(l.requests.filter((u) => u.startsWith(localVendor('three/'))).length, 0, 'no three.js modules requested in lite mode');
    eq(l.external.length, 0, 'no external requests attempted in lite desktop session', l.external);
    await waitHeroFrame(lite);
    await wheelSuite(lite);
    await carouselSuite(lite);
    suite('Lite desktop — input audit');
    eq(l.errors.length, 0, 'no console/page errors across lite desktop input suites', l.errors);
    eq(l.failed.length, 0, 'no failed network requests in lite desktop input suites', l.failed);
    await l.ctx.close();

    // Fresh lite page for the story: lazy-entry assertions need no prior T > 8.4.
    const l2 = await openLite();
    await storySuite(l2.page, l2.requests, l2.errors);
    suite('Lite desktop — story audit');
    eq(l2.failed.length, 0, 'no failed network requests in the story suite', l2.failed);
    await l2.ctx.close();

    await mobileSuite(browser);
    await mobileShotsSuite(browser);
    await tabletSuite(browser);
    await reducedSuite(browser);
    if (process.env.SKIP_FALLBACK !== '1') await fallbackSuite(browser);
    else console.log('\n── Hero fallback (skipped via SKIP_FALLBACK=1)');
  } finally {
    await browser.close();
    server.kill();
  }

  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  console.log(`\n${'═'.repeat(62)}`);
  console.log(`  ${passed}/${results.length} checks passed${failed.length ? `, ${failed.length} FAILED` : ''}`);
  if (failed.length) {
    for (const f of failed) console.log(`   ✗ [${f.suite}] ${f.msg}  →  ${fmt(f.detail)}`);
    await writeFile(join(SHOTS, 'last-failures.json'), JSON.stringify(failed, null, 2));
    process.exitCode = 1;
  } else {
    console.log('  All checks passed. Screenshots for visual review are in tests/shots/.');
  }
}

main().catch((err) => {
  console.error('\nTest runner crashed:', err);
  process.exit(2);
});
