// KALAPA — main thread orchestrator: state machine, input, UI and layers.
import {
  clamp, lerp, seg, easeOutCubic, easeOutQuart, easeInOutCubic, easeOutBack,
  mixHex, stageColour,
} from './lib/math.js';
import { DissolveField } from './lib/dissolve.js';
import {
  computeLayout, isMobileViewport, GLB_ASPECT_FALLBACK,
} from './lib/layout.js';
import { FLAVOURS, JarWorld } from './lib/jars.js';
import { HeroFrames } from './lib/heroFrames.js';
import { asset } from './lib/assets.js';

/* ------------------------------------------------------------------ assets */

const HERO_POSTER_URL = asset('images/hero-poster.png');
const STORY_POSTER_URL = asset('images/story-poster.png');
const STORY_VIDEO_URL = asset('videos/story-loop.mp4');
const CHUNKS_URL = asset('images/chunks-sheet.png');

/* ------------------------------------------------------------ DOM handles */

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const stage = $('stage');
const bg = $('bg');
const heroImg = $('heroImg');
const heroCv = $('heroCv');
const story = $('story');
const storyVid = $('storyVid');
const dissA = $('dissA');
const dissB = $('dissB');
const glow = $('glow');
const orbitBack = $('orbitBack');
const ringCircle = $('ringCircle');
const glCanvas = $('gl');
const orbitEl = $('orbit');
const orbitHead = $('orbitHead');
const orbitTitle = $('orbitTitle');
const orbitSub = $('orbitSub');
const orbitCallouts = [...document.querySelectorAll('#orbit .callout')];
const chunksEl = $('chunks');
const chunkEls = [...document.querySelectorAll('#chunks .chunk')];
const car = $('car');
const carTitle = $('carTitle');
const carSub = $('carSub');
const flav = $('flav');
const flavName = $('flavName');
const flavDesc = $('flavDesc');
const carControls = $('carControls');
const prevBtn = $('prevBtn');
const nextBtn = $('nextBtn');
const basketBtn = $('basketBtn');
const storyUI = $('storyUI');
const storyText = $('storyText');
const storyTitle = $('storyTitle');
const storyScript = $('storyScript');
const storyPara = $('storyPara');
const storyRule = $('storyRule');
const statEls = [...document.querySelectorAll('#storyStats .stat')];
const shopBtn = $('shopBtn');
const nav = $('nav');
const hint = $('hint');

/* --------------------------------------------------------------- constants */

const DURATIONS = { 0: 1.2, 1: 1.8, 2: 1.6, 8: 2.0, car: 0.75 };
const SPLIT = 0.66;
const MAX_STATE = 9;

const CHUNK_DEFS = [
  { x: 117, y: 395, w: 533, h: 556, rx: -0.62, ry: -0.6, rot: 14 },
  { x: 775, y: 322, w: 513, h: 650, rx: 0.6, ry: -0.62, rot: -22 },
  { x: 1425, y: 439, w: 521, h: 518, rx: 0.98, ry: 0.1, rot: 8 },
  { x: 345, y: 1126, w: 556, h: 585, rx: 0.66, ry: 0.66, rot: -12 },
  { x: 1124, y: 1141, w: 565, h: 585, rx: -0.7, ry: 0.62, rot: 18 },
];

// Ring-relative callout anchors, matched to the five .callout children.
const CALLOUT_DEFS = [
  { x: -1.14, y: -0.5, dot: 'after' },
  { x: 1.05, y: -0.78, dot: 'before' },
  { x: -1.12, y: 0.5, dot: 'after' },
  { x: 1.13, y: 0.42, dot: 'before' },
  { x: 0.5, y: 1.02, dot: 'before' },
];

// Portrait layouts pull the labels off the ring vertically so they never
// collide with the jar or the coconut chunks.
const CALLOUT_DEFS_MOBILE = [
  { x: -0.48, y: -1.32, dot: 'after' },
  { x: 0.52, y: -1.16, dot: 'before' },
  { x: -0.5, y: 1.2, dot: 'after' },
  { x: 0.5, y: 1.36, dot: 'before' },
  { x: 0, y: 1.56, dot: 'before' },
];

const STORY_REVEALS = [storyScript, storyPara, storyRule, statEls[0], statEls[1], statEls[2], shopBtn];

// Optional lite mode (…/?no3d): skips the WebGL jar stage entirely. Useful on
// devices without WebGL and for deterministic input/timing tests.
const NO_3D = /(?:^|[?&])no3d(?:[=&]|$)/.test(window.location.search);

/* ------------------------------------------------------------ runtime state */

