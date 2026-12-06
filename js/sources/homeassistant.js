// Home Assistant bridge.
//
// Why Home Assistant: Weber Connect hubs/grills encrypt their live Bluetooth
// telemetry (a secure session established through Weber's cloud), so a browser
// cannot read them directly. The community integration
// "weber-connect-unofficial" (HACS) handles that pairing and exposes the probes
// as sensors; the official "chef_iq" integration reads Chef iQ probes from
// their Bluetooth broadcasts. This module subscribes to both over Home
// Assistant's WebSocket API and maps their entities onto our devices/channels.

import { haToC } from '../units.js';
import { KIND } from '../store.js';

export const DEFAULT_PLATFORMS = ['chef_iq', 'weber_connect'];

const BRAND_BY_PLATFORM = { chef_iq: 'chefiq', weber_connect: 'weber' };

/** Infer what a temperature entity measures from its name. */
export function inferKind(name, entityCategory) {
  const n = (name || '').toLowerCase();
  if (/\b(soc|case|chip|board|cpu)\b/.test(n)) return KIND.DIAG;
  if (/set ?point|target|set temp/.test(n)) return KIND.SETPOINT;
  if (/\btip\b/.test(n)) return KIND.TIP;
  if (/ambient|grill|pit|cavity|chamber|cook ?box|smoker|oven|actual/.test(n)) return KIND.AMBIENT;
  if (entityCategory === 'diagnostic') return KIND.DIAG;
  return KIND.FOOD;
}

function isTemperature(state) {
  const a = state?.attributes || {};
  return a.device_class === 'temperature' || /^°?\s*[CF]$/.test(a.unit_of_measurement || '');
}
function isBattery(state) {
  const a = state?.attributes || {};
  return a.device_class === 'battery' && a.unit_of_measurement === '%';
}

/**
 * Build a mapping entity_id -> {deviceId, kind, name, role} for the entities we care about.
 * @param {Array} entities  config/entity_registry/list result
 * @param {Array} devices   config/device_registry/list result
 * @param {Object<string,Object>} states  entity_id -> state object
 * @param {{platforms?: string[], extraEntities?: string[]}} opts
 */
/** "Probe tip 1 temperature" -> "Probe tip 1"; keeps the name if nothing is left. */
export function shortName(label) {
  return label.replace(/\s+temp(erature)?$/i, '').trim() || label;
}

/**
 * Weber Connect's status sensors, which explain an empty reading:
 * "Device state" (idle/active/off), "Reading status", "Probe N reading status".
 * Returns "device", "reading", "Probe N", or null.
 */
export function statusKeyFor(originalName) {
  const n = (originalName || '').trim();
  if (/^device state$/i.test(n)) return 'device';
  if (/^reading status$/i.test(n)) return 'reading';
  if (/^cook mode$/i.test(n)) return 'mode';
  const m = /^(probe \d+) reading status$/i.exec(n);
  return m ? m[1].replace(/^p/, 'P') : null;
}

/** Plain-words reason a Weber channel has no reading, from its status sensors. */
export function weberReason(status = {}, kind, base) {
  if (status.device === 'idle' || status.device === 'off' || status.device === 'shutting_down') return 'Grill is off';
  const s = (kind === 'food' && status[base]) || status.reading;
  if (s === 'no_reading') return kind === 'food' ? 'Probe not plugged in' : 'No reading from the grill';
  if (s === 'device_off') return 'Grill is off';
  if (s === 'connection_lost' || s === 'reconnecting') return 'Lost touch with the grill — reconnecting';
  if (s === 'waiting' || s === 'reading' || s === 'receiving') return 'Waiting for a reading…';
  return kind === 'food' ? 'Probe not plugged in' : 'Grill is off';
}

