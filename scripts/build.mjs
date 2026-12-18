#!/usr/bin/env node
/**
 * Builds the offline-ready page at ./index.html:
 *   - bundles src/app.js (and inlines both worker sources as strings)
 *   - inlines the three WOFF2 fonts as base64 @font-face rules
 *   - inlines src/styles.css and the HTML shell
 * Runtime media, jar GLBs and Three.js load from ./assets and ./vendor.
 */
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = (...p) => join(root, 'src', ...p);

const FONTS = [
  { family: 'Cormorant Garamond', weight: '300 700', file: 'cormorant-garamond-latin.woff2' },
  { family: 'Figtree', weight: '300 900', file: 'figtree-latin.woff2' },
  { family: 'Parisienne', weight: '400', file: 'parisienne-latin.woff2' },
];

function escapeScript(text) {
  return text.replace(/<\/script/gi, '<\\/script');
}

async function buildFontCss() {
  const rules = [];
  for (const font of FONTS) {
    const bytes = await readFile(join(root, 'assets', 'fonts', font.file));
    rules.push(
      `@font-face{font-family:'${font.family}';font-style:normal;font-weight:${font.weight};font-display:swap;src:url(data:font/woff2;base64,${bytes.toString('base64')}) format('woff2');}`,
    );
  }
  return rules.join('\n');
}

async function main() {
  const [template, css, cacheWorker, encodeWorker] = await Promise.all([
    readFile(src('index.template.html'), 'utf8'),
    readFile(src('styles.css'), 'utf8'),
    readFile(src('workers', 'cache-worker.js'), 'utf8'),
    readFile(src('workers', 'encode-worker.js'), 'utf8'),
  ]);

  const bundle = await build({
    entryPoints: [src('app.js')],
    bundle: true,
    format: 'iife',
    target: ['es2020'],
    platform: 'browser',
    write: false,
    legalComments: 'none',
    logLevel: 'warning',
    define: {
      __CACHE_WORKER_SRC__: JSON.stringify(cacheWorker),
      __ENCODE_WORKER_SRC__: JSON.stringify(encodeWorker),
    },
  });
  const js = bundle.outputFiles[0].text;
  const fonts = await buildFontCss();

  let html = template;
  html = html.replace('/*__FONTS__*/', () => fonts);
  html = html.replace('/*__CSS__*/', () => css);
  html = html.replace('/*__APP__*/', () => escapeScript(js));

  const outPath = join(root, 'index.html');
  await writeFile(outPath, html, 'utf8');

  const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
  console.log(`Built index.html (${kb} KB) — fonts inlined, workers inlined, runtime loads local assets/vendor.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
