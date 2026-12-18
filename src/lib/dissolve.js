// Square-pixel dissolve field. One field is built per viewport size and shared
// by both dissolve canvases (white/dark on #dissA, cream on #dissB).
import { parkMiller } from './math.js';

export class DissolveField {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.VW = 0;
    this.VH = 0;
    this.cs = 0;
    this.cols = 0;
    this.rows = 0;
    this.thresholds = null;
    this.distances = null;
    this.lastKey = null;
    this.visible = false;
    this.build(1, 1);
  }

  build(VW, VH) {
    if (VW === this.VW && VH === this.VH) return;
    this.VW = VW;
    this.VH = VH;
    this.cs = Math.max(9, Math.round(0.012 * VW));
    this.cols = Math.ceil(VW / this.cs);
    this.rows = Math.ceil(VH / this.cs);
    this.canvas.width = this.cols * this.cs;
    this.canvas.height = this.rows * this.cs;
    this.canvas.style.width = `${this.cols * this.cs}px`;
    this.canvas.style.height = `${this.rows * this.cs}px`;
    const rand = parkMiller(7);
    const n = this.cols * this.rows;
    this.thresholds = new Float32Array(n);
    for (let i = 0; i < n; i++) this.thresholds[i] = rand();
    this.distances = new Float32Array(n);
    this.lastKey = null;
  }

  /** Recompute the distance term for a new jar centre. */
  setCentre(cx, cy) {
    if (this.cx === cx && this.cy === cy) return;
    this.cx = cx;
    this.cy = cy;
    const { cols, rows, cs, VW, VH, distances } = this;
    const maxD = Math.hypot(Math.max(cx, VW - cx), Math.max(cy, VH - cy)) || 1;
    let i = 0;
    for (let r = 0; r < rows; r++) {
      const py = (r + 0.5) * cs - cy;
      for (let c = 0; c < cols; c++, i++) {
        const px = (c + 0.5) * cs - cx;
        distances[i] = Math.min(1, Math.hypot(px, py) / maxD);
      }
    }
    this.lastKey = null;
  }

  hide() {
    if (this.visible) {
      this.canvas.style.visibility = 'hidden';
      this.visible = false;
    }
    this.lastKey = null;
  }

  /**
   * Draw only if progress / colour / centre changed.
   * When p >= 1 the caller may hold the full fill on screen until the stage
   * colour catches up (needed for the reduced-motion snap).
   */
  render(p, colour, cx, cy, holdFull = false) {
    if (!(p > 0) || (p >= 1 && !holdFull)) {
      this.hide();
      return;
    }
    this.setCentre(cx, cy);
    const pp = Math.min(1, p);
    const key = `${pp}|${colour}|${cx.toFixed(2)}|${cy.toFixed(2)}|${this.cols}x${this.rows}`;
    if (key === this.lastKey && this.visible) return;
    const { cols, rows, cs, thresholds, distances, ctx } = this;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.fillStyle = colour;
    let i = 0;
    for (let r = 0; r < rows; r++) {
      const y = r * cs;
      for (let c = 0; c < cols; c++, i++) {
        if (0.6 * distances[i] + 0.4 * thresholds[i] < pp) {
          // Draw one pixel larger to hide seams between adjacent cells.
          ctx.fillRect(c * cs, y, cs + 1, cs + 1);
        }
      }
    }
    this.canvas.style.visibility = 'visible';
    this.visible = true;
    this.lastKey = key;
  }
}