export function classifyEntities(entities, devices, states, opts = {}) {
  const platforms = new Set(opts.platforms || DEFAULT_PLATFORMS);
  const extra = new Set(opts.extraEntities || []);
  const devById = new Map((devices || []).map((d) => [d.id, d]));
  const outDevices = new Map();
  const map = new Map();

  for (const e of entities || []) {
    if (e.disabled_by) continue;
    const st = states[e.entity_id];
    if (!(platforms.has(e.platform) || extra.has(e.entity_id))) continue;
    const temp = isTemperature(st);
    const batt = isBattery(st);
    const statusKey = statusKeyFor(e.original_name);
    if (!temp && !batt && !statusKey) continue;

    const dev = devById.get(e.device_id);
    const deviceId = `ha:${e.device_id || e.entity_id}`;
    if (!outDevices.has(deviceId)) {
      outDevices.set(deviceId, {
        id: deviceId,
        source: 'ha',
        brand: BRAND_BY_PLATFORM[e.platform] || 'other',
        name: dev?.name_by_user || dev?.name || st?.attributes?.friendly_name || e.entity_id,
        model: dev?.model || '',
      });
    }
    const label = e.name || e.original_name || st?.attributes?.friendly_name || e.entity_id;
    if (statusKey) {
      map.set(e.entity_id, { deviceId, role: 'status', key: statusKey });
    } else if (batt) {
      map.set(e.entity_id, { deviceId, role: 'battery' });
    } else {
      map.set(e.entity_id, {
        deviceId,
        role: 'temp',
        // Decide what it measures from the integration's own name: people rename
        // entities ("Back Patio Grill"), and that shouldn't turn the grill into a food probe.
        kind: inferKind(e.original_name || label, e.entity_category),
        name: shortName(label),
        base: shortName(e.original_name || label), // the integration's name, e.g. "Probe 1"
      });
    }
  }
  // Extra entities not in the registry (e.g. template sensors without unique_id).
  for (const id of extra) {
    if (map.has(id) || !states[id] || !isTemperature(states[id])) continue;
    const deviceId = `ha:${id}`;
    outDevices.set(deviceId, { id: deviceId, source: 'ha', brand: 'other', name: states[id].attributes.friendly_name || id });
    const name = states[id].attributes.friendly_name || id;
    map.set(id, { deviceId, role: 'temp', kind: inferKind(name), name: shortName(name) });
  }
  return { devices: [...outDevices.values()], map };
}

/**
 * Home Assistant's own login for this browser, if any. HA's frontend keeps it in
 * localStorage ("hassTokens") when "Keep me logged in" is ticked. localStorage is
 * per-origin, so this is only ever found when Grill Hub is served by that same HA
 * (/local/...), and it lets the app connect without a pasted long-lived token.
 */
export function haSessionTokens(storage = globalThis.localStorage) {
  try {
    const t = JSON.parse(storage?.getItem('hassTokens') || 'null');
    return t && t.refresh_token && t.clientId ? t : null;
  } catch {
    return null;
  }
}

/**
 * Turn a history/history_during_period result for one entity into [ms, °C] points.
 * HA's compressed rows look like {s: "71.2", lu: 1795450000.12} (lu in seconds).
 */
export function historyPoints(rows, unit) {
  const out = [];
  for (const r of rows || []) {
    const c = haToC(r.s ?? r.state, unit);
    const t = r.lu != null ? r.lu * 1000 : Date.parse(r.last_updated || r.last_changed);
    if (c != null && Number.isFinite(t)) out.push([t, c]);
  }
  return out;
}

/**
 * The login of the Home Assistant page that embeds Grill Hub (the "Grill Hub"
 * sidebar dashboard). Works in every browser and in the Home Assistant phone app,
 * whether or not "Keep me logged in" was ticked, because it asks HA's own frontend.
 */
export function parentHassAuth(win = globalThis.window) {
  try {
    if (!win || win.parent === win) return null;
    return win.parent.document.querySelector('home-assistant')?.hass?.auth || null;
  } catch {
    return null; // not embedded by HA on this origin
  }
}

/** True when Grill Hub can connect with an existing Home Assistant login, no token needed. */
export function canUseHaLogin() {
  return !!(parentHassAuth() || haSessionTokens());
}

export class HomeAssistantSource extends EventTarget {
  constructor(store) {
    super();
    this.store = store;
    this.ws = null;
    this.status = 'idle';
    this.error = '';
    this.retry = 0;
    this.map = new Map();
  }

  get config() {
    return this.store.sources.ha || {};
  }

  setStatus(status, error = '') {
    this.status = status;
    this.error = error;
    this.dispatchEvent(new Event('status'));
  }

