#!/usr/bin/env node
/**
 * Downloads the KALAPA runtime assets into assets/ and vendors the Three.js
 * 0.170.0 modules into vendor/three. The built page loads these files locally,
 * so the site works fully offline when served with scripts/serve.mjs.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HF = 'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/';
const GLB = 'https://cdn.jsdelivr.net/gh/MahumSamar/kalapa-jars@v1/';
const THREE = 'https://cdn.jsdelivr.net/npm/three@0.170.0/';

const assets = [
  // Images
  { path: 'images/hero-poster.png', url: HF + 'hf_20261203_110247_1c233d48-f978-443f-b68a-6f1085fb7098.png' },
  { path: 'images/story-poster.png', url: HF + 'hf_20261203_110405_4bf4c657-74df-4f8c-86a6-9b1183e7d58a.png' },
  { path: 'images/chunks-sheet.png', url: HF + 'hf_20261203_110558_92470c32-4ba7-4f45-a855-64eddfb0a0b8.png' },
  { path: 'images/jars/classic.png', url: HF + 'hf_20261203_110237_514d350d-72c2-4c09-b697-63160b8fc6ba.png' },
  { path: 'images/jars/pandan.png', url: HF + 'hf_20261203_110336_e75370a1-6d99-42d2-8c84-5f16706e4fc6.png' },
  { path: 'images/jars/gula.png', url: HF + 'hf_20261203_110339_75748393-5e42-4030-bb7a-e4c741d7bae7.png' },
  { path: 'images/jars/coffee.png', url: HF + 'hf_20261203_110344_3717fca4-7883-4254-a765-f263ae5e1b46.png' },
  { path: 'images/jars/salted.png', url: HF + 'hf_20261203_110347_e6edf1a7-d811-41e0-9d85-e25bee17ad39.png' },
  { path: 'images/jars/ube.png', url: HF + 'hf_20261203_110350_c7bdb905-afa4-479f-bd4a-bdfa3784607a.png' },

  // Video
  { path: 'videos/clip-a-60.mp4', url: HF + 'hf_20261203_120117_9e31ff2f-d21c-4974-966e-41a3a6fb618a.mp4' },
  { path: 'videos/clip-b-60.mp4', url: HF + 'hf_20261203_120121_343934eb-b6e7-448d-a3a3-c5ed272a4ce8.mp4' },
  { path: 'videos/clip-a-25.mp4', url: HF + 'hf_20261203_110520_af03bfb7-b779-46ab-bf3a-d5153167e9cb.mp4' },
  { path: 'videos/clip-b-25.mp4', url: HF + 'hf_20261203_110524_30f8b3f6-b9ee-47e6-8146-a3eef7d87e11.mp4' },
  { path: 'videos/story-loop.mp4', url: HF + 'hf_20261203_110526_347468cc-5a8d-4f36-b0c7-4fb8c9aaed48.mp4' },

  // 3D models (loaded locally by the offline page)
  { path: 'models/jar-classic.glb', url: GLB + 'jar-classic.glb' },
  { path: 'models/jar-pandan.glb', url: GLB + 'jar-pandan.glb' },
  { path: 'models/jar-gula.glb', url: GLB + 'jar-gula.glb' },
  { path: 'models/jar-coffee.glb', url: GLB + 'jar-coffee.glb' },
  { path: 'models/jar-salted.glb', url: GLB + 'jar-salted.glb' },
  { path: 'models/jar-ube.glb', url: GLB + 'jar-ube.glb' },

  // Variable / display fonts (latin subsets, embedded into the single-file build)
  { path: 'fonts/cormorant-garamond-latin.woff2', url: 'https://fonts.gstatic.com/s/cormorantgaramond/v21/co3bmX5slCNuHLi8bLeY9MK7whWMhyjYqXtK.woff2' },
  { path: 'fonts/figtree-latin.woff2', url: 'https://fonts.gstatic.com/s/figtree/v9/_Xms-HUzqDCFdgfMm4S9DQ.woff2' },
  { path: 'fonts/parisienne-latin.woff2', url: 'https://fonts.gstatic.com/s/parisienne/v14/E21i_d3kivvAkxhLEVZpQyhwDw.woff2' },

  // Vendored Three.js 0.170.0 modules (load from ./vendor/three via the import map)
  { dir: 'vendor', path: 'three/build/three.module.js', url: THREE + 'build/three.module.js' },
  { dir: 'vendor', path: 'three/examples/jsm/loaders/GLTFLoader.js', url: THREE + 'examples/jsm/loaders/GLTFLoader.js' },
  { dir: 'vendor', path: 'three/examples/jsm/utils/BufferGeometryUtils.js', url: THREE + 'examples/jsm/utils/BufferGeometryUtils.js' },
  { dir: 'vendor', path: 'three/examples/jsm/libs/meshopt_decoder.module.js', url: THREE + 'examples/jsm/libs/meshopt_decoder.module.js' },
  { dir: 'vendor', path: 'three/examples/jsm/environments/RoomEnvironment.js', url: THREE + 'examples/jsm/environments/RoomEnvironment.js' },
  { dir: 'vendor', path: 'three/LICENSE', url: THREE + 'LICENSE' },
];

const force = process.argv.includes('--force');
const only = process.argv.find((arg) => arg.startsWith('--only='))?.split('=')[1];

async function download(asset) {
  const dest = join(root, asset.dir || 'assets', asset.path);
  const meta = await stat(dest).catch(() => null);
  const headers = {};
  const isVendor = asset.dir === 'vendor';
  if (meta && !force) {
    // Skip when a complete copy already exists (manifest records expected sizes).
    const manifest = await readFile(join(root, 'assets', 'manifest.json'), 'utf8').then(JSON.parse).catch(() => null);
    const known = manifest?.assets?.find((a) => a.path === asset.path);
    if (known && known.bytes === meta.size) return { ...known, skipped: true };
  }
  await mkdir(dirname(dest), { recursive: true });
  const res = await fetch(asset.url, { headers, redirect: 'follow' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${asset.url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(dest, buf);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const type = res.headers.get('content-type') ?? '';
  console.log(`  ${asset.path.padEnd(45)} ${(buf.length / 1048576).toFixed(2).padStart(7)} MB  ${type}`);
  return { path: asset.path, url: asset.url, bytes: buf.length, sha256, contentType: type, ...(isVendor ? { vendor: true } : {}) };
}

async function main() {
  const selected = only ? assets.filter((a) => a.path.includes(only)) : assets;
  console.log(`Fetching ${selected.length} assets…`);
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < selected.length) {
      const asset = selected[cursor++];
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          results.push(await download(asset));
          break;
        } catch (err) {
          if (attempt === 3) throw err;
          console.warn(`  retry ${attempt}: ${asset.path}: ${err.message}`);
          await new Promise((r) => setTimeout(r, 600 * attempt));
        }
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  results.sort((a, b) => a.path.localeCompare(b.path));
  const manifestPath = join(root, 'assets', 'manifest.json');
  const previous = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => ({ assets: [] }));
  const byPath = new Map(previous.assets.map((a) => [a.path, a]));
  for (const r of results) {
    if (r.vendor) continue; // vendored libraries live in vendor/, not in assets/manifest.json
    const { skipped, ...entry } = r;
    byPath.set(entry.path, entry);
  }
  const manifest = {
    generatedAt: new Date().toISOString(),
    note: 'Local runtime copies. The offline page loads these from ./assets via src/lib/assets.js (Three.js lives in ./vendor/three).',
    assets: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Manifest written: assets/manifest.json (${manifest.assets.length} entries)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