// Scroll state. T is the continuous stage position (0..9), Tt the integer
// target. Between integers T is driven by a linear time tween.
let T = 0;
let Tt = 0;
let tween = null;
let queued = 0;
let lastStepAt = -1e9;

// Hero video scrub.
let heroP = 0;
let heroTarget = 0;

// Input trackers.
let lastWheelAt = -1e9;
let wheelPeak = 0;
let wheelSuppressed = false;
let touchActive = false;
let touchId = null;
let touchMode = 'none';
let touchLastY = 0;
let touchAccum = 0;
let touchFired = false;

// Story video state.
let storyEntered = false;
let storyActive = false;

// Layout / world.
let jarAspect = GLB_ASPECT_FALLBACK;
let layout = null;
let viewVW = 1;
let viewVH = 1;
let flavourIndex = -1;
let basketCount = 0;
let jarError = null;

const motionQuery = typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;
let reduced = !!(motionQuery && motionQuery.matches);
if (motionQuery) {
  const onMotion = (e) => { reduced = !!e.matches; };
  if (typeof motionQuery.addEventListener === 'function') motionQuery.addEventListener('change', onMotion);
  else if (typeof motionQuery.addListener === 'function') motionQuery.addListener(onMotion);
}

/* ------------------------------------------------------------ style helpers */

function setCss(el, prop, value) {
  let cache = el.__kalapaCss;
  if (!cache) cache = el.__kalapaCss = {};
  if (cache[prop] === value) return;
  cache[prop] = value;
  el.style[prop] = value;
}

function setLayerVisible(el, visible) {
  setCss(el, 'visibility', visible ? 'visible' : 'hidden');
}

function dynUnit() {
  return layout ? Math.max(layout.U, 0.6) : 1;
}

/**
 * Reveal helper: opacity easeOutCubic(p), translateY (1-e)*dy*dyn, blur
 * (1-e)*blur. `p` is the raw progress; callers combine fades into it.
 */
function reveal(el, p, dy = 0, blur = 0) {
  const e = easeOutCubic(clamp(p));
  const ty = (1 - e) * dy * dynUnit();
  setCss(el, 'opacity', e.toFixed(4));
  setCss(el, 'transform', `translateY(${ty.toFixed(3)}px)`);
  if (blur > 0) setCss(el, 'filter', e >= 0.9995 ? 'none' : `blur(${((1 - e) * blur).toFixed(3)}px)`);
  else setCss(el, 'filter', 'none');
  setLayerVisible(el, e > 0.0004);
  return e;
}

function computeCarPos(t) {
  if (t >= 8) return { pos: 5, frac: 1, index: 5 };
  if (t < 3) return { pos: 0, frac: 0, index: 0 };
  const k = Math.min(4, Math.floor(t - 3));
  const frac = clamp(t - 3 - k);
  const pos = k + easeOutQuart(frac);
  return { pos, frac, index: clamp(Math.round(pos), 0, 5) };
}

/* ------------------------------------------------------------------ layout */

const dissolveAField = new DissolveField(dissA);
const dissolveBField = new DissolveField(dissB);

// Chunk sheet crops stay fixed in sheet space; only their on-screen size moves.
chunkEls.forEach((el, i) => {
  const d = CHUNK_DEFS[i];
  el.style.backgroundImage = `url("${CHUNKS_URL}")`;
  el.style.backgroundSize = `${((2048 / d.w) * 100).toFixed(4)}% ${((2048 / d.h) * 100).toFixed(4)}%`;
  el.style.backgroundPosition = `${((d.x / (2048 - d.w)) * 100).toFixed(4)}% ${((d.y / (2048 - d.h)) * 100).toFixed(4)}%`;
});

heroImg.draggable = false;
heroImg.decoding = 'async';
heroImg.src = HERO_POSTER_URL;

function positionCallouts(lay) {
  if (!lay) return;
  const { orbit, ringR, VW, VH, mobile } = lay;
  const defs = mobile ? CALLOUT_DEFS_MOBILE : CALLOUT_DEFS;
  defs.forEach((def, i) => {
    const el = orbitCallouts[i];
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const ax = orbit.x + def.x * ringR;
    const ay = orbit.y + def.y * ringR;
    let left = def.dot === 'after' ? ax - w : ax;
    let top = ay - h / 2;
    left = clamp(left, 8, Math.max(8, VW - w - 8));
    top = clamp(top, 8, Math.max(8, VH - h - 8));
    el.style.left = `${left.toFixed(2)}px`;
    el.style.top = `${top.toFixed(2)}px`;
  });
}

