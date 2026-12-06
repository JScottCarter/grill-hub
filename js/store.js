// Central state: devices, temperature channels, per-channel settings, history.
// Sources (Home Assistant, Chef iQ BLE, demo) only call upsertDevice/updateChannel;
// the UI only listens for 'change'. That separation is what lets two vendors'
// probes live in one interface.

const HISTORY_MS = 12 * 3600_000; // keep 12 h per channel
const SAMPLE_MS = 5_000; // at most one stored sample per 5 s per channel
const SETTINGS_KEY = 'grillhub.settings.v1';
const SESSION_KEY = 'grillhub.session.v1';

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the app still works in memory */
  }
}

export const KIND = {
  FOOD: 'food', // meat probe — gets a target
  AMBIENT: 'ambient', // grill / pit / ambient — gets a min/max range
  SETPOINT: 'setpoint', // grill controller target (read-only)
  TIP: 'tip', // extra sensor along a multi-point probe
  DIAG: 'diag', // hardware temps (SoC, case) — hidden by default
};

export class Store extends EventTarget {
  constructor({ persist = true } = {}) {
    super();
    this.persist = persist;
    this.devices = new Map();
    this.channels = new Map();
    const s = persist ? load(SETTINGS_KEY, {}) : {};
    this.prefs = { unit: 'F', alerts: true, sound: true, wakeLock: false, ...(s.prefs || {}) };
    this.channelSettings = s.channels || {};
    this.sources = s.sources || {};
    this._queued = false;
    if (persist) this._restoreSession();
  }

  // ---- settings -------------------------------------------------------
  saveSettings() {
    if (!this.persist) return;
    save(SETTINGS_KEY, { prefs: this.prefs, channels: this.channelSettings, sources: this.sources });
  }
  setPref(key, value) {
    this.prefs[key] = value;
    this.saveSettings();
    this.emit();
  }
  settingsFor(id) {
    return this.channelSettings[id] || {};
  }
  updateChannelSettings(id, patch) {
    const next = { ...this.settingsFor(id), ...patch };
    for (const k of Object.keys(next)) if (next[k] == null || next[k] === '') delete next[k];
    this.channelSettings[id] = next;
    this.saveSettings();
    this.emit();
  }

  // ---- data from sources ----------------------------------------------
  upsertDevice(dev) {
    const prev = this.devices.get(dev.id) || {};
    this.devices.set(dev.id, { ...prev, ...dev });
    this.emit();
  }

  /**
   * @param {string} id stable channel id (e.g. "ha:sensor.cq60_food_temperature")
   * @param {{deviceId, kind, name}} meta
   * @param {number|null} tempC reading, or null when unavailable
   * @param {number} [ts]
   */
  updateChannel(id, meta, tempC, ts = Date.now()) {
    let ch = this.channels.get(id);
    if (!ch) {
      ch = { id, history: [], tempC: null, updatedAt: 0, ...meta };
      this.channels.set(id, ch);
    } else {
      Object.assign(ch, meta);
    }
    ch.tempC = tempC;
    if (tempC != null) {
      ch.updatedAt = ts;
      const h = ch.history;
      const last = h[h.length - 1];
      if (!last || ts - last[0] >= SAMPLE_MS) h.push([ts, tempC]);
      else last[1] = tempC; // keep the newest value within the sample window
      while (h.length && h[0][0] < ts - HISTORY_MS) h.shift();
    }
    const dev = this.devices.get(ch.deviceId);
    if (dev && tempC != null) dev.lastSeen = ts;
    this.emit();
  }

  /**
   * Merge older readings (e.g. Home Assistant's recorder) into a channel's history,
   * so a freshly opened page shows the whole cook. Keeps one sample per SAMPLE_MS.
   * @param {Array<[number, number]>} points [timestampMs, tempC], any order
   */
  mergeHistory(id, points) {
    const ch = this.channels.get(id);
    if (!ch || !points.length) return;
    const cutoff = Math.max(Date.now() - HISTORY_MS, this.prefs.cookStart || 0);
    const all = [...points.filter(([t, c]) => t >= cutoff && Number.isFinite(c)), ...ch.history].sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const p of all) {
      const last = out[out.length - 1];
      if (last && p[0] - last[0] < SAMPLE_MS) last[1] = p[1];
      else out.push([p[0], p[1]]);
    }
    ch.history = out;
    this.emit();
  }

  removeSourceData(source) {
    for (const [id, d] of this.devices) if (d.source === source) this.devices.delete(id);
    for (const [id, c] of this.channels) if (!this.devices.has(c.deviceId)) this.channels.delete(id);
    this.emit();
  }

  clearHistory() {
    for (const ch of this.channels.values()) ch.history = ch.tempC != null ? [[Date.now(), ch.tempC]] : [];
    for (const s of Object.values(this.channelSettings)) delete s.alerted;
    this.prefs.cookStart = Date.now(); // history loaded later starts here, so a cleared graph stays clear
    this.saveSettings();
    this.emit();
  }

  // ---- change notification (batched to one per frame) ------------------
  emit() {
    if (this._queued) return;
    this._queued = true;
    const fire = () => {
      this._queued = false;
      this.dispatchEvent(new Event('change'));
      this._saveSessionThrottled();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fire);
    else queueMicrotask(fire);
  }

  // ---- session persistence so a page reload keeps the cook's graph -----
  _saveSessionThrottled() {
    if (!this.persist) return;
    const now = Date.now();
    if (this._lastSessionSave && now - this._lastSessionSave < 15_000) return;
    this._lastSessionSave = now;
    save(SESSION_KEY, {
      savedAt: now,
      devices: [...this.devices.values()].map((d) => ({ ...d, online: false })),
      channels: [...this.channels.values()],
    });
  }
  _restoreSession() {
    const s = load(SESSION_KEY, null);
    if (!s || Date.now() - s.savedAt > HISTORY_MS) return;
    for (const d of s.devices || []) this.devices.set(d.id, d);
    for (const c of s.channels || []) this.channels.set(c.id, c);
  }

  // ---- export ----------------------------------------------------------
  toCSV(unit = this.prefs.unit) {
    const conv = (c) => (unit === 'F' ? (c * 9) / 5 + 32 : c);
    const rows = [];
    for (const ch of this.channels.values()) {
      const dev = this.devices.get(ch.deviceId);
      const name = this.settingsFor(ch.id).alias || ch.name;
      for (const [t, c] of ch.history) {
        rows.push([new Date(t).toISOString(), dev?.name ?? '', name, ch.kind, conv(c).toFixed(1)]);
      }
    }
    rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    rows.unshift(['timestamp', 'device', 'channel', 'kind', `temp_${unit}`]);
    return rows
      .map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(','))
      .join('\n');
  }
}
