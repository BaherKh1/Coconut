'use strict';
/*
 * KALAPA hero video cache worker.
 *
 * For each MP4: HEAD for the size, Range-fetch the last 256 KB to look for the
 * moov atom (falling back to the head for fast-start files), parse the MP4
 * sample tables, then Range-stream the body. Samples are fed to WebCodecs as
 * soon as their bytes have arrived. Decoded frames are resized to 1440x810
 * ImageBitmaps and sent round-robin to three nested encoder workers which
 * return JPEG blobs at quality 0.85.
 *
 * No dependencies, no DOM. If anything in the WebCodecs path fails the main
 * thread falls back to the 25 fps clips.
 */

let encoders = [];
let nextJobId = 1;
let rr = 0;
const jobs = new Map();

function fourcc(buf, off) {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}
function u16(buf, off) {
  return (buf[off] << 8) | buf[off + 1];
}
function u32(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}
function i32(buf, off) {
  return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
}
function u64(buf, off) {
  return u32(buf, off) * 4294967296 + u32(buf, off + 4);
}

function listBoxes(buf, start = 0, end = buf.length) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = u32(buf, off);
    const type = fourcc(buf, off + 4);
    let header = 8;
    if (size === 1) {
      size = u64(buf, off + 8);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) break;
    out.push({ type, start: off + header, end: off + size, boxStart: off, size });
    off += size;
  }
  return out;
}
function child(buf, parent, type) {
  const boxes = listBoxes(buf, parent.start, parent.end);
  for (const b of boxes) if (b.type === type) return b;
  return null;
}

/* ---------------------------------------------------------------- MP4 parse */

function findMoovInBuffer(buf, base, fileLen, allowOverflow = false) {
  // Scan for a plausible 'moov' box. This finds both fast-start and tail moov
  // layouts without requiring the leading boxes to be in the slice.
  for (let i = 4; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x6d && buf[i + 1] === 0x6f && buf[i + 2] === 0x6f && buf[i + 3] === 0x76) {
      const boxStart = i - 4;
      let size = u32(buf, boxStart);
      if (size === 1 && boxStart + 16 <= buf.length) size = u64(buf, boxStart + 8);
      const absStart = base + boxStart;
      if (size >= 16 && absStart >= 0 && absStart + size <= fileLen) {
        if (boxStart + size <= buf.length) {
          return { bytes: buf.subarray(boxStart, boxStart + size), absStart, size };
        }
        if (allowOverflow) return { bytes: null, absStart, size };
      }
    }
  }
  return null;
}