function applyLayout() {
  const lay = layout;
  if (!lay) return;
  const { VW, VH, mobile, U, uM, hero, orbit, car: carLay, ringR } = lay;

  stage.style.setProperty('--U', `${U}px`);
  stage.style.setProperty('--uM', `${mobile ? uM : U}px`);
  stage.style.setProperty('--dyn', `${Math.max(U, 0.6)}px`);

  // Hero poster sits in exactly the frame the canvas draws.
  heroImg.style.left = `${lay.frameX}px`;
  heroImg.style.top = `${lay.frameY}px`;
  heroImg.style.width = `${lay.frameW}px`;
  heroImg.style.height = `${lay.frameH}px`;
  heroImg.style.objectFit = 'fill';

  // Orbit ring + heading.
  ringCircle.setAttribute('cx', orbit.x.toFixed(2));
  ringCircle.setAttribute('cy', orbit.y.toFixed(2));
  ringCircle.setAttribute('r', ringR.toFixed(2));
  const titleTop = orbit.y + ringR + (mobile ? 0.78 * ringR : 58 * U);
  orbitHead.style.top = `${titleTop.toFixed(2)}px`;

  // Carousel flavour block sits below the centre jar.
  const flavTop = carLay.y + carLay.h / 2 + (mobile ? 34 : 46 * Math.max(U, 0.55));
  flav.style.top = `${flavTop.toFixed(2)}px`;

  // Glow behind the active jar.
  const gw = carLay.h * 1.25;
  const gh = carLay.h * 0.3;
  glow.style.width = `${gw.toFixed(2)}px`;
  glow.style.height = `${gh.toFixed(2)}px`;
  glow.style.left = `${(carLay.x - gw / 2).toFixed(2)}px`;
  glow.style.top = `${(carLay.y + carLay.h * 0.47 - gh / 2).toFixed(2)}px`;

  // Chunks around the orbit ring.
  chunkEls.forEach((el, i) => {
    const d = CHUNK_DEFS[i];
    const w = mobile ? 54 * uM : 78 * U;
    el.style.width = `${w.toFixed(2)}px`;
    el.style.height = `${(w * d.h / d.w).toFixed(2)}px`;
    el.style.left = `${(orbit.x + d.rx * ringR).toFixed(2)}px`;
    el.style.top = `${(orbit.y + d.ry * ringR).toFixed(2)}px`;
  });

  dissolveAField.build(VW, VH);
  dissolveBField.build(VW, VH);
  heroFrames.resize(VW, VH);
  positionCallouts(lay);
  if (jarWorld) {
    jarWorld.setLayout(lay);
    jarWorld.dirty = true;
  }
}

function rebuildLayout() {
  viewVW = Math.max(1, window.innerWidth);
  viewVH = Math.max(1, window.innerHeight);
  const mobile = isMobileViewport(viewVW, viewVH);
  layout = computeLayout(viewVW, viewVH, mobile, jarAspect);
  root.classList.toggle('is-mobile', mobile);
  applyLayout();
}

/* ------------------------------------------------------------ hero frames */

const heroFrames = new HeroFrames({
  canvas: heroCv,
  onFirstFrame: () => { /* layer visibility is resolved in renderFrame */ },
  onStatus: () => {},
});

/* -------------------------------------------------------------- jar world */

function handleAspect(aspect) {
  if (!Number.isFinite(aspect) || aspect <= 0.05 || Math.abs(aspect - jarAspect) < 1e-4) return;
  jarAspect = aspect;
  rebuildLayout();
  if (jarWorld) jarWorld.dirty = true;
}

function handleJarError(err, key) {
  jarError = `${key}: ${(err && err.message) || err}`;
  console.warn('[KALAPA] jar failed to build:', jarError);
}

const jarWorld = new JarWorld({
  canvas: glCanvas,
  onAspect: handleAspect,
  onProgress: () => {},
  onError: handleJarError,
  onReady: () => { jarWorld.dirty = true; },
});

/* ----------------------------------------------------------- state machine */

function isHeroMode() {
  return T === 0 && Tt === 0;
}

function isIdle() {
  return !tween && T === Tt;
}

function durationFor(from, to) {
  if (reduced) return 0.25;
  const a = Math.min(from, to);
  const b = Math.max(from, to);
  if (b - a === 1) {
    if (a === 0) return DURATIONS[0];
    if (a === 1) return DURATIONS[1];
    if (a === 2) return DURATIONS[2];
    if (a === 8) return DURATIONS[8];
    if (a >= 3 && a <= 7) return DURATIONS.car;
  }
  return DURATIONS.car;
}

