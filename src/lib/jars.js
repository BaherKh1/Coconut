// three.js jar stage: GLB preparation, crisp unwrapped label bands, lighting
// and all T-driven jar motion (hero, lid drop, orbit, carousel, exit).
import {
  clamp, lerp, seg, easeOutCubic, easeOutQuart, easeInOutCubic, easeOutBack,
  sampleCurve, lerpPose, DEG2RAD,
} from './math.js';
import { asset } from './assets.js';

export const FLAVOURS = [
  { key: 'classic', name: 'Classic', glow: '#E0A85C', ink: '#EBBE7C', desc: 'Fresh coconut milk and eggs, stirred until silky.' },
  { key: 'pandan', name: 'Pandan', glow: '#86BC52', ink: '#AED482', desc: 'Fresh pandan leaves, stirred in for a soft green perfume.' },
  { key: 'gula', name: 'Gula Melaka', glow: '#B0612C', ink: '#D9965E', desc: 'Dark palm sugar, cooked low until deep and glossy.' },
  { key: 'coffee', name: 'Coffee', glow: '#8A5534', ink: '#CFA07A', desc: 'Slow-roasted kopi beans folded into silky kaya.' },
  { key: 'salted', name: 'Salted', glow: '#EDE3CC', ink: '#F4EDDF', desc: 'A pinch of sea salt over fresh coconut cream.' },
  { key: 'ube', name: 'Ube', glow: '#8C4FD4', ink: '#BE92F2', desc: 'Purple yam, cooked low until smooth and velvety.' },
];

export const GLB_BASE = asset('models/jar-');
const STILL_URLS = {
  classic: asset('images/jars/classic.png'),
  pandan: asset('images/jars/pandan.png'),
  gula: asset('images/jars/gula.png'),
  coffee: asset('images/jars/coffee.png'),
  salted: asset('images/jars/salted.png'),
  ube: asset('images/jars/ube.png'),
};

export const LABEL_TOP_FRAC = 0.330;
export const LABEL_BOTTOM_FRAC = 0.804;
const LID_SPLIT = 0.365;
const LABEL_FADE_OUTER_DEG = 74;
const LABEL_FADE_INNER_DEG = 64;
const TWO_PI = Math.PI * 2;

