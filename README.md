# KALAPA Coconut Kaya — offline scroll-driven landing page

`index.html` is the page: a ~217 KB file (code, CSS and three WOFF2 fonts
inlined) that plays a full-bleed, scroll-driven brand page on one fixed stage,
with no page scroll. All runtime media, the jar models and Three.js 0.170.0 are
served from the local `assets/` and `vendor/three/` folders, so the page needs
no internet connection once those folders sit next to it.

| `T` | Scene |
| --- | --- |
| `0 → 1` | Hero: sticky jar film scrubbed by wheel / keys / touch (60 fps WebCodecs frame cache, 25 fps `<video>` fallback), then a white spiral dissolve |
| `1 → 2` | 3D jar lid drop with orbit ring, five callouts and curl of coconut chunks, then a dark dissolve |
| `2 → 3 → 8` | Six-jar 3D flavour carousel — Classic, Pandan, Gula Melaka, Coffee, Salted, Ube — with flavour copy, glow, arrows and an "Add to basket" pill |
| `8 → 9` | Cream spiral dissolve into the looping story film, headline, copy, three stats and "Shop now" |

**Offline runtime.** Nothing is fetched from the internet. Images, videos and
jar GLBs resolve through `src/lib/assets.js` against `./assets/…`; Three.js
core and its four addon modules load through the import map from
`./vendor/three/…`. Fonts are embedded in `index.html` itself. Because the page
uses ES module workers, `fetch` with Range requests and WebCodecs, serve it
over HTTP (`npm run serve`) rather than opening `index.html` via `file://`.

## Quick start

```bash
npm install            # esbuild, playwright-core
npm run build          # src/ → index.html
npm run serve          # http://localhost:4173 (works offline; supports Range/HEAD)
npm run download       # (only if assets/ or vendor/ are missing) re-fetch them
npm test               # E2E suite against index.html (see Tests)
```

Requires Node 20+ and a local Chrome/Chromium for the tests (`CHROME_PATH` can
override the default `C:/Program Files/Google/Chrome/Application/chrome.exe`).

## Deploy on Vercel

The offline build is a pure static site, so Vercel can host it as-is — no
build step or server code is needed. `vercel.json` sets cache headers and
`.vercelignore` limits the upload to the ~65 MB runtime payload
(`index.html`, `assets/`, `vendor/`).

```bash
npm run build          # rebuild index.html first if src/ changed
npx vercel             # preview deployment
npx vercel --prod      # production deployment
```

Or push the folder to a Git repository and import it in Vercel with framework
preset **Other**, no build command, and output directory **`.`** (or simply
deploy the folder with `npx vercel`). Vercel's CDN serves the files over HTTPS
with byte-range support, so the WebCodecs hero worker and the story `<video>`
stream normally. The first visit of the full page transfers roughly 40–50 MB
(hero clips, six jar stills and GLBs), so watch the Hobby plan's monthly Fast
Data Transfer allowance if traffic grows.

## Project layout

```
index.html                 built page (do not edit by hand)
package.json
src/
  index.template.html      HTML shell, layer markup, exact copy, import map → ./vendor/three
  styles.css               all layout / layer / component CSS
  app.js                   orchestrator: state machine, input, tweens, per-frame UI, debug API
  lib/
    assets.js              asset(path) → URL resolved against ./assets
    math.js                clamp/lerp/seg/easing/mixHex helpers
    layout.js              computeLayout() — every position, size and radius from VW/VH
    dissolve.js            DissolveField — spiral pixel dissolve on a 2D canvas
    heroFrames.js          WebCodecs cache + 25 fps capture fallback, frame window/preview
    jars.js                Three.js stage: jar GLBs, labels, ring, lid drop, carousel, renders counter
  workers/
    cache-worker.js        fetches both 60 fps clips (Range/HEAD), demuxes MP4, decodes via WebCodecs, caches frames
    encode-worker.js       JPEG-encodes decoded frames off the main thread (3 workers)
scripts/
  build.mjs                esbuild bundle + inline workers, fonts, CSS into index.html
  serve.mjs                tiny static server with HEAD + Range support (PORT/HOST env)
  download-assets.mjs      re-fetches assets/ and vendor/three/ from the original sources
assets/
  images/                  posters, coconut chunk sheet, six jar stills
  videos/                  60 fps + 25 fps hero clips, story loop
  models/                  six jar GLBs
  fonts/                   the three WOFF2 fonts inlined by the build
  manifest.json            sizes / sha256 of the downloaded assets
vendor/three/              Three.js 0.170.0 core + GLTFLoader, BufferGeometryUtils, Meshopt, RoomEnvironment
tests/
  e2e.mjs                  Playwright E2E suite (static + runtime + screenshots)
  smoke.mjs                quick single-page smoke check
  shots/                   screenshots written by the E2E run (recreated on each run)
  last-run.log             output of the last E2E run
```

Only `node_modules/esbuild` is needed to rebuild `index.html`;
`node_modules/playwright-core` is only for the tests. The offline payload is
the `assets/` folder (~63 MB) plus `vendor/three/` (~1.5 MB); both are kept in
the tree, and `npm run download` restores them from the original URLs when
missing.

## How it works

**One stage, one clock.** `T` runs continuously from `0` to `9`; `Tt` is the
integer target. Steps tween from the current `T` (durations: `0→1` 1.2 s,
`1→2` 1.8 s, `2→3` 1.6 s, carousel `3…8` 0.75 s each, `8→9` 2.0 s; all 0.25 s
under `prefers-reduced-motion`). Every layer, dissolve, background colour, jar
pose and control state is a pure function of `T`, so any state can be entered
from any other direction. `dt` is capped at 0.1 s.