function cooldownFor(dir, atT) {
  if (atT >= 3 - 1e-9 && atT <= 7 + 1e-9 && dir > 0) return 1100;
  if (atT >= 4 - 1e-9 && atT <= 8 + 1e-9 && dir < 0) return 1100;
  return 350;
}

function fireStep(dir, now) {
  const from = Tt;
  const to = from + dir;
  if (to < 0 || to > MAX_STATE) return false;
  if (to === 0) heroTarget = 0.97;
  queued = 0;
  lastStepAt = now;
  tween = { from: T, to, elapsed: 0, dur: durationFor(from, to) };
  Tt = to;
  return true;
}

function requestStep(dir, now = performance.now()) {
  dir = Math.sign(dir);
  if (!dir) return false;
  if (T < 1e-9 && Tt === 0) return false; // hero mode is driven by heroTarget
  const prospective = Tt + dir;
  if (prospective < 0 || prospective > MAX_STATE) return false;
  if (isIdle() && queued === 0 && now - lastStepAt >= cooldownFor(dir, T)) {
    return fireStep(dir, now);
  }
  queued = dir; // one slot deep; the latest intent wins a reversal
  return false;
}

function pumpQueued(now) {
  if (!queued || !isIdle() || T === 0) return;
  const dir = queued;
  const to = T + dir;
  if (to < 0 || to > MAX_STATE) { queued = 0; return; }
  if (now - lastStepAt < cooldownFor(dir, T)) return;
  fireStep(dir, now);
}

function beginHandoff(now) {
  heroTarget = 1;
  heroP = 1;
  queued = 0;
  lastStepAt = now;
  tween = { from: 0, to: 1, elapsed: 0, dur: durationFor(0, 1) };
  Tt = 1;
  // Inertia from the wheel stream that finished the hero must not carry on
  // into the next step; it is disarmed until that stream has gone quiet.
  wheelSuppressed = true;
}

/* ------------------------------------------------------------------- input */

function heroWheelDelta(e) {
  const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? (window.innerHeight || 900) : 1;
  return (e.deltaY * scale) / 2400;
}

function wheelPixels(e) {
  if (e.deltaMode === 1) return e.deltaY * 16;
  if (e.deltaMode === 2) return e.deltaY * (window.innerHeight || 900);
  return e.deltaY;
}

function onWheel(e) {
  e.preventDefault();
  const now = performance.now();

  if (isHeroMode()) {
    heroTarget = clamp(heroTarget + heroWheelDelta(e), 0, 1);
    lastWheelAt = now;
    wheelPeak = 0;
    wheelSuppressed = false;
    return;
  }

  const dy = wheelPixels(e);
  const ad = Math.abs(dy);
  const gap = now - lastWheelAt;
  lastWheelAt = now;
  if (ad < 0.01) return;
  const dir = dy > 0 ? 1 : -1;

  // Running momentum peak, decayed 0.9x per event.
  wheelPeak *= 0.9;
  const quiet = gap >= 180;
  const spike = ad > Math.max(14, 1.8 * wheelPeak);

  if (wheelSuppressed) {
    // Still inside the stream that drove the hero to its end: keep ignoring
    // it until a real 180ms quiet gap starts a fresh gesture.
    wheelPeak = Math.max(wheelPeak, ad);
    if (quiet) {
      wheelSuppressed = false;
      wheelPeak = ad;
      requestStep(dir, now);
    }
    return;
  }

  if (quiet) {
    wheelPeak = ad;
    requestStep(dir, now);
    return;
  }

  if (spike) {
    wheelPeak = ad;
    requestStep(dir, now);
    return;
  }

  wheelPeak = Math.max(wheelPeak, ad);

  // Continuous scroll: allow a step every 1.5s after the previous one.
  if (ad > 8 && now - lastStepAt >= 1500) {
    requestStep(dir, now);
  }
}

function onKeyDown(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  const isSpace = k === ' ' || k === 'Spacebar' || e.code === 'Space';
  const down = k === 'ArrowDown' || k === 'PageDown' || isSpace;
  const up = k === 'ArrowUp' || k === 'PageUp';
  if (!down && !up) return;

  if (isSpace) {
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('button, a, input, textarea, select, [contenteditable]')) return;
  }
  e.preventDefault();
  const dir = down ? 1 : -1;
  if (isHeroMode()) {
    heroTarget = clamp(heroTarget + dir * 0.16, 0, 1);
    return;
  }
  requestStep(dir);
}

function findTouch(touches, id) {
  for (const t of touches) if (t.identifier === id) return t;
  return null;
}

