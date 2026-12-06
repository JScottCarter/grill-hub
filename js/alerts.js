// Alerts: food reaching target (plus a heads-up 5°F / ~3°C before), grill or
// ambient leaving its range, and a device going silent. Each condition fires
// once and re-arms only after it clears, so a reading hovering at the line
// does not alarm repeatedly.

import { KIND } from './store.js';
import { fmtTemp } from './units.js';

const APPROACH_C = 2.8; // ≈ 5°F
const HYSTERESIS_C = 1.5;
const STALE_MS = 90_000;

/** Pure evaluation — returns the alerts that should fire now and updates `armed`. */
export function evaluate(store, armed, now = Date.now()) {
  const fired = [];
  const unit = store.prefs.unit;
  const once = (key, active, clear, alert) => {
    if (active && !armed.has(key)) {
      armed.add(key);
      fired.push({ key, ...alert });
    } else if (clear && armed.has(key)) armed.delete(key);
  };

  for (const ch of store.channels.values()) {
    const set = store.settingsFor(ch.id);
    if (set.hidden || ch.tempC == null) continue;
    const dev = store.devices.get(ch.deviceId);
    const label = `${set.alias || ch.name}${dev ? ` · ${dev.name}` : ''}`;
    const t = ch.tempC;
    if (ch.kind === KIND.FOOD && set.target != null) {
      once(`${ch.id}:approach`, t >= set.target - APPROACH_C && t < set.target, t < set.target - APPROACH_C - HYSTERESIS_C, {
        level: 'info',
        title: `${label} almost ready`,
        body: `${fmtTemp(t, unit)}${unit} — target ${fmtTemp(set.target, unit)}${unit}`,
      });
      once(`${ch.id}:done`, t >= set.target, t < set.target - HYSTERESIS_C, {
        level: 'done',
        title: `${label} hit target`,
        body: `${fmtTemp(t, unit)}${unit} (target ${fmtTemp(set.target, unit)}${unit}). Pull it and rest.`,
      });
    }
    if (ch.kind === KIND.AMBIENT) {
      if (set.min != null)
        once(`${ch.id}:low`, t < set.min, t >= set.min + HYSTERESIS_C, {
          level: 'warn',
          title: `${label} running low`,
          body: `${fmtTemp(t, unit)}${unit} — below ${fmtTemp(set.min, unit)}${unit}`,
        });
      if (set.max != null)
        once(`${ch.id}:high`, t > set.max, t <= set.max - HYSTERESIS_C, {
          level: 'warn',
          title: `${label} running hot`,
          body: `${fmtTemp(t, unit)}${unit} — above ${fmtTemp(set.max, unit)}${unit}`,
        });
    }
  }
  for (const dev of store.devices.values()) {
    if (!dev.lastSeen || dev.source !== 'ble') continue; // HA only reports changes
    const stale = now - dev.lastSeen > STALE_MS;
    once(`${dev.id}:stale`, stale, !stale, {
      level: 'warn',
      title: `Lost signal: ${dev.name}`,
      body: 'No reading for over 90 seconds. Check range, batteries, or the bridge.',
    });
  }
  return fired;
}

export class Alerter {
  constructor(store, onAlert) {
    this.store = store;
    this.armed = new Set();
    this.onAlert = onAlert;
    this.primed = false;
  }

  check() {
    const fired = evaluate(this.store, this.armed);
    // The very first pass only records existing conditions (e.g. after a page
    // reload mid-cook) instead of re-alarming for all of them.
    if (!this.primed) {
      this.primed = true;
      return;
    }
    if (!this.store.prefs.alerts) return;
    for (const a of fired) this.fire(a);
  }

  /** Show, notify, sound and vibrate one alert {title, body, level}. */
  fire(a) {
    this.onAlert(a);
    this._notify(a);
    this._ring(a.level);
    // "Ready" is easy to miss outdoors: keep ringing every 8 s for up to 2 min, until a tap.
    if (a.level === 'done') {
      clearInterval(this.ringing);
      const until = Date.now() + 120_000;
      this.ringing = setInterval(() => (Date.now() > until ? this.stopRinging() : this._ring('done')), 8000);
    }
  }

  /** Any tap on the page acknowledges a ringing alarm. */
  stopRinging() {
    clearInterval(this.ringing);
    this.ringing = null;
  }

  _ring(level) {
    if (this.store.prefs.sound) this._beep(level);
    navigator.vibrate?.(level === 'done' ? [300, 150, 300, 150, 300] : [200, 100, 200]);
  }

  /** Phones only allow sound after a tap: call this from one so later alarms can beep. */
  unlockAudio() {
    try {
      this.ctx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { /* no audio */ }
  }

  /** Show, sound and vibrate a sample "done" alert. */
  test() {
    this.unlockAudio();
    this.onAlert({ title: 'Test alert', body: 'This is how "food is ready" looks and sounds. The real one repeats until you tap.', level: 'done' });
    this._ring('done');
  }

  async requestPermission() {
    if (!('Notification' in window)) return 'unsupported';
    if (Notification.permission === 'default') return Notification.requestPermission();
    return Notification.permission;
  }

  _notify(a) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const opts = { body: a.body, tag: a.key, icon: 'icon.svg', renotify: true };
    // Service-worker notifications also work when the tab is in the background on Android.
    navigator.serviceWorker?.ready
      .then((reg) => reg.showNotification(a.title, opts))
      .catch(() => {
        try {
          new Notification(a.title, opts);
        } catch {
          /* ignore */
        }
      });
  }

  _beep(level) {
    try {
      this.ctx ||= new (window.AudioContext || window.webkitAudioContext)();
      const ctx = this.ctx;
      const notes = level === 'done' ? [880, 1175, 1568] : level === 'warn' ? [440, 330] : [660];
      notes.forEach((f, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = f;
        o.type = 'sine';
        const t0 = ctx.currentTime + i * 0.22;
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(0.3, t0 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
        o.connect(g).connect(ctx.destination);
        o.start(t0);
        o.stop(t0 + 0.21);
      });
    } catch {
      /* audio blocked until the user interacts with the page */
    }
  }
}
