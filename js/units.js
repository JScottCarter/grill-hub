// Temperature helpers. Everything is stored internally in °C.

export const cToF = (c) => (c * 9) / 5 + 32;
export const fToC = (f) => ((f - 32) * 5) / 9;

export function toDisplay(c, unit) {
  if (c == null || Number.isNaN(c)) return null;
  return unit === 'F' ? cToF(c) : c;
}

export function fromDisplay(v, unit) {
  if (v == null || v === '' || Number.isNaN(Number(v))) return null;
  return unit === 'F' ? fToC(Number(v)) : Number(v);
}

export function fmtTemp(c, unit, digits = 0) {
  const v = toDisplay(c, unit);
  return v == null ? '--' : `${v.toFixed(digits)}°`;
}

/** Convert a reading reported in a Home Assistant unit string to °C. */
export function haToC(value, uom) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n)) return null;
  if (uom && /F$/i.test(uom.trim())) return fToC(n);
  if (uom && /K$/.test(uom.trim())) return n - 273.15;
  return n;
}

export function fmtDuration(min) {
  if (min == null || !Number.isFinite(min)) return '--';
  if (min < 1) return '<1 min';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}