function onTouchStart(e) {
  if (touchActive || e.touches.length > 1) return;
  const t = e.changedTouches[0];
  if (!t) return;
  touchActive = true;
  touchId = t.identifier;
  touchLastY = t.clientY;
  touchAccum = 0;
  touchFired = false;
  touchMode = isHeroMode() ? 'hero' : 'step';
}

function onTouchMove(e) {
  if (!touchActive) return;
  const t = findTouch(e.changedTouches, touchId) || findTouch(e.touches, touchId);
  if (!t) return;
  if (e.cancelable) e.preventDefault();
  const dy = touchLastY - t.clientY; // swipe up = forward
  touchLastY = t.clientY;

  if (touchMode === 'hero') {
    if (!isHeroMode()) {
      // The hero handed off mid-touch; ignore the rest of this gesture.
      touchMode = 'none';
      return;
    }
    heroTarget = clamp(heroTarget + (dy * 2.4) / 2400, 0, 1);
    return;
  }

  if (touchMode === 'step') {
    touchAccum += dy;
    if (!touchFired && Math.abs(touchAccum) >= 70) {
      const dir = Math.sign(touchAccum);
      touchAccum = 0;
      touchFired = true;
      requestStep(dir);
    }
  }
}

function onTouchEnd(e) {
  if (!touchActive) return;
  if (e.touches && e.touches.length > 0) {
    const still = findTouch(e.touches, touchId);
    if (still) return;
  }
  touchActive = false;
  touchId = null;
  touchMode = 'none';
  touchAccum = 0;
}

function canStepArrow(dir) {
  if (tween || T !== Tt) return false;
  if (T < 3 - 1e-9 || T > 8 + 1e-9) return false;
  if (dir < 0) return T > 3 + 1e-9;
  return T < 8 - 1e-9;
}

prevBtn.addEventListener('click', (e) => {
  e.preventDefault();
  if (canStepArrow(-1)) requestStep(-1);
});

nextBtn.addEventListener('click', (e) => {
  e.preventDefault();
  if (canStepArrow(1)) requestStep(1);
});

basketBtn.addEventListener('click', (e) => {
  e.preventDefault();
  if (T >= 3 - 1e-9 && T <= 8 + 1e-9) {
    basketCount++;
    basketBtn.dataset.count = String(basketCount);
  }
});

shopBtn.addEventListener('click', (e) => {
  e.preventDefault();
  if (T > 8.4) shopBtn.dataset.clicked = 'true';
});

/* ------------------------------------------------------------ per-frame UI */

function setButtonState(btn, enabled) {
  const wantDisabled = !enabled;
  if (btn.disabled !== wantDisabled) btn.disabled = wantDisabled;
  setCss(btn, 'pointerEvents', enabled ? 'auto' : 'none');
}

