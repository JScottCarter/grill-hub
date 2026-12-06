// Lightweight multi-series temperature chart on <canvas> (no dependencies,
// works offline at the grill).

import { toDisplay } from './units.js';

export class TempChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.windowMin = 60;
    this.hover = null;
    // Mouse hover, or tap / drag a finger on a phone, shows the readings at that time.
    const show = (e) => {
      const r = canvas.getBoundingClientRect();
      this.hover = e.clientX - r.left;
      this.draw(this.last);
    };
    canvas.addEventListener('pointermove', show);
    canvas.addEventListener('pointerdown', show);
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.draw(this.last);
    });
    new ResizeObserver(() => this.draw(this.last)).observe(canvas);
  }

  /** @param {{series:Array<{name,color,points:[number,number][],dashed?:boolean,target?:number}>, unit:'F'|'C'}} data */
  draw(data) {
    this.last = data;
    if (!data) return;
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr)) canvas.width = Math.round(W * dpr);
    if (canvas.height !== Math.round(H * dpr)) canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const css = getComputedStyle(canvas);
    const ink = css.getPropertyValue('--ink-2').trim() || '#999';
    const grid = css.getPropertyValue('--line').trim() || '#333';
    const font = '12px system-ui, sans-serif';

    const now = Date.now();
    let t0 = now - this.windowMin * 60_000;
    if (this.windowMin === 0) {
      // "All": start at the earliest sample.
      t0 = Math.min(now - 10 * 60_000, ...data.series.flatMap((s) => (s.points[0] ? [s.points[0][0]] : [])));
    }
    const conv = (c) => toDisplay(c, data.unit);
    let lo = Infinity;
    let hi = -Infinity;
    for (const s of data.series) {
      const first = s.hold ? Math.max(0, holdIndex(s.points, t0)) : 0;
      for (let i = first; i < s.points.length; i++) {
        const [t, c] = s.points[i];
        if (t >= t0 || (s.hold && i === first)) { const v = conv(c); lo = Math.min(lo, v); hi = Math.max(hi, v); }
      }
      if (s.target != null) { const v = conv(s.target); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    if (!Number.isFinite(lo)) {
      ctx.fillStyle = ink;
      ctx.font = font;
      ctx.textAlign = 'center';
      ctx.fillText('Waiting for readings…', W / 2, H / 2);
      return;
    }
    const pad = Math.max(5, (hi - lo) * 0.08);
    lo = Math.floor((lo - pad) / 10) * 10;
    hi = Math.ceil((hi + pad) / 10) * 10;

    // Leave room on the right for each line's current value.
    const L = 44, R = data.series.some((s) => s.live) ? 44 : 12, T = 10, B = 24;
    const ends = [];
    const x = (t) => L + ((t - t0) / (now - t0)) * (W - L - R);
    const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

    // Grid + axes
    ctx.font = font;
    ctx.strokeStyle = grid;
    ctx.fillStyle = ink;
    ctx.lineWidth = 1;
    const stepV = niceStep((hi - lo) / 5);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let v = Math.ceil(lo / stepV) * stepV; v <= hi; v += stepV) {
      ctx.beginPath();
      ctx.moveTo(L, y(v) + 0.5);
      ctx.lineTo(W - R, y(v) + 0.5);
      ctx.stroke();
      ctx.fillText(`${v}°`, L - 6, y(v));
    }
    const spanMin = (now - t0) / 60_000;
    const maxTicks = Math.max(2, Math.floor((W - L - R) / 75)); // keep time labels from overlapping
    const stepT = timeStep(spanMin, maxTicks);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const first = Math.ceil(t0 / (stepT * 60_000)) * stepT * 60_000;
    for (let t = first; t <= now; t += stepT * 60_000) {
      const d = new Date(t);
      ctx.fillText(d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), x(t), H - B + 6);
    }

    // Series
    for (const s of data.series) {
      if (s.target != null) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = s.color;
        ctx.globalAlpha = 0.6;
        ctx.beginPath();
        ctx.moveTo(L, y(conv(s.target)));
        ctx.lineTo(W - R, y(conv(s.target)));
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.dashed ? 1.5 : 2.25;
      if (s.dashed) ctx.setLineDash([6, 4]);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      let prevT = 0;
      let prevC = null;
      // Home Assistant only reports changes ("hold"), so a quiet stretch means the
      // value held steady: draw it flat instead of breaking the line.
      const startAt = s.hold ? holdIndex(s.points, t0) : 0;
      for (let i = Math.max(0, startAt); i < s.points.length; i++) {
        let [t, c] = s.points[i];
        if (t < t0) {
          if (!s.hold) continue;
          t = t0; // carry the value in from before the window
        }
        const gap = started && t - prevT > 120_000;
        if (!started || (gap && !s.hold)) ctx.moveTo(x(t), y(conv(c)));
        else {
          if (s.hold) ctx.lineTo(x(t), y(conv(prevC)));
          ctx.lineTo(x(t), y(conv(c)));
        }
        started = true;
        prevT = t;
        prevC = c;
      }
      if (started && s.hold && s.live) ctx.lineTo(x(now), y(conv(prevC)));
      ctx.stroke();
      ctx.restore();
      if (started && s.live) ends.push({ y: y(conv(prevC)), text: `${Math.round(conv(prevC))}°`, color: s.color });
    }

    // Current value at the end of each line, nudged apart so they never overlap.
    ends.sort((a, b) => a.y - b.y);
    for (let i = 0; i < ends.length; i++) {
      ends[i].y = Math.max(T + 7, i ? Math.max(ends[i].y, ends[i - 1].y + 15) : ends[i].y);
    }
    for (let i = ends.length - 1; i >= 0; i--) {
      ends[i].y = Math.min(ends[i].y, i < ends.length - 1 ? ends[i + 1].y - 15 : H - B - 7);
    }
    ctx.save();
    ctx.font = 'bold 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const e of ends) {
      ctx.fillStyle = e.color;
      ctx.fillText(e.text, W - R + 6, e.y);
    }
    ctx.restore();

    // Hover crosshair + readout
    if (this.hover != null && this.hover > L && this.hover < W - R) {
      const th = t0 + ((this.hover - L) / (W - L - R)) * (now - t0);
      ctx.strokeStyle = ink;
      ctx.beginPath();
      ctx.moveTo(this.hover + 0.5, T);
      ctx.lineTo(this.hover + 0.5, H - B);
      ctx.stroke();
      const rows = [];
      for (const s of data.series) {
        const p = s.hold ? s.points[holdIndex(s.points, th)] : nearest(s.points, th);
        if (p && (s.hold || Math.abs(p[0] - th) < 120_000)) rows.push([s.color, `${s.name}: ${conv(p[1]).toFixed(1)}°`]);
      }
      if (rows.length) {
        const label = new Date(th).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        const bw = Math.max(ctx.measureText(label).width, ...rows.map((r) => ctx.measureText(r[1]).width)) + 28;
        const bh = 18 * (rows.length + 1) + 8;
        const bx = this.hover + 12 + bw > W ? this.hover - 12 - bw : this.hover + 12;
        ctx.fillStyle = css.getPropertyValue('--surface-2').trim() || '#222';
        ctx.strokeStyle = grid;
        ctx.beginPath();
        ctx.roundRect(bx, T, bw, bh, 6);
        ctx.fill();
        ctx.stroke();
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = ink;
        ctx.fillText(label, bx + 8, T + 6);
        rows.forEach(([color, text], i) => {
          ctx.fillStyle = color;
          ctx.fillRect(bx + 8, T + 6 + 18 * (i + 1) + 3, 8, 8);
          ctx.fillStyle = css.getPropertyValue('--ink').trim() || '#fff';
          ctx.fillText(text, bx + 20, T + 6 + 18 * (i + 1));
        });
      }
    }
  }
}

/** Minutes between time-axis labels: the finest step that keeps labels from overlapping. */
export function timeStep(spanMin, maxTicks) {
  return [1, 2, 5, 10, 15, 30, 60, 120, 240].find((m) => spanMin / m <= maxTicks) || 480;
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

/** Index of the last point at or before t (the value in force at t), or -1. */
export function holdIndex(points, t) {
  let lo = 0;
  let hi = points.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function nearest(points, t) {
  let lo = 0;
  let hi = points.length - 1;
  if (hi < 0) return null;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[lo - 1];
  return b && Math.abs(b[0] - t) < Math.abs(a[0] - t) ? b : a;
}