async function fetchRange(url, start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'force-cache' });
  if (res.status !== 206 && res.status !== 200) throw new Error(`range ${start}-${end}: HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.status === 200) return { buf, start: 0, full: true };
  return { buf, start, full: false };
}

async function readMoov(url, fileLen) {
  // 1. Last 256 KB (moov at the end of the file).
  const tailSize = Math.min(fileLen, 262144);
  const tail = await fetchRange(url, fileLen - tailSize, fileLen - 1);
  if (tail.full) {
    const found = findMoovInBuffer(tail.buf, 0, fileLen);
    if (found) return { moov: found.bytes, fullBuf: tail.buf };
  } else {
    const found = findMoovInBuffer(tail.buf, tail.start, fileLen);
    if (found) return { moov: found.bytes, fullBuf: null };
  }
  // 2. Fast-start fallback: moov near the front (the KALAPA clips are laid out this way).
  const headLen = Math.min(fileLen, 1048576);
  const head = await fetchRange(url, 0, headLen - 1);
  const buf = head.buf;
  const base = head.full ? 0 : head.start;
  const found = findMoovInBuffer(buf, base, fileLen, true);
  if (!found) throw new Error('moov box not found');
  if (found.bytes) return { moov: found.bytes, fullBuf: head.full ? buf : null };
  // The moov atom crosses the head slice: fetch the remainder explicitly.
  const rest = await fetchRange(url, found.absStart, found.absStart + found.size - 1);
  return { moov: rest.buf, fullBuf: null };
}

function codecFromAvcC(avcc, format) {
  if (avcc.length < 4) throw new Error('short avcC');
  const hex = (v) => v.toString(16).padStart(2, '0');
  return `${format === 'avc3' ? 'avc3' : 'avc1'}.${hex(avcc[1])}${hex(avcc[2])}${hex(avcc[3])}`;
}

function codecFromHvcC(hvcc, format) {
  if (hvcc.length < 13) throw new Error('short hvcC');
  const b1 = hvcc[1];
  const space = ['', 'A', 'B', 'C'][b1 >> 6];
  const tier = b1 & 0x20 ? 'H' : 'L';
  const profile = b1 & 0x1f;
  const compat = u32(hvcc, 2);
  let rev = 0;
  for (let i = 0; i < 32; i++) if (compat & (1 << (31 - i))) rev |= 1 << i;
  const level = hvcc[12];
  let constraint = '';
  for (let i = 6; i < 12; i++) {
    if (hvcc[i] !== 0) {
      for (let j = i; j < 12; j++) constraint += hvcc[j].toString(16).toUpperCase().padStart(2, '0');
      break;
    }
  }
  if (!constraint) constraint = 'B0';
  return `${format === 'hev1' ? 'hev1' : 'hvc1'}.${space}${profile}.${rev.toString(16).toUpperCase()}.${tier}${level}.${constraint}`;
}

function parseMoov(moov, fileLen) {
  const top = listBoxes(moov, 0, moov.length);
  const root = top.length && top[0].type === 'moov' ? top[0] : { start: 0, end: moov.length };
  let mdhd = null;
  let stbl = null;
  for (const b of listBoxes(moov, root.start, root.end)) {
    if (b.type !== 'trak') continue;
    const mdia = child(moov, b, 'mdia');
    if (!mdia) continue;
    const hdlr = child(moov, mdia, 'hdlr');
    if (!hdlr || hdlr.start + 12 > hdlr.end || fourcc(moov, hdlr.start + 8) !== 'vide') continue;
    const minf = child(moov, mdia, 'minf');
    const s = minf && child(moov, minf, 'stbl');
    const m = child(moov, mdia, 'mdhd');
    if (s && m) { mdhd = m; stbl = s; break; }
  }
  if (!stbl || !mdhd) throw new Error('no video track in moov');

  const mdh = mdhd.start;
  const timescale = moov[mdh] === 1 ? u32(moov, mdh + 20) : u32(moov, mdh + 12);
  const duration = moov[mdh] === 1 ? u64(moov, mdh + 24) : u32(moov, mdh + 16);
  if (!timescale) throw new Error('zero timescale');

  // Sample description: codec string + decoder description.
  const stsd = child(moov, stbl, 'stsd');
  if (!stsd) throw new Error('no stsd');
  const entryStart = stsd.start + 8;
  const entrySize = u32(moov, entryStart);
  const format = fourcc(moov, entryStart + 4);
  const width = u16(moov, entryStart + 32);
  const height = u16(moov, entryStart + 34);
  let description = null;
  let codec = null;
  for (let i = entryStart + 86; i + 8 <= entryStart + entrySize; i++) {
    if (moov[i] === 0x61 && moov[i + 1] === 0x76 && moov[i + 2] === 0x63 && moov[i + 3] === 0x43) {
      const sz = u32(moov, i - 4);
      if (sz > 8 && i - 4 + sz <= entryStart + entrySize) {
        description = moov.slice(i + 4, i - 4 + sz);
        codec = codecFromAvcC(description, format);
        break;
      }
    }
    if (moov[i] === 0x68 && moov[i + 1] === 0x76 && moov[i + 2] === 0x63 && moov[i + 3] === 0x43) {
      const sz = u32(moov, i - 4);
      if (sz > 8 && i - 4 + sz <= entryStart + entrySize) {
        description = moov.slice(i + 4, i - 4 + sz);
        codec = codecFromHvcC(description, format);
        break;
      }
    }
  }
  if (!description || !codec) throw new Error(`unsupported sample entry: ${format}`);

  // Decoding times (stts) -> sample count and durations.
  const stts = child(moov, stbl, 'stts');
  if (!stts) throw new Error('no stts');
  const durations = [];
  {
    const p = stts.start, n = u32(moov, p + 4);
    for (let i = 0; i < n; i++) {
      const c = u32(moov, p + 8 + i * 8), d = u32(moov, p + 12 + i * 8);
      for (let j = 0; j < c; j++) durations.push(d);
    }
  }
  const count = durations.length;

  // Composition offsets (ctts).
  const ctsOffsets = new Int32Array(count);
  const ctts = child(moov, stbl, 'ctts');
  if (ctts) {
    const p = ctts.start, ver = moov[p], n = u32(moov, p + 4);
    let k = 0;
    for (let i = 0; i < n && k < count; i++) {
      const c = u32(moov, p + 8 + i * 8);
      const off = ver === 1 ? i32(moov, p + 12 + i * 8) : u32(moov, p + 12 + i * 8);
      for (let j = 0; j < c && k < count; j++) ctsOffsets[k++] = off;
    }
  }

  // Sample sizes (stsz).
  const stsz = child(moov, stbl, 'stsz');
  if (!stsz) throw new Error('no stsz');
  const sizes = new Uint32Array(count);
  {
    const p = stsz.start, fixed = u32(moov, p + 4), n = u32(moov, p + 8);
    if (n !== count) throw new Error(`stsz/stts mismatch ${n}/${count}`);
    for (let i = 0; i < count; i++) sizes[i] = fixed || u32(moov, p + 12 + i * 4);
  }

  // Sample-to-chunk (stsc) + chunk offsets (stco/co64) -> per-sample offsets.
  const stsc = child(moov, stbl, 'stsc');
  const stco = child(moov, stbl, 'stco');
  const co64 = child(moov, stbl, 'co64');
  if (!stsc || (!stco && !co64)) throw new Error('missing stsc/stco');
  const stscEntries = [];
  {
    const p = stsc.start, n = u32(moov, p + 4);
    for (let i = 0; i < n; i++) {
      stscEntries.push({ firstChunk: u32(moov, p + 8 + i * 12), spc: u32(moov, p + 12 + i * 12) });
    }
  }
  const chunkOffsets = [];
  if (stco) {
    const p = stco.start, n = u32(moov, p + 4);
    for (let i = 0; i < n; i++) chunkOffsets.push(u32(moov, p + 8 + i * 4));
  } else {
    const p = co64.start, n = u32(moov, p + 4);
    for (let i = 0; i < n; i++) chunkOffsets.push(u64(moov, p + 8 + i * 8));
  }
  const offsets = new Float64Array(count);
  {
    let s = 0, e = 0;
    for (let ci = 0; ci < chunkOffsets.length && s < count; ci++) {
      const chunkNo = ci + 1;
      while (e + 1 < stscEntries.length && stscEntries[e + 1].firstChunk <= chunkNo) e++;
      const spc = stscEntries[e] ? stscEntries[e].spc : 1;
      let pos = chunkOffsets[ci];
      for (let j = 0; j < spc && s < count; j++, s++) {
        offsets[s] = pos;
        pos += sizes[s];
      }
    }
    if (s < count) throw new Error(`sample table covers only ${s}/${count} samples`);
  }

  // Sync samples (stss).
  const sync = new Set();
  const stss = child(moov, stbl, 'stss');
  if (stss) {
    const p = stss.start, n = u32(moov, p + 4);
    for (let i = 0; i < n; i++) sync.add(u32(moov, p + 8 + i * 4) - 1);
  } else {
    for (let i = 0; i < count; i++) sync.add(i);
  }

  // Decode DTS -> CTS -> microsecond timestamps -> presentation ranks.
  const cts = new Array(count);
  let dts = 0;
  for (let i = 0; i < count; i++) { cts[i] = dts + ctsOffsets[i]; dts += durations[i]; }
  const times = cts.map((c) => Math.round((c * 1e6) / timescale));
  const sorted = times.slice().sort((a, b) => a - b);
  const timeToRank = new Map();
  for (let rank = 0; rank < count; rank++) if (!timeToRank.has(sorted[rank])) timeToRank.set(sorted[rank], rank);
  const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => offsets[a] - offsets[b]);
  let bodyEnd = 0;
  for (let i = 0; i < count; i++) bodyEnd = Math.max(bodyEnd, offsets[i] + sizes[i]);
  bodyEnd = Math.min(fileLen, bodyEnd);
  const fps = Math.round((count * timescale) / duration);

  return {
    codec, description, width, height, timescale, duration, count, sizes, times,
    timeToRank, sync, order, bodyEnd, offsets, fps, format,
  };
}

/* ----------------------------------------------------------- worker pipeline */

let inFlight = 0;
let gateWaiters = [];
let drainWaiters = [];
let creditOk = () => true;

function notifyWaiters() {
  if (gateWaiters.length && creditOk()) {
    const ws = gateWaiters;
    gateWaiters = [];
    for (const w of ws) w();
  }
  if (inFlight === 0 && drainWaiters.length) {
    const ws = drainWaiters;
    drainWaiters = [];
    for (const w of ws) w();
  }
}
function wakeGateWaiters() {
  const ws = gateWaiters;
  gateWaiters = [];
  for (const w of ws) w();
}

function encodeBitmap(bitmap) {
  return new Promise((resolve, reject) => {
    const id = nextJobId++;
    jobs.set(id, { resolve, reject });
    const worker = encoders[rr++ % encoders.length];
    worker.postMessage({ id, bitmap }, [bitmap]);
  });
}

async function processClip(clip, meta, fullBuf, url) {
  const { id } = clip;
  const {
    codec, description, width, height, count, sizes, times, timeToRank,
    sync, order, bodyEnd, offsets,
  } = meta;

  let fatal = null;
  let sent = 0;
  let outputSeq = 0;

  const decoder = new VideoDecoder({
    output: (frame) => {
      const rank = timeToRank.get(frame.timestamp) ?? Math.min(count - 1, outputSeq);
      outputSeq++;
      inFlight++;
      (async () => {
        let bitmap = null;
        try {
          if (fatal) return;
          bitmap = await createImageBitmap(frame, {
            resizeWidth: 1440,
            resizeHeight: 810,
            resizeQuality: 'high',
          });
          if (fatal) return;
          const blob = await encodeBitmap(bitmap);
          bitmap = null;
          if (fatal) return;
          sent++;
          self.postMessage({ type: 'frame', clip: id, index: rank, blob });
        } catch (err) {
          if (!fatal) fatal = err;
        } finally {
          if (bitmap && bitmap.close) {
            try { bitmap.close(); } catch (_) {}
          }
          try { frame.close(); } catch (_) {}
          inFlight--;
          notifyWaiters();
        }
      })();
    },
    error: (err) => {
      fatal = err instanceof Error ? err : new Error(String((err && err.message) || err));
      wakeGateWaiters();
      notifyWaiters();
    },
  });

  // At most 12 frames between the decoder output and the completed encoder job.
  creditOk = () => inFlight + decoder.decodeQueueSize < 12;
  const waitCredit = () => {
    if (creditOk()) return Promise.resolve();
    return new Promise((resolve) => gateWaiters.push(resolve));
  };
  const checkFatal = () => { if (fatal) throw fatal; };

  let work = null;
  const makeChunk = (i) => new EncodedVideoChunk({
    type: sync.has(i) ? 'key' : 'delta',
    timestamp: times[i],
    duration: 16667,
    data: work.subarray(offsets[i], offsets[i] + sizes[i]),
  });

  try {
    decoder.configure({
      codec,
      description,
      codedWidth: width || 1920,
      codedHeight: height || 1080,
      optimizeForLatency: true,
    });

    if (fullBuf) {
      work = fullBuf;
      for (let i = 0; i < count; i++) {
        checkFatal();
        await waitCredit();
        checkFatal();
        decoder.decode(makeChunk(i));
      }
    } else {
      const res = await fetch(url, { headers: { Range: `bytes=0-${bodyEnd - 1}` }, cache: 'force-cache' });
      if (res.status !== 206 && res.status !== 200) throw new Error(`${id}: body HTTP ${res.status}`);
      const reader = res.body ? res.body.getReader() : null;
      work = new Uint8Array(bodyEnd);
      if (!reader) {
        work.set(new Uint8Array(await res.arrayBuffer()).subarray(0, bodyEnd));
        for (let i = 0; i < count; i++) {
          checkFatal();
          await waitCredit();
          checkFatal();
          decoder.decode(makeChunk(i));
        }
      } else {
        const available = new Uint8Array(count);
        let received = 0;
        let availPtr = 0;
        let nextDecode = 0;
        let streamDone = false;
        while (!streamDone) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
          } else if (value) {
            const take = Math.min(value.length, bodyEnd - received);
            if (take > 0) {
              work.set(value.subarray(0, take), received);
              received += take;
              while (availPtr < count) {
                const s = order[availPtr];
                if (offsets[s] + sizes[s] <= received) {
                  available[s] = 1;
                  availPtr++;
                } else break;
              }
            }
          }
          checkFatal();
          while (nextDecode < count && available[nextDecode]) {
            await waitCredit();
            checkFatal();
            decoder.decode(makeChunk(nextDecode));
            nextDecode++;
          }
        }
        if (received < bodyEnd) throw new Error(`${id}: short body ${received}/${bodyEnd}`);
        while (nextDecode < count) {
          await waitCredit();
          checkFatal();
          decoder.decode(makeChunk(nextDecode));
          nextDecode++;
        }
      }
    }

    await decoder.flush();
    checkFatal();
    if (inFlight > 0) await new Promise((resolve) => drainWaiters.push(resolve));
    checkFatal();
    // Let the final postMessage microtasks flush before declaring the clip done.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (sent !== count) throw new Error(`${id}: decoded ${sent}/${count} frames`);
  } finally {
    try { if (decoder.state !== 'closed') decoder.close(); } catch (_) {}
  }
}

/* --------------------------------------------------------------- entry point */

async function runClip(clip) {
  const { id, url } = clip;
  self.postMessage({ type: 'clip-start', clip: id });
  const headRes = await fetch(url, { method: 'HEAD', cache: 'force-cache' });
  if (!headRes.ok) throw new Error(`${id}: HEAD HTTP ${headRes.status}`);
  const fileLen = Number(headRes.headers.get('content-length') || 0);
  if (!Number.isFinite(fileLen) || fileLen <= 0) throw new Error(`${id}: missing content-length`);
  const { moov, fullBuf } = await readMoov(url, fileLen);
  const meta = parseMoov(moov, fileLen);
  self.postMessage({ type: 'meta', clip: id, total: meta.count, fps: meta.fps });
  if (typeof VideoDecoder.isConfigSupported === 'function') {
    const support = await VideoDecoder.isConfigSupported({
      codec: meta.codec,
      description: meta.description,
      codedWidth: meta.width,
      codedHeight: meta.height,
      optimizeForLatency: true,
    });
    if (!support.supported) throw new Error(`${id}: codec unsupported (${meta.codec})`);
  }
  await processClip(clip, meta, fullBuf, url);
  self.postMessage({ type: 'clip-done', clip: id, total: meta.count });
}

async function boot(event) {
  const { clips, encoderUrl, encoderCount } = event.data || {};
  try {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      throw new Error('WebCodecs VideoDecoder is unavailable');
    }
    encoders = Array.from({ length: encoderCount || 3 }, () => new Worker(encoderUrl));
    for (const w of encoders) {
      w.onmessage = (e) => {
        const { id, blob, error } = e.data || {};
        const job = jobs.get(id);
        if (!job) return;
        jobs.delete(id);
        if (error) job.reject(new Error(error));
        else job.resolve(blob);
      };
      w.onerror = (e) => {
        for (const [id, job] of jobs) {
          jobs.delete(id);
          job.reject(new Error((e && e.message) || 'encoder worker error'));
        }
      };
    }
    for (const clip of clips) await runClip(clip);
    self.postMessage({ type: 'all-done' });
  } catch (err) {
    self.postMessage({ type: 'failed', reason: String((err && err.message) || err) });
  }
}

self.onmessage = (event) => {
  if (event.data && event.data.type === 'start' && encoders.length === 0) boot(event);
};
