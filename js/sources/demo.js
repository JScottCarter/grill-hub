// Simulated cook so the whole interface can be explored without hardware:
// a Weber Connect grill holding 250°F with two probes (brisket, pork butt)
// and a Chef iQ probe in a chicken. Runs at `speed`× real time.
// (Simulated physics only — not a model of any real product's behaviour.)

import { KIND } from '../store.js';
import { fToC } from '../units.js';

const STALL_C = 70; // evaporative stall centre (~158°F)

function step(tempC, ambientC, dtMin, k, stall) {
  // Newtonian heating towards pit temperature, minus an evaporative term
  // that peaks around the stall band for large cuts.
  const evap = stall * Math.exp(-(((tempC - STALL_C) / 6) ** 2));
  return tempC + dtMin * (k * (ambientC - tempC) - evap);
}

export class DemoSource {
  constructor(store, { speed = 10, backfillMin = 12 } = {}) {
    this.backfillMin = backfillMin;
    this.store = store;
    this.speed = speed;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    const s = this.store;
    s.removeSourceData('demo'); // drop a stale demo restored from a previous visit
    s.upsertDevice({ id: 'demo:weber', source: 'demo', brand: 'weber', name: 'Weber Searwood (demo)', model: 'Weber Connect', online: true, battery: null });
    s.upsertDevice({ id: 'demo:chefiq', source: 'demo', brand: 'chefiq', name: 'Chef iQ Probe 1 (demo)', model: 'CQ60', online: true, battery: 86 });
    this.sim = {
      setpoint: fToC(250),
      pit: fToC(70),
      brisket: fToC(42),
      butt: fToC(40),
      chicken: fToC(45),
    };
    // Sensible defaults the first time the demo runs.
    const defaults = {
      'demo:weber:probe1': { target: fToC(203), preset: 'Brisket (probe-tender)', alias: 'Brisket' },
      'demo:weber:probe2': { target: fToC(203), preset: 'Pork shoulder (pulled)', alias: 'Pork butt' },
      'demo:weber:grill': { min: fToC(225), max: fToC(275) },
      'demo:chefiq:food': { target: fToC(165), preset: 'Chicken / turkey breast', alias: 'Chicken' },
    };
    for (const [id, v] of Object.entries(defaults)) if (!s.channelSettings[id]) s.channelSettings[id] = v;
    // Pre-fill some history so the graph and time estimates have data at once.
    const now = Date.now();
    let t = now - this.backfillMin * 60_000;
    this.last = t;
    for (; t < now; t += 5_000) this._tick(t);
    this.timer = setInterval(() => this._tick(Date.now()), 1000);
  }

  _tick(now) {
    const dtMin = ((now - this.last) / 60_000) * this.speed;
    this.last = now;
    const m = this.sim;
    const noise = () => (Math.random() - 0.5) * 0.4;
    m.pit += dtMin * 0.35 * (m.setpoint - m.pit) + noise();
    m.brisket = step(m.brisket, m.pit, dtMin, 0.0040, 0.20);
    m.butt = step(m.butt, m.pit, dtMin, 0.0055, 0.16);
    m.chicken = step(m.chicken, m.pit - 5, dtMin, 0.006, 0.0);
    const s = this.store;
    s.updateChannel('demo:weber:grill', { deviceId: 'demo:weber', kind: KIND.AMBIENT, name: 'Grill' }, m.pit, now);
    s.updateChannel('demo:weber:setpoint', { deviceId: 'demo:weber', kind: KIND.SETPOINT, name: 'Set temp' }, m.setpoint, now);
    s.updateChannel('demo:weber:probe1', { deviceId: 'demo:weber', kind: KIND.FOOD, name: 'Probe 1' }, m.brisket + noise() * 0.2, now);
    s.updateChannel('demo:weber:probe2', { deviceId: 'demo:weber', kind: KIND.FOOD, name: 'Probe 2' }, m.butt + noise() * 0.2, now);
    s.updateChannel('demo:chefiq:food', { deviceId: 'demo:chefiq', kind: KIND.FOOD, name: 'Internal' }, m.chicken, now);
    s.updateChannel('demo:chefiq:ambient', { deviceId: 'demo:chefiq', kind: KIND.AMBIENT, name: 'Ambient' }, m.pit - 4 + noise(), now);
    s.upsertDevice({ id: 'demo:weber', online: true });
    s.upsertDevice({ id: 'demo:chefiq', online: true });
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.store.removeSourceData('demo');
  }
}
