import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';

const EXE = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.KALAPA_URL || 'http://localhost:4173/';
const outDir = 'tests/shots';
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: EXE,
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const logs = [];
const external = [];
// Offline smoke: block anything that is not the local preview server.
await page.route('**/*', (route) => {
  const u = route.request().url();
  if (u.startsWith(URL) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
  external.push(u);
  return route.abort();
});
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__kalapa && window.__kalapa.heroStats.hasFrame, null, { timeout: 60000 }).catch((e) => logs.push('[wait hero] ' + e.message));
await page.waitForFunction(() => window.__kalapa && window.__kalapa.jarWorld.ready, null, { timeout: 90000 }).catch((e) => logs.push('[wait jar] ' + e.message));
const info = await page.evaluate(() => ({
  T: __kalapa.T, Tt: __kalapa.Tt, heroStats: __kalapa.heroStats, jar: __kalapa.jarWorld,
  layout: __kalapa.layout, layers: __kalapa.layers, ua: navigator.userAgent,
}));
console.log(JSON.stringify(info, null, 2));
await page.screenshot({ path: `${outDir}/hero-t0.png` });
for (const t of [0.25, 0.6, 1.2, 1.9, 2.2, 2.7, 3, 3.5, 4, 8.2, 8.8, 9]) {
  await page.evaluate((v) => __kalapa.setT(v), t);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/t-${String(t).replace('.', '_')}.png` });
}
console.log('LOGS:\n' + logs.join('\n'));
if (external.length) {
  console.error('EXTERNAL REQUESTS (offline violation):\n' + [...new Set(external)].join('\n'));
  process.exitCode = 1;
} else {
  console.log('Offline OK: zero external network requests.');
}
await browser.close();