  /** A current access token from HA's own login, refreshing it if it has expired. */
  async _sessionAccessToken() {
    const auth = parentHassAuth();
    if (auth) {
      if (auth.expired) await auth.refreshAccessToken();
      if (auth.accessToken) return auth.accessToken;
    }
    const t = haSessionTokens();
    if (!t) return null;
    if (t.access_token && t.expires && t.expires - Date.now() > 60_000) return t.access_token;
    const base = (t.hassUrl || location.origin).replace(/\/$/, '');
    const res = await fetch(`${base}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: t.clientId, refresh_token: t.refresh_token }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const next = { ...t, access_token: j.access_token, expires_in: j.expires_in, expires: Date.now() + j.expires_in * 1000 };
    try { localStorage.setItem('hassTokens', JSON.stringify(next)); } catch { /* ignore */ }
    return next.access_token;
  }

  async connect() {
    this.disconnect(false);
    let { url, token } = this.config;
    this.usingSession = false;
    if (!token) {
      // No pasted token: fall back to the Home Assistant login this browser already has.
      try { token = await this._sessionAccessToken(); } catch { token = null; }
      if (token) {
        url = url || location.origin;
        this.usingSession = true;
      }
    }
    if (!url || !token) return this.setStatus('idle');
    let wsUrl;
    try {
      const u = new URL(url, location.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.pathname = u.pathname.replace(/\/$/, '') + '/api/websocket';
      wsUrl = u.toString();
    } catch {
      return this.setStatus('error', 'Invalid Home Assistant URL');
    }
    if (location.protocol === 'https:' && wsUrl.startsWith('ws:')) {
      return this.setStatus('error', 'This page is HTTPS but Home Assistant is HTTP — browsers block that. Serve the app from Home Assistant (/local) or use an HTTPS HA URL.');
    }
    this.setStatus('connecting');
    let nextId = 1;
    const pending = new Map();
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    const call = (msg) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, ...msg }));
      });

    ws.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      } else if (msg.type === 'auth_invalid') {
        ws._closed = true;
        this.setStatus('error', 'Home Assistant rejected the access token');
        ws.close();
      } else if (msg.type === 'auth_ok') {
        this.retry = 0;
        try {
          await this._bootstrap(call);
          this.setStatus('connected');
        } catch (err) {
          this.setStatus('error', String(err?.message || err));
        }
      } else if (msg.type === 'result') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          msg.success ? p.resolve(msg.result) : p.reject(new Error(msg.error?.message || 'HA error'));
        }
      } else if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
        const { entity_id, new_state } = msg.event.data;
        if (this.map.has(entity_id)) this._apply(entity_id, new_state);
        else if (this._isCandidate(entity_id)) this._refreshSoon(call);
      }
    };
    ws.onclose = () => {
      for (const d of this.store.devices.values()) if (d.source === 'ha') d.online = false;
      this.store.emit();
      if (ws._closed || this.ws !== ws) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.setStatus('reconnecting', `Connection lost — retrying in ${Math.round(delay / 1000)} s`);
      this.timer = setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {
      if (this.status === 'connecting') this.setStatus('error', 'Could not reach Home Assistant at that URL');
    };
  }

  _isCandidate(entityId) {
    return (this.config.extraEntities || []).includes(entityId);
  }

  _refreshSoon(call) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this._bootstrap(call).catch(() => {}), 2000);
  }

  async _bootstrap(call) {
    const [entities, devices, states] = await Promise.all([
      call({ type: 'config/entity_registry/list' }),
      call({ type: 'config/device_registry/list' }),
      call({ type: 'get_states' }),
    ]);
    const byId = Object.fromEntries(states.map((s) => [s.entity_id, s]));
    const { devices: devs, map } = classifyEntities(entities, devices, byId, {
      platforms: this.config.platforms,
      extraEntities: this.config.extraEntities,
    });
    this.map = map;
    for (const d of devs) this.store.upsertDevice({ ...d, online: true });
    for (const id of map.keys()) this._apply(id, byId[id]);
    this._backfill(call, map, byId).catch(() => { /* graph just starts from now */ });
    if (!this.subscribed) {
      await call({ type: 'subscribe_events', event_type: 'state_changed' });
      this.subscribed = true;
    }
    this.entityCount = [...map.values()].filter((m) => m.role === 'temp').length;
  }

  /** Load the last 12 h of readings from Home Assistant's recorder into the graph. */
  async _backfill(call, map, byId) {
    const ids = [...map].filter(([, m]) => m.role === 'temp').map(([id]) => id);
    if (!ids.length) return;
    const res = await call({
      type: 'history/history_during_period',
      start_time: new Date(Math.max(Date.now() - 12 * 3600_000, this.store.prefs.cookStart || 0)).toISOString(),
      entity_ids: ids,
      minimal_response: true,
      no_attributes: true,
      significant_changes_only: false,
    });
    for (const id of ids) {
      const unit = byId[id]?.attributes?.unit_of_measurement;
      const pts = historyPoints(res?.[id], unit);
      this.store.mergeHistory(`ha:${id}`, pts);
    }
  }

  _apply(entityId, state) {
    const m = this.map.get(entityId);
    if (!m) return;
    const ts = state?.last_updated ? Date.parse(state.last_updated) : Date.now();
    if (m.role === 'status') {
      const dev = this.store.devices.get(m.deviceId);
      this.store.upsertDevice({ id: m.deviceId, status: { ...(dev?.status || {}), [m.key]: state?.state ?? null } });
      return;
    }
    if (m.role === 'battery') {
      const n = Number(state?.state);
      this.store.upsertDevice({ id: m.deviceId, battery: Number.isFinite(n) ? n : null, online: true });
      return;
    }
    const tempC = haToC(state?.state, state?.attributes?.unit_of_measurement);
    this.store.updateChannel(`ha:${entityId}`, { deviceId: m.deviceId, kind: m.kind, name: m.name, base: m.base }, tempC, Math.min(ts, Date.now()));
  }

  disconnect(final = true) {
    clearTimeout(this.timer);
    this.subscribed = false;
    if (this.ws) {
      this.ws._closed = true;
      this.ws.close();
      this.ws = null;
    }
    if (final) this.setStatus('idle');
  }
}
