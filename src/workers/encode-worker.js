'use strict';
// Nested encoder worker: takes an ImageBitmap (already 1440x810), draws it to a
// CPU-backed OffscreenCanvas and returns a JPEG blob at quality 0.85.

let canvas = null;
let ctx = null;

self.onmessage = async (event) => {
  const { id, bitmap } = event.data || {};
  try {
    if (!canvas) {
      canvas = new OffscreenCanvas(1440, 810);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    ctx.drawImage(bitmap, 0, 0, 1440, 810);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    self.postMessage({ id, blob });
  } catch (error) {
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) {}
    }
    self.postMessage({ id, error: String((error && error.message) || error) });
  }
};