function renderFrame(nowMs, timeSec) {
  const lay = layout;
  if (!lay) return;
  const { VW, VH, U, mobile, hero, orbit, car: carLay } = lay;

  setCss(bg, 'backgroundColor', stageColour(T));

  /* ---- hero video layers (visible only before the 0.45 dissolve) */
  const heroStage = T < 0.45;
  heroFrames.setActive(heroStage);
  heroFrames.setProgress(heroP, heroTarget, T);
  let posterShown = false;
  if (heroStage) {
    posterShown = !heroFrames.hasFrame;
    setCss(heroImg, 'visibility', posterShown ? 'visible' : 'hidden');
  } else {
    setCss(heroImg, 'visibility', 'hidden');
  }

  /* ---- story layer + lazy video */
  const storyLayer = T >= 8.45;
  setLayerVisible(story, storyLayer);
  const storyOp = storyLayer ? easeOutCubic(seg(T, 8.45, 8.7)) : 0;
  setCss(storyVid, 'opacity', storyOp.toFixed(4));

  const wantStory = T > 8.4;
  if (wantStory && !storyEntered) {
    storyEntered = true;
    storyVid.setAttribute('poster', STORY_POSTER_URL);
    storyVid.setAttribute('src', STORY_VIDEO_URL);
    try { storyVid.load(); } catch (_) {}
  }
  if (wantStory && !storyActive) {
    storyActive = true;
    const pr = storyVid.play();
    if (pr && typeof pr.catch === 'function') pr.catch(() => {});
  } else if (!wantStory && storyActive) {
    storyActive = false;
    try { storyVid.pause(); } catch (_) {}
  }

  /* ---- dissolves */
  if (T < 0.45) {
    const raw = seg(T, 0, 0.45);
    const p = reduced ? (raw < 0.5 ? 0 : 1) : easeInOutCubic(raw);
    dissolveAField.render(p, '#F6F3EE', hero.x, hero.y, reduced && p >= 1);
  } else if (T >= 2 && T < 2.35) {
    const raw = seg(T, 2, 2.35);
    const p = reduced ? (raw < 0.5 ? 0 : 1) : raw;
    dissolveAField.render(p, '#17130A', orbit.x, orbit.y, reduced && p >= 1);
  } else {
    dissolveAField.hide();
  }
  if (T >= 8 && T < 8.45) {
    const raw = seg(T, 8, 8.45);
    const p = reduced ? (raw < 0.5 ? 0 : 1) : raw;
    dissolveBField.render(p, '#E7DFD2', carLay.x, carLay.y, reduced && p >= 1);
  } else {
    dissolveBField.hide();
  }

  /* ---- orbit stage (1 < T < 2.35) */
  const orbitRange = T > 1 && T < 2.35;
  const orbitAlpha = 1 - seg(T, 2, 2.2);
  const showOrbit = orbitRange && orbitAlpha > 0.0005;
  setLayerVisible(orbitEl, showOrbit);
  if (showOrbit) {
    setCss(orbitEl, 'opacity', orbitAlpha.toFixed(4));
    reveal(orbitTitle, seg(T, 1.05, 1.5), 0, 10);
    reveal(orbitSub, seg(T, 1.12, 1.55), 0, 8);
    for (let i = 0; i < orbitCallouts.length; i++) {
      const p = seg(T, 1.22 + 0.12 * i, 1.48 + 0.12 * i);
      reveal(orbitCallouts[i], p, 0, 6);
    }
  } else {
    setCss(orbitEl, 'opacity', '0');
    // Revealed children carry inline visibility, which overrides an inherited
    // hidden; reset them so a jump out of the orbit range cannot leave leaks.
    for (const el of [orbitTitle, orbitSub, ...orbitCallouts]) {
      setCss(el, 'opacity', '0');
      setLayerVisible(el, false);
    }
  }

  const ringAlpha = easeOutCubic(seg(T, 1.1, 1.4)) * orbitAlpha;
  const showRing = orbitRange && ringAlpha > 0.0005;
  setLayerVisible(orbitBack, showRing);
  setCss(orbitBack, 'opacity', showRing ? ringAlpha.toFixed(4) : '0');

  /* ---- coconut chunks */
  const showChunks = orbitRange && orbitAlpha > 0.0005 && T > 1.12;
  setLayerVisible(chunksEl, showChunks);
  if (showChunks) {
    setCss(chunksEl, 'opacity', orbitAlpha.toFixed(4));
    for (let i = 0; i < chunkEls.length; i++) {
      const el = chunkEls[i];
      const p = seg(T, 1.12 + 0.05 * i, 1.35 + 0.05 * i);
      const ep = easeOutCubic(p);
      if (ep <= 0.0004) {
        setLayerVisible(el, false);
        setCss(el, 'opacity', '0');
        continue;
      }
      setLayerVisible(el, true);
      setCss(el, 'opacity', ep.toFixed(4));
      const scale = lerp(0.6, 1, easeOutBack(p, 1.6));
      const bob = Math.sin(2.1 * timeSec + 1.7 * i) * 4 * Math.max(U, 0.6);
      const deg = CHUNK_DEFS[i].rot + Math.sin(1.6 * timeSec + i) * 4;
      setCss(el, 'transform',
        `translate(-50%, -50%) translateY(${bob.toFixed(3)}px) rotate(${deg.toFixed(3)}deg) scale(${scale.toFixed(4)})`);
    }
  } else {
    setCss(chunksEl, 'opacity', '0');
  }

  /* ---- flavour glow */
  const glowA = seg(T, 2.5, 3) * (1 - seg(T, 8, 8.3));
  if (glowA > 0.0005) {
    const { pos } = computeCarPos(T);
    const i0 = clamp(Math.floor(pos), 0, 5);
    const i1 = clamp(Math.ceil(pos), 0, 5);
    const col = mixHex(FLAVOURS[i0].glow, FLAVOURS[i1].glow, clamp(pos - i0));
    setCss(glow, 'background', `radial-gradient(closest-side, ${col}, transparent)`);
    setCss(glow, 'opacity', glowA.toFixed(4));
    setLayerVisible(glow, true);
  } else {
    setLayerVisible(glow, false);
    setCss(glow, 'opacity', '0');
  }

  /* ---- carousel UI (2.3 < T < 8.5) */
  const carLayer = T > 2.3 && T < 8.5;
  setLayerVisible(car, carLayer);
  if (carLayer) {
    const fade = 1 - seg(T, 8, 8.25);
    reveal(carTitle, seg(T, 2.55, 2.95) * fade, 14, 6);
    reveal(carSub, seg(T, 2.6, 3) * fade, 14, 0);

    const { frac, index } = computeCarPos(T);
    const tv = clamp(seg(T, 2.65, 3) * fade * (1 - Math.sin(Math.PI * frac)));
    if (index !== flavourIndex) {
      flavourIndex = index;
      flavName.textContent = FLAVOURS[index].name;
      flavDesc.textContent = FLAVOURS[index].desc;
      setCss(flavName, 'color', FLAVOURS[index].ink);
    }
    const ty = ((1 - tv) * 10).toFixed(3);
    setCss(flavName, 'opacity', tv.toFixed(4));
    setCss(flavDesc, 'opacity', tv.toFixed(4));
    setCss(flavName, 'transform', `translateY(${ty}px)`);
    setCss(flavDesc, 'transform', `translateY(${ty}px)`);
    setLayerVisible(flavName, tv > 0.0004);
    setLayerVisible(flavDesc, tv > 0.0004);

    reveal(carControls, seg(T, 2.7, 3.05) * fade, 14, 0);
  } else {
    setCss(carTitle, 'opacity', '0');
    setLayerVisible(carTitle, false);
    setCss(carSub, 'opacity', '0');
    setLayerVisible(carSub, false);
    setCss(flavName, 'opacity', '0');
    setLayerVisible(flavName, false);
    setCss(flavDesc, 'opacity', '0');
    setLayerVisible(flavDesc, false);
    setCss(carControls, 'opacity', '0');
    setLayerVisible(carControls, false);
  }

  // Controls only accept clicks for 3 <= T <= 8; arrows only while idle.
  const btnActive = T >= 3 - 1e-9 && T <= 8 + 1e-9;
  const idle = !tween && T === Tt;
  const canPrev = btnActive && idle && T > 3 + 1e-9;
  const canNext = btnActive && idle && T < 8 - 1e-9;
  setButtonState(prevBtn, canPrev);
  setButtonState(nextBtn, canNext);
  setButtonState(basketBtn, btnActive);

  /* ---- story UI (T > 8.4, revealed from 8.55) */
  const storyUIVisible = T > 8.4 && T >= 8.55;
  setLayerVisible(storyUI, storyUIVisible);
  if (storyUIVisible) {
    reveal(storyTitle, seg(T, 8.55, 8.8), 0, 10);
    let pillP = 0;
    for (let i = 0; i < STORY_REVEALS.length; i++) {
      const p = seg(T, 8.6 + 0.035 * i, 8.8 + 0.03 * i);
      reveal(STORY_REVEALS[i], p, 16, 0);
      if (i === STORY_REVEALS.length - 1) pillP = p;
    }
    const shopOn = T > 8.4 && pillP > 0.6;
    setButtonState(shopBtn, shopOn);
  } else {
    // Children revealed at T ≥ 8.55 hold inline visibility/opacity, so they
    // must be reset explicitly when the story UI is hidden again (going back
    // from the story to the carousel or to the hero).
    setCss(storyTitle, 'opacity', '0');
    setLayerVisible(storyTitle, false);
    for (const el of STORY_REVEALS) {
      setCss(el, 'opacity', '0');
      setLayerVisible(el, false);
    }
    setButtonState(shopBtn, false);
  }

  /* ---- nav + hint */
  const navA = 1 - seg(T, 0, 0.3);
  setCss(nav, 'opacity', navA.toFixed(4));
  setLayerVisible(nav, navA > 0.0005);

  const hintA = T > 0 ? 0 : 0.6 * (1 - seg(heroP, 0, 0.06));
  setCss(hint, 'opacity', hintA.toFixed(4));
  setLayerVisible(hint, hintA > 0.0005);

  /* ---- 3D stage: renders only on T / layout / readiness changes */
  jarWorld.setLayout(lay);
  jarWorld.update(T);
}