**Hero film.** On boot the cache worker loads both 60 fps clips (310 + 124
frames), decodes them with `VideoDecoder` and stores them in a frame cache;
three encoder workers produce JPEGs for the 2D hero canvas as frames enter the
decode window around the current progress. Until the exact frame is ready the
newest available encoded frame is previewed, and the poster
(`assets/images/hero-poster.png`) shows until the first frame arrives. If
WebCodecs or the worker fails, the page falls back to hidden 25 fps `<video>`
elements (`assets/videos/clip-{a,b}-25.mp4`) captured via
`requestVideoFrameCallback` (130 + 130 frames) at the same frame indices.

**3D stage.** Three.js 0.170.0 is loaded only through the import map from the
local `./vendor/three/…` copy. The six jars come from
`./assets/models/jar-<key>.glb`. Flavour labels are rasterised from the local
shelf-still crops (unwrapped to a jar label texture). The jars, lid drop, orbit
ring, carousel (eased spacing along a flat orbit) and glow all render only when
`T`, layout or readiness changes — an idle stage issues zero GL draws a second.
Off-screen / idle canvases are hidden rather than left composited.

**Images & fonts.** Still images (hero/story posters, chunk sheet, flavour
stills) load as local PNGs from `assets/images/` through `src/lib/assets.js`,
resolved relative to the document base so the folder can be hosted from any
path. Cormorant Garamond, Figtree and Parisienne are embedded as base64 WOFF2
with `font-display: swap`.

**Input.** In hero mode wheel delta is normalised (line × 40, page × viewport,
pixels as-is) and accumulated at 1/2400 per pixel to scrub the film; Arrow /
Page / Space and touch swipes do the same. Once `T = 0` drives the hero to the
end and handoff starts, wheel events are suppressed for the rest of that
gesture until a 180 ms quiet gap. After the hero, wheel deltas are normalised
to pixels (line × 16). A gesture after a ≥ 180 ms quiet gap, or a momentum
spike over the decayed running peak, fires one step; a continuous stream can
also advance once every 1.5 s. Extra requests inside the cooldown are queued
into a single latest-wins slot (1.1 s cooldown for carousel steps that leave
3…7 forward or 4…8 backward; 350 ms otherwise). Touch swipes step once per
gesture past 70 px. Arrows step only while idle; the pill counts clicks only
between `T = 3…8`; `Shop now` activates beyond `T = 8.4`.

## Debug / QA API

`window.__kalapa` exposes read-only state for tests: `T`, `Tt`, `heroP`,
`heroTarget`, `queued`, `idle`, `heroMode`, `layout`, `reducedMotion`,
`flavourIndex`, `layers` (visibility of every layer), `heroStats`,
`storyState`, `jarWorld { ready, readyCount, error, renders }`; and controls
`setT(value)` (jump, no tween), `requestStep(dir)`, `startFallback(reason)`.

### `?no3d` lite mode

Appending `?no3d` to the URL skips initialising the Three.js stage (no import
map fetches, `#gl` stays hidden) while the hero pipeline, dissolves, DOM/CSS
layers and all input still run. It exists for deterministic input/timing tests
on machines where software WebGL (SwiftShader) stalls the main thread; the
normal page is unaffected. The E2E suite asserts both the full page (boot,
layers, fonts, 3D jars, idle GL renders, screenshots) and the lite page (input
timing, cooldowns, story tween, reduced motion, fallback, mobile geometry).

## Tests

`npm test` runs `tests/e2e.mjs`:

- **Static audit of `index.html`** — page shell, no external scripts/styles,
  three embedded WOFF2 fonts with `swap`, import map → `./vendor/three/…`,
  local `assets/` paths for every image / clip / GLB, no `http(s)://` literals
  left in the built page, and every required local file present.
- **Desktop full page (1440×900)** — layout math, fonts, six GLB jars, layer
  states, idle GL-render / hero-draw counters (must not advance when idle),
  orbit & story child cleanup after leaving a range, request & error audit
  (local-only, zero external attempts), 18 state screenshots.
- **Desktop lite (`?no3d`)** — wheel scrubbing, handoff suppression, queueing,
  latest-intent reversal, spike detection, carousel cooldown/tween timing,
  arrows, pill counter, all six flavours' copy/ink/glow, story lazy load / play
  / pause / no re-request on re-entry, story UI stagger.
- **Mobile 390×844** — `.is-mobile` layout, mobile callouts in viewport and
  non-overlapping, touch scrub, tap arrows, story layout; full-3D mobile
  screenshots.
- **Tablet 768×1024** — callout fit & overlap, screenshots.
- **Reduced motion** — dissolve snaps, 0.25 s steps, cooldown still applies.
- **Hero fallback** — forced worker failure, 25 fps clips only, 130/130 frames
  per clip, canvas painting, progress mapping (`SKIP_FALLBACK=1` skips it).

The suite starts its own static server on port `4179` (`TEST_PORT` overrides)
and writes screenshots to `tests/shots/`. Every browser context blocks and
records non-local requests, so a pass proves the page made zero external
network requests (it runs with the internet cut off from the page). Headless runs use SwiftShader; timing
assertions allow for slow frames and cap-related drift, while tween durations
themselves are asserted from the authored durations.
