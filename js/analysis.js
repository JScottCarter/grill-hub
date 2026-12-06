// Cook analytics: rate of rise, time-to-target estimate, stall detection.
// Pure functions over history arrays of [timestampMs, tempC].

const MIN = 60_000;

/** Least-squares slope in °C per minute over the trailing window. */
export function slopePerMin(history, now = Date.now(), windowMin = 10) {
  const from = now - windowMin * MIN;
  const pts = history.filter(([t, c]) => t >= from && c != null);
  if (pts.length < 4) return null;
  const span = pts[pts.length - 1][0] - pts[0][0];
  if (span < 2 * MIN) return null; // too little time to trust a trend
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [t, c] of pts) {
    const x = (t - from) / MIN;
    sx += x; sy += c; sxx += x * x; sxy += x * c;
  }
  const n = pts.length;
  const den = n * sxx - sx * sx;
  return den === 0 ? null : (n * sxy - sx * sy) / den;
}

/**
 * Estimate minutes until `targetC` is reached.
 * Returns {state:'done'|'rising'|'stalled'|'falling'|'unknown', minutes?, slope?}
 */
export function estimate(history, targetC, now = Date.now()) {
  const last = history.length ? history[history.length - 1][1] : null;
  if (last == null || targetC == null) return { state: 'unknown' };
  if (last >= targetC) return { state: 'done', minutes: 0 };
  const slope = slopePerMin(history, now);
  if (slope == null) return { state: 'unknown' };
  // The classic BBQ "stall": evaporative cooling holds large cuts roughly
  // in the 150–170°F (65–77°C) band for hours.
  if (Math.abs(slope) < 0.03 && last >= 65 && last <= 78) return { state: 'stalled', slope };
  if (slope <= 0.01) return { state: slope < -0.05 ? 'falling' : 'unknown', slope };
  return { state: 'rising', minutes: (targetC - last) / slope, slope };
}