/* ------------------------------------------------------------- main loop */

let lastTs = null;

function frame(ts) {
  const now = performance.now();
  const dt = lastTs === null ? 0 : clamp((ts - lastTs) / 1000, 0, 0.1);
  lastTs = ts;

  if (tween) {
    tween.elapsed += dt;
    const raw = tween.dur > 0 ? Math.min(1, tween.elapsed / tween.dur) : 1;
    T = lerp(tween.from, tween.to, raw);
    if (raw >= 1) {
      T = tween.to;
      const arrived = tween.to;
      tween = null;
      if (arrived === 0) {
        heroP = 1;
        heroTarget = 0.97;
        wheelSuppressed = false;
        wheelPeak = 0;
      }
    }
  }

  if (isHeroMode()) {
    heroP += (heroTarget - heroP) * (1 - Math.exp(-7 * dt));
    if (heroTarget >= 1 - 1e-9 && heroP > 0.985 && heroTarget > heroP) {
      beginHandoff(now);
    }
  } else if (queued) {
    pumpQueued(now);
  }
  if (isHeroMode() && queued) queued = 0;

  renderFrame(now, ts / 1000);
  requestAnimationFrame(frame);
}

/* -------------------------------------------------------------------- boot */

function onResize() {
  rebuildLayout();
}