const dynamicImport = (specifier) => import(specifier);
const DESKTOP_SLOTS = [0, 0.17, 0.29, 0.39, 0.475, 0.55];
const MOBILE_SLOTS = [0, 0.62, 1.05, 1.4, 1.7, 2.0];
const ROW_SCALES = [1, 0.68, 0.64, 0.6, 0.57, 0.54];

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image failed: ${src}`));
    img.src = src;
  });
}

function median(arr) {
  if (!arr.length) return 0;
  const a = Float32Array.from(arr);
  a.sort();
  return a[a.length >> 1];
}

function luma(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/* ------------------------------------------------------- crisp label band */

/**
 * Build the unwrapped, shade-flattened label texture from a 2048px jar still.
 * Steps 1-5 of section 7.
 */
function buildLabelCanvas(img, THREE, jarWorldRadius) {
  const W = img.naturalWidth || 2048;
  const H = img.naturalHeight || 2048;
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = W;
  srcCanvas.height = H;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(img, 0, 0, W, H);
  const src = sctx.getImageData(0, 0, W, H).data;

  // 1. Silhouette against the per-row edge background (threshold 70).
  const bgLx = 40;
  const bgRx = W - 41;
  const rowBg = new Float32Array(H * 3);
  for (let y = 0; y < H; y++) {
    const i = (y * W + bgLx) * 4;
    const j = (y * W + bgRx) * 4;
    rowBg[y * 3] = (src[i] + src[j]) * 0.5;
    rowBg[y * 3 + 1] = (src[i + 1] + src[j + 1]) * 0.5;
    rowBg[y * 3 + 2] = (src[i + 2] + src[j + 2]) * 0.5;
  }
  const rowCount = new Uint32Array(H);
  const colCount = new Uint32Array(W);
  for (let y = 0; y < H; y++) {
    const br = rowBg[y * 3], bg = rowBg[y * 3 + 1], bb = rowBg[y * 3 + 2];
    let count = 0;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const dr = src[i] - br, dg = src[i + 1] - bg, db = src[i + 2] - bb;
      if (Math.sqrt(dr * dr + dg * dg + db * db) > 70) {
        count++;
        colCount[x]++;
      }
    }
    rowCount[y] = count;
  }
  let jarTop = 0, jarBottom = H - 1, jarLeft = 0, jarRight = W - 1;
  for (let y = 0; y < H; y++) if (rowCount[y] >= 8) { jarTop = y; break; }
  for (let y = H - 1; y >= 0; y--) if (rowCount[y] >= 8) { jarBottom = y; break; }
  for (let x = 0; x < W; x++) if (colCount[x] >= 8) { jarLeft = x; break; }
  for (let x = W - 1; x >= 0; x--) if (colCount[x] >= 8) { jarRight = x; break; }

  // 2. Label vertical span (.330 -> .804 of the jar height).
  const jarH = jarBottom - jarTop;
  const y0 = Math.round(jarTop + LABEL_TOP_FRAC * jarH);
  const y1 = Math.round(jarTop + LABEL_BOTTOM_FRAC * jarH);
  const labelH = y1 - y0;

  // 3. Left/right label edges at the middle row (threshold 60).
  const yMid = Math.round((y0 + y1) / 2);
  const br = rowBg[yMid * 3], bg = rowBg[yMid * 3 + 1], bb = rowBg[yMid * 3 + 2];
  let edgeL = -1, edgeR = -1;
  for (let x = Math.max(0, jarLeft - 20); x <= Math.min(W - 1, jarRight + 20); x++) {
    const i = (yMid * W + x) * 4;
    const dr = src[i] - br, dg = src[i + 1] - bg, db = src[i + 2] - bb;
    if (Math.sqrt(dr * dr + dg * dg + db * db) > 60) { edgeL = x; break; }
  }
  for (let x = Math.min(W - 1, jarRight + 20); x >= Math.max(0, jarLeft - 20); x--) {
    const i = (yMid * W + x) * 4;
    const dr = src[i] - br, dg = src[i + 1] - bg, db = src[i + 2] - bb;
    if (Math.sqrt(dr * dr + dg * dg + db * db) > 60) { edgeR = x; break; }
  }
  const cx = (edgeL + edgeR) / 2;
  const radiusPx = Math.max(40, (edgeR - edgeL) / 2);

  // Median kraft colour: plain-paper rows near the top of the label (.04-.1).
  const paperY0 = Math.round(y0 + 0.04 * labelH);
  const paperY1 = Math.round(y0 + 0.1 * labelH);
  const paperX0 = Math.round(edgeL + 0.1 * (edgeR - edgeL));
  const paperX1 = Math.round(edgeR - 0.1 * (edgeR - edgeL));
  const rs = [], gs = [], bs = [];
  for (let y = paperY0; y <= paperY1; y += 2) {
    for (let x = paperX0; x <= paperX1; x += 2) {
      const i = (y * W + x) * 4;
      rs.push(src[i]); gs.push(src[i + 1]); bs.push(src[i + 2]);
    }
  }
  const kraft = [median(rs), median(gs), median(bs)];

  // 4. Unwrap to 2048 wide; height matches the cylinder circumference/height.
  const geoPaddedH = (LABEL_BOTTOM_FRAC - LABEL_TOP_FRAC) + 0.02; // .474 + .02 padding
  const OUT_W = 2048;
  const OUT_H = Math.max(64, Math.round(2048 / ((TWO_PI * jarWorldRadius * 1.012) / 0.5)));
  const out = new Uint8ClampedArray(OUT_W * OUT_H * 4);
  for (let i = 0; i < OUT_W * OUT_H; i++) {
    out[i * 4] = kraft[0];
    out[i * 4 + 1] = kraft[1];
    out[i * 4 + 2] = kraft[2];
    out[i * 4 + 3] = 255;
  }

  // World fractions from top -> world y (unit jar spans -.5..+.5).
  const labelTopW = 0.5 - LABEL_TOP_FRAC;        // +.170
  const labelBottomW = 0.5 - LABEL_BOTTOM_FRAC;  // -.304
  const labelSpanW = labelTopW - labelBottomW;
  const texTopW = labelTopW + 0.01;
  const texBottomW = labelBottomW - 0.01;
  const texSpanW = texTopW - texBottomW;         // .494 (approximately geoPaddedH)
  // Map output rows inside the label world span.
  const innerRow0 = Math.ceil(((texTopW - labelTopW) / texSpanW) * OUT_H);
  const innerRow1 = Math.floor(((texTopW - labelBottomW) / texSpanW) * OUT_H);
  const outerDeg = LABEL_FADE_OUTER_DEG * DEG2RAD;
  const innerDeg = LABEL_FADE_INNER_DEG * DEG2RAD;
  const validCol = new Uint8Array(OUT_W);

  for (let u = 0; u < OUT_W; u++) {
    const theta = ((u + 0.5) / OUT_W - 0.5) * TWO_PI;
    const aTheta = Math.abs(theta);
    if (aTheta > outerDeg) continue;
    validCol[u] = 1;
    const alpha = clamp((outerDeg - aTheta) / (outerDeg - innerDeg));
    if (alpha <= 0) continue;
    const sx = Math.round(cx + Math.sin(theta) * radiusPx);
    if (sx < 0 || sx >= W) continue;
    for (let v = innerRow0; v <= innerRow1; v++) {
      const fy = (v + 0.5) / OUT_H;
      const worldY = texTopW - fy * texSpanW;
      const tLabel = (labelTopW - worldY) / labelSpanW;
      if (tLabel < 0 || tLabel > 1) continue;
      const sy = clamp(Math.round(y0 + tLabel * labelH), 0, H - 1);
      const si = (sy * W + sx) * 4;
      const oi = (v * OUT_W + u) * 4;
      out[oi] = kraft[0] * (1 - alpha) + src[si] * alpha;
      out[oi + 1] = kraft[1] * (1 - alpha) + src[si + 1] * alpha;
      out[oi + 2] = kraft[2] * (1 - alpha) + src[si + 2] * alpha;
      out[oi + 3] = 255;
    }
  }

  // 5. Flatten studio shading with a per-column brightness profile.
  // Plain-paper rows in the output corresponding to .04-.1 of the label height.
  const profRow0 = Math.max(0, Math.floor(((texTopW - (labelTopW - 0.04 * labelSpanW)) / texSpanW) * OUT_H));
  const profRow1 = Math.min(OUT_H - 1, Math.ceil(((texTopW - (labelTopW - 0.1 * labelSpanW)) / texSpanW) * OUT_H));
  let profile = new Float32Array(OUT_W);
  const kraftLuma = Math.max(1, luma(kraft[0], kraft[1], kraft[2]));
  for (let u = 0; u < OUT_W; u++) {
    if (!validCol[u]) { profile[u] = kraftLuma; continue; }
    let sum = 0, n = 0;
    for (let v = profRow0; v <= profRow1; v++) {
      const i = (v * OUT_W + u) * 4;
      sum += luma(out[i], out[i + 1], out[i + 2]);
      n++;
    }
    profile[u] = n ? sum / n : kraftLuma;
  }
  const R = 20;
  for (let pass = 0; pass < 3; pass++) {
    const next = new Float32Array(OUT_W);
    for (let u = 0; u < OUT_W; u++) {
      let sum = 0;
      for (let k = -R; k <= R; k++) sum += profile[(u + k + OUT_W) % OUT_W];
      next[u] = sum / (2 * R + 1);
    }
    profile = next;
  }
  let pMax = 0;
  for (let u = 0; u < OUT_W; u++) if (profile[u] > pMax) pMax = profile[u];
  for (let u = 0; u < OUT_W; u++) {
    const factor = clamp(pMax / Math.max(1, profile[u]), 1, 1.7);
    for (let v = 0; v < OUT_H; v++) {
      const i = (v * OUT_W + u) * 4;
      out[i] = Math.min(255, out[i] * factor);
      out[i + 1] = Math.min(255, out[i + 1] * factor);
      out[i + 2] = Math.min(255, out[i + 2] * factor);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = OUT_W;
  canvas.height = OUT_H;
  canvas.getContext('2d').putImageData(new ImageData(out, OUT_W, OUT_H), 0, 0);
  return { canvas, OUT_W, OUT_H, geoPaddedH, geoCentreY: (texTopW + texBottomW) * 0.5 };
}

/* -------------------------------------------------------- GLB preparation */

function prepareGeometry(mesh, THREE) {
  const geom = mesh.geometry;
  const posAttr = geom.attributes.position;
  const norAttr = geom.attributes.normal;
  const uvAttr = geom.attributes.uv;
  if (!posAttr || !norAttr || !uvAttr) throw new Error('jar GLB lacks position/normal/uv');
  const count = posAttr.count;
  const pos = new Float32Array(count * 3);
  const nor = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  mesh.updateWorldMatrix(true, false);
  const world = mesh.matrixWorld;
  const normalMat = new THREE.Matrix3().getNormalMatrix(world);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(world);
    pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
    n.fromBufferAttribute(norAttr, i).applyMatrix3(normalMat).normalize();
    nor[i * 3] = n.x; nor[i * 3 + 1] = n.y; nor[i * 3 + 2] = n.z;
    uv[i * 2] = uvAttr.getX(i);
    uv[i * 2 + 1] = uvAttr.getY(i);
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const s = 1 / (maxY - minY);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (pos[i * 3] - cx) * s;
    pos[i * 3 + 1] = (pos[i * 3 + 1] - cy) * s;
    pos[i * 3 + 2] = (pos[i * 3 + 2] - cz) * s;
  }
  const aspect = (maxX - minX) * s;

  let index;
  if (geom.index) {
    const srcIdx = geom.index.array;
    index = new Uint32Array(srcIdx.length);
    for (let i = 0; i < srcIdx.length; i++) index[i] = srcIdx[i];
  } else {
    index = new Uint32Array(count);
    for (let i = 0; i < count; i++) index[i] = i;
  }

  // Split by triangle centroid height: > .365 is the lid.
  const bodyIdx = [];
  const lidIdx = [];
  for (let i = 0; i + 2 < index.length; i += 3) {
    const a = index[i], b = index[i + 1], c = index[i + 2];
    const cyT = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3;
    if (cyT > LID_SPLIT) lidIdx.push(a, b, c);
    else bodyIdx.push(a, b, c);
  }

  const remap = (tri) => {
    const map = new Map();
    const outPos = [], outNor = [], outUv = [], outIdx = new Uint32Array(tri.length);
    for (let i = 0; i < tri.length; i++) {
      const old = tri[i];
      let ni = map.get(old);
      if (ni === undefined) {
        ni = map.size;
        map.set(old, ni);
        outPos.push(pos[old * 3], pos[old * 3 + 1], pos[old * 3 + 2]);
        outNor.push(nor[old * 3], nor[old * 3 + 1], nor[old * 3 + 2]);
        outUv.push(uv[old * 2], uv[old * 2 + 1]);
      }
      outIdx[i] = ni;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(outPos), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(outNor), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(outUv), 2));
    g.setIndex(new THREE.BufferAttribute(outIdx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return { geometry: g, positions: new Float32Array(outPos) };
  };

  const body = remap(bodyIdx);
  const lid = remap(lidIdx);

  // Widest radius in the label's neighbourhood (world units, unit jar height).
  let worldRadius = 0;
  for (let i = 0; i < body.positions.length; i += 3) {
    const y = body.positions[i + 1];
    if (y >= -0.17 && y <= 0.07) {
      const r = Math.hypot(body.positions[i], body.positions[i + 2]);
      if (r > worldRadius) worldRadius = r;
    }
  }

  return { body: body.geometry, lid: lid.geometry, aspect, worldRadius };
}

async function buildJar(gltf, flavor, THREE, renderer, stillUrl) {
  let sourceMesh = null;
  gltf.scene.updateMatrixWorld(true);
  gltf.scene.traverse((o) => { if (!sourceMesh && o.isMesh) sourceMesh = o; });
  if (!sourceMesh) throw new Error(`no mesh in ${flavor.key}`);
  const prep = prepareGeometry(sourceMesh, THREE);

  // Label unwrap from the scanned still.
  const still = await loadImage(stillUrl);
  const label = buildLabelCanvas(still, THREE, prep.worldRadius);
  const labelTex = new THREE.CanvasTexture(label.canvas);
  labelTex.colorSpace = THREE.SRGBColorSpace;
  labelTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  labelTex.wrapS = THREE.RepeatWrapping;
  labelTex.wrapT = THREE.ClampToEdgeWrapping;
  labelTex.needsUpdate = true;

  const srcMat = sourceMesh.material;
  const bodyMat = srcMat.clone();
  const lidMat = srcMat.clone();
  bodyMat.side = THREE.FrontSide;
  lidMat.side = THREE.FrontSide;
  bodyMat.color.setRGB(1, 1, 1);
  lidMat.color.setRGB(1, 1, 1);
  const labelMat = new THREE.MeshStandardMaterial({
    map: labelTex,
    roughness: 0.86,
    metalness: 0,
    envMapIntensity: 1,
  });
  labelMat.color.setRGB(1, 1, 1);

  const root = new THREE.Group();
  const spin = new THREE.Group();
  const bodyMesh = new THREE.Mesh(prep.body, bodyMat);
  const lidGroup = new THREE.Group();
  const lidMesh = new THREE.Mesh(prep.lid, lidMat);
  lidGroup.add(lidMesh);
  const radius = 1.012 * prep.worldRadius;
  const labelGeo = new THREE.CylinderGeometry(
    radius, radius, label.geoPaddedH, 160, 1, true, -Math.PI,
  );
  const labelMesh = new THREE.Mesh(labelGeo, labelMat);
  labelMesh.position.y = label.geoCentreY;
  spin.add(bodyMesh, lidGroup, labelMesh);
  root.add(spin);
  root.matrixAutoUpdate = true;

  const jar = {
    key: flavor.key,
    root, spin, bodyMesh, lidMesh, lidGroup, labelMesh, labelTex,
    mats: [bodyMat, lidMat, labelMat],
    aspect: prep.aspect,
    worldRadius: prep.worldRadius,
    brightness: 1,
  };
  return jar;
}

/* --------------------------------------------------------- T-driven poses */

export function computeJarPoses(T, layout) {
  const { hero, orbit, car, VW, mobile } = layout;
  const poses = Array.from({ length: 6 }, () => ({
    x: 0, y: 0, h: 0, rz: 0, spin: 0, brightness: 1, visible: false,
  }));
  const slot = (ad) => sampleCurve(mobile ? MOBILE_SLOTS : DESKTOP_SLOTS, clamp(ad, 0, 5)) * VW * (mobile ? 0.55 : 1);
  const sideRz = (sgn, ad) => -sgn * (12 * Math.min(ad, 1) + 2 * Math.max(ad - 1, 0));
  const sideBrightness = (ad) => Math.max(0.18, lerp(1, 0.3, clamp(ad)) - 0.04 * Math.max(ad - 1, 0));

  if (T <= 2) {
    // Hero pose through the lid drop, then orbit lerp (1 -> 1.4).
    const e = easeInOutCubic(seg(T, 1, 1.4));
    const p = T <= 1 ? hero : lerpPose(hero, orbit, e);
    poses[0] = { x: p.x, y: p.y, h: p.h, rz: p.rz, spin: 0, brightness: 1, visible: true };
  } else if (T < 3) {
    // Centre jar drifts from orbit to the carousel centre (2.2 -> 2.8).
    const p = lerpPose(orbit, car, easeInOutCubic(seg(T, 2.2, 2.8)));
    poses[0] = { x: p.x, y: p.y, h: p.h, rz: p.rz, spin: 0, brightness: 1, visible: true };
    // Jars 1-5 slide in from the right, spinning one extra turn (2.3 -> 3).
    const s = seg(T, 2.3, 3);
    for (let i = 1; i < 6; i++) {
      const e = easeOutQuart(clamp(s * 1.3 - 0.06 * i));
      const d = i;
      const ad = Math.abs(d);
      const sc = sampleCurve(ROW_SCALES, Math.min(5, ad));
      poses[i] = {
        x: car.x + slot(ad) + (1 - e) * 0.75 * VW,
        y: car.y - (1 - sc) * car.h * 0.06,
        h: car.h * sc,
        rz: sideRz(1, ad),
        spin: (1 - e) * TWO_PI - clamp(d * 0.22, -0.5, 0.5),
        brightness: sideBrightness(ad),
        visible: true,
      };
    }
  } else {
    // Carousel row.
    let pos;
    let frac;
    if (T >= 8) {
      pos = 5;
      frac = 1;
    } else {
      const k = Math.min(Math.floor(T - 3), 4);
      frac = T - 3 - k;
      pos = k + easeOutQuart(clamp(frac));
    }
    const glideSpin = T < 8 ? -TWO_PI * (1 - easeOutQuart(clamp(frac))) : 0;
    for (let i = 0; i < 6; i++) {
      const d = i - pos;
      const ad = Math.abs(d);
      const sgn = Math.sign(d) || 0;
      const sc = sampleCurve(ROW_SCALES, Math.min(5, ad));
      let rz = sideRz(sgn, ad);
      if (ad < 0.5) rz += Math.sin(TWO_PI * frac) * (1 - frac) * 5;
      poses[i] = {
        x: car.x + sgn * slot(ad),
        y: car.y - (1 - sc) * car.h * 0.06,
        h: car.h * sc,
        rz,
        spin: glideSpin - clamp(d * 0.22, -0.5, 0.5),
        brightness: sideBrightness(ad),
        visible: true,
      };
    }
  }
  return poses;
}

/* ------------------------------------------------------------- JarWorld */

export class JarWorld {
  constructor({ canvas, onAspect, onProgress, onError, onReady }) {
    this.canvas = canvas;
    this.onAspect = onAspect || (() => {});
    this.onProgress = onProgress || (() => {});
    this.onError = onError || (() => {});
    this.onReady = onReady || (() => {});
    this.THREE = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.jars = [];
    this.ready = false;
    this.readyCount = 0;
    this.renders = 0;
    this.dirty = true;
    this.lastT = null;
    this.glVisible = false;
    this.lastLayoutKey = '';
    this.layout = null;
    this.WPP = 0;
  }

  async init() {
    const THREE = await dynamicImport('three');
    const { GLTFLoader } = await dynamicImport('three/addons/loaders/GLTFLoader.js');
    const { MeshoptDecoder } = await dynamicImport('three/addons/libs/meshopt_decoder.module.js');
    const { RoomEnvironment } = await dynamicImport('three/addons/environments/RoomEnvironment.js');
    if (MeshoptDecoder.ready && typeof MeshoptDecoder.ready.then === 'function') await MeshoptDecoder.ready;
    this.THREE = THREE;

    const canvas = this.canvas;
    const renderer = new THREE.WebGLRenderer({
      canvas, alpha: true, antialias: true, powerPreference: 'high-performance',
    });
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    this.renderer = renderer;

    const scene = new THREE.Scene();
    this.scene = scene;
    const camera = new THREE.PerspectiveCamera(18, 1, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    this.camera = camera;

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;
    pmrem.dispose();

    const light = new THREE.DirectionalLight(0xffffff, 0.9);
    light.position.set(-3, 5, 6);
    scene.add(light);

    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);

    for (let i = 0; i < FLAVOURS.length; i++) {
      const flavor = FLAVOURS[i];
      let gltf;
      try {
        gltf = await loader.loadAsync(GLB_BASE + flavor.key + '.glb');
        const jar = await buildJar(gltf, flavor, THREE, renderer, STILL_URLS[flavor.key]);
        scene.add(jar.root);
        jar.root.visible = false;
        this.jars.push(jar);
        if (i === 0) this.onAspect(jar.aspect);
      } catch (err) {
        this.onError(err, flavor.key);
        // Keep the list index-aligned with FLAVOURS.
        this.jars.push(null);
      }
      this.readyCount++;
      this.onProgress(this.readyCount, FLAVOURS.length);
      await nextFrame();
    }

    // Pre-upload every texture, one per frame, then compileAsync with all jars visible.
    const textures = new Set();
    const mapKeys = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'specularColorMap', 'specularIntensityMap', 'bumpMap', 'alphaMap'];
    for (const jar of this.jars) {
      if (!jar) continue;
      for (const mat of jar.mats) {
        for (const key of mapKeys) if (mat[key] && mat[key].isTexture) textures.add(mat[key]);
      }
    }
    for (const tex of textures) {
      renderer.initTexture(tex);
      await nextFrame();
    }
    for (const jar of this.jars) if (jar) jar.root.visible = true;
    if (typeof renderer.compileAsync === 'function') {
      await renderer.compileAsync(scene, camera);
    } else {
      renderer.compile(scene, camera);
    }
    for (const jar of this.jars) if (jar) jar.root.visible = false;

    this.ready = true;
    this.dirty = true;
    this.onReady();
  }

  setLayout(layout) {
    this.layout = layout;
    const key = `${layout.VW}x${layout.VH}`;
    if (this.renderer) {
      if (key !== this.lastLayoutKey) {
        this.lastLayoutKey = key;
        const pr = Math.min(window.devicePixelRatio || 1, 2);
        this.renderer.setPixelRatio(pr);
        this.renderer.setSize(layout.VW, layout.VH, false);
        this.camera.aspect = layout.VW / layout.VH;
        this.camera.updateProjectionMatrix();
        this.dirty = true;
      }
      this.WPP = (2 * 10 * Math.tan(9 * DEG2RAD)) / layout.VH;
    }
  }

  hideCanvas() {
    if (this.glVisible) {
      this.canvas.style.visibility = 'hidden';
      this.glVisible = false;
    }
  }

  showCanvas(opacity) {
    if (this.canvas.style.visibility !== 'visible') this.canvas.style.visibility = 'visible';
    this.canvas.style.opacity = String(opacity);
    this.glVisible = true;
  }

  setBrightness(jar, value) {
    if (Math.abs(jar.brightness - value) < 0.001) return;
    jar.brightness = value;
    for (const mat of jar.mats) mat.color.setScalar(value);
  }

  applyPose(jar, pose, layout, lidVisible, lidLift) {
    const { VW, VH } = layout;
    const wpp = this.WPP;
    jar.root.visible = true;
    jar.root.position.set((pose.x - VW / 2) * wpp, (VH / 2 - pose.y) * wpp, 0);
    jar.root.scale.setScalar(pose.h * wpp);
    jar.root.rotation.z = pose.rz * DEG2RAD;
    jar.spin.rotation.y = pose.spin;
    this.setBrightness(jar, pose.brightness);
    if (jar.key === 'classic') {
      jar.lidGroup.visible = lidVisible;
      jar.lidGroup.position.y = lidLift;
    }
  }

  /** Called every animation frame by the app. Renders only when T changes. */
  update(T) {
    if (!this.ready || !this.layout) {
      this.hideCanvas();
      return;
    }
    if (!(T > 0 && T <= 8.45)) {
      this.hideCanvas();
      this.lastT = null;
      return;
    }
    if (T === this.lastT && !this.dirty) {
      // Pose unchanged; keep the canvas as-is.
      return;
    }
    this.dirty = false;
    this.lastT = T;
    const layout = this.layout;
    const { hero } = layout;
    const poses = computeJarPoses(T, layout);

    // Lid drop (0 < T <= 1): hidden until .45, then falls from above and seats.
    let lidVisible = true;
    let lidLift = 0;
    if (T <= 1) {
      lidVisible = T >= 0.45;
      const lp = seg(T, 0.45, 0.85);
      lidLift = (1 - easeOutBack(lp, 1.15)) * ((hero.y + hero.h) / hero.h + 0.2);
    }

    for (let i = 0; i < this.jars.length; i++) {
      const jar = this.jars[i];
      if (!jar) continue;
      const pose = poses[i];
      if (!pose || !pose.visible) {
        jar.root.visible = false;
        continue;
      }
      this.applyPose(jar, pose, layout, i === 0 ? lidVisible : true, i === 0 ? lidLift : 0);
    }

    const opacity = T > 8.25 ? 1 - seg(T, 8.25, 8.45) : 1;
    this.showCanvas(opacity);
    this.renderer.render(this.scene, this.camera);
    this.renders++;
  }
}