function boot() {
  rebuildLayout();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { if (layout) positionCallouts(layout); }).catch(() => {});
  }
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', () => setTimeout(onResize, 80));
  window.addEventListener('load', () => { if (layout) positionCallouts(layout); });

  window.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('keydown', onKeyDown);
  stage.addEventListener('touchstart', onTouchStart, { passive: true });
  stage.addEventListener('touchmove', onTouchMove, { passive: false });
  stage.addEventListener('touchend', onTouchEnd, { passive: true });
  stage.addEventListener('touchcancel', onTouchEnd, { passive: true });
  stage.addEventListener('dragstart', (e) => e.preventDefault());

  storyVid.addEventListener('canplay', () => {
    if (storyActive) {
      const pr = storyVid.play();
      if (pr && typeof pr.catch === 'function') pr.catch(() => {});
    }
  });

  heroFrames.start();
  if (!NO_3D) {
    jarWorld.init().catch((err) => {
      jarError = String((err && err.message) || err);
      console.warn('[KALAPA] 3D stage failed:', jarError);
    });
  }

  requestAnimationFrame(frame);
}

/* --------------------------------------------------------------- debug API */

function debugSetT(value) {
  const v = clamp(Number(value) || 0, 0, MAX_STATE);
  tween = null;
  queued = 0;
  T = v;
  Tt = Number.isInteger(v) ? v : Math.round(v);
  if (v === 0) {
    heroP = 0;
    heroTarget = 0;
  } else {
    heroP = 1;
    heroTarget = 1;
  }
  lastStepAt = -1e9;
  lastWheelAt = -1e9;
  wheelPeak = 0;
  wheelSuppressed = false;
  touchActive = false;
  touchMode = 'none';
  flavourIndex = -1;
}

window.__kalapa = {
  get T() { return T; },
  get Tt() { return Tt; },
  get heroP() { return heroP; },
  get heroTarget() { return heroTarget; },
  get queued() { return queued; },
  get idle() { return isIdle(); },
  get heroMode() { return isHeroMode(); },
  get layout() { return layout; },
  get reducedMotion() { return reduced; },
  get no3d() { return NO_3D; },
  get flavourIndex() { return flavourIndex; },
  get jarWorld() { return { ready: jarWorld.ready, readyCount: jarWorld.readyCount, error: jarError, renders: jarWorld.renders }; },
  get heroStats() {
    return {
      ...heroFrames.stats,
      hasFrame: heroFrames.hasFrame,
      needFrame: heroFrames.needG,
      shownFrame: heroFrames.curG,
      fallbackMode: heroFrames.fallbackMode,
      totals: { ...heroFrames.totals },
      clipDone: { ...heroFrames.clipDone },
      active: heroFrames.active,
    };
  },
  get storyState() {
    return {
      entered: storyEntered,
      active: storyActive,
      paused: storyVid.paused,
      src: storyVid.getAttribute('src'),
      poster: storyVid.getAttribute('poster'),
      readyState: storyVid.readyState,
      opacity: storyVid.style.opacity,
      layerVisible: story.style.visibility,
    };
  },
  get layers() {
    const vis = (el) => getComputedStyle(el).visibility;
    return {
      bg: getComputedStyle(bg).backgroundColor,
      heroImg: vis(heroImg),
      heroCv: vis(heroCv),
      story: vis(story),
      dissA: vis(dissA),
      glow: vis(glow),
      orbitBack: vis(orbitBack),
      gl: vis(gl),
      orbit: vis(orbit),
      chunks: vis(chunksEl),
      dissB: vis(dissB),
      car: vis(car),
      storyUI: vis(storyUI),
      nav: vis(nav),
      hint: vis(hint),
    };
  },
  get calloutRects() {
    return orbitCallouts.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, opacity: el.style.opacity, text: el.textContent };
    });
  },
  setT: debugSetT,
  requestStep(dir) { return requestStep(dir); },
  arrowClickable: canStepArrow,
  startFallback(reason) { heroFrames.startFallback(reason || 'manual'); },
};

boot();
