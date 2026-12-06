import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeChefIq } from '../js/sources/chefiq-decoder.js';
import { classifyEntities, inferKind } from '../js/sources/homeassistant.js';
import { estimate, slopePerMin } from '../js/analysis.js';
import { evaluate } from '../js/alerts.js';
import { Store, KIND } from '../js/store.js';
import { haToC, fToC, cToF, fmtDuration } from '../js/units.js';

const le = (n) => { const v = n < 0 ? n + 0x10000 : n; return [v & 0xff, v >> 8]; };

test('Chef iQ v5 temperature packet decodes all fields', () => {
  // type 1, protocol 5.0.0: ambient 25.3, food 61.0, tips 62.5, 63.1, -5.0, sentinel
  const pkt = [0x01, 0x50, ...le(253), ...le(610), ...le(625), ...le(631), ...le(-50), 0xff, 0x7f, 0, 0];
  const d = decodeChefIq(pkt);
  assert.equal(d.type, 'temperature');
  assert.equal(d.version, '5.0.0');
  assert.equal(d.ambientC, 25.3);
  assert.equal(d.foodC, 61);
  assert.deepEqual(d.tipsC, [62.5, 63.1, -5, null]);
});

test('Chef iQ v5 status packet gives battery', () => {
  const d = decodeChefIq([0x03, 0x50, 1, 2, 3, 4, 5, 6, 87, 40]);
  assert.deepEqual(d, { type: 'status', version: '5.0.0', battery: 87 });
});

test('Chef iQ name packet', () => {
  const name = [...'Probe 1'].map((c) => c.charCodeAt(0));
  const d = decodeChefIq([0x00, 0x50, ...name, 0, 0, 0, 0, 0]);
  assert.equal(d.name, 'Probe 1');
});

test('Chef iQ v4 layout includes battery', () => {
  const pkt = [0x01, 0x40, 77, 35, ...le(240), ...le(500), ...le(510), ...le(520), ...le(530), 0, 0];
  const d = decodeChefIq(pkt);
  assert.equal(d.battery, 77);
  assert.equal(d.ambientC, 24);
  assert.equal(d.foodC, 50);
  assert.deepEqual(d.tipsC, [51, 52, 53]);
});

test('Chef iQ rejects unknown versions, implausible values and long hub payloads', () => {
  assert.equal(decodeChefIq([0x01, 0x90, ...le(250), ...le(250), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(decodeChefIq([0x01, 0x50, ...le(9000), ...le(250), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(decodeChefIq(new Array(22).fill(0x51)), null);
  assert.equal(decodeChefIq([0x01]), null);
});

test('inferKind maps typical entity names', () => {
  assert.equal(inferKind('Food temperature'), KIND.FOOD);
  assert.equal(inferKind('Ambient temperature'), KIND.AMBIENT);
  assert.equal(inferKind('Probe tip 2 temperature'), KIND.TIP);
  assert.equal(inferKind('SoC temperature'), KIND.DIAG);
  assert.equal(inferKind('Grill temperature'), KIND.AMBIENT);
  assert.equal(inferKind('Target cavity temperature'), KIND.SETPOINT);
  assert.equal(inferKind('Probe 3'), KIND.FOOD);
  assert.equal(inferKind('Case temperature'), KIND.DIAG);
});

test('classifyEntities groups by device and filters platforms', () => {
  const entities = [
    { entity_id: 'sensor.cq60_food', platform: 'chef_iq', device_id: 'd1', original_name: 'Food temperature' },
    { entity_id: 'sensor.cq60_amb', platform: 'chef_iq', device_id: 'd1', original_name: 'Ambient temperature' },
    { entity_id: 'sensor.cq60_batt', platform: 'chef_iq', device_id: 'd1', original_name: 'Battery' },
    { entity_id: 'sensor.weber_p1', platform: 'weber_connect', device_id: 'd2', original_name: 'Probe 1' },
    { entity_id: 'sensor.weber_off', platform: 'weber_connect', device_id: 'd2', original_name: 'Probe 2', disabled_by: 'user' },
    { entity_id: 'sensor.kitchen', platform: 'zha', device_id: 'd3', original_name: 'Kitchen temperature' },
  ];
  const devices = [{ id: 'd1', name: 'CQ60 AB12' }, { id: 'd2', name: 'Weber Hub', name_by_user: 'Backyard' }];
  const t = (v, u = '°C') => ({ state: v, attributes: { device_class: 'temperature', unit_of_measurement: u } });
  const states = {
    'sensor.cq60_food': t('55.2'),
    'sensor.cq60_amb': t('110'),
    'sensor.cq60_batt': { state: '80', attributes: { device_class: 'battery', unit_of_measurement: '%' } },
    'sensor.weber_p1': t('140', '°F'),
    'sensor.kitchen': t('21'),
  };
  const { devices: devs, map } = classifyEntities(entities, devices, states);
  assert.equal(devs.length, 2);
  assert.equal(devs.find((d) => d.id === 'ha:d2').name, 'Backyard');
  assert.equal(devs.find((d) => d.id === 'ha:d2').brand, 'weber');
  assert.equal(map.get('sensor.cq60_amb').kind, KIND.AMBIENT);
  assert.equal(map.get('sensor.cq60_batt').role, 'battery');
  assert.ok(!map.has('sensor.weber_off'));
  assert.ok(!map.has('sensor.kitchen'));
  const withExtra = classifyEntities(entities, devices, states, { extraEntities: ['sensor.kitchen'] });
  assert.ok(withExtra.map.has('sensor.kitchen'));
});

test('unit conversions', () => {
  assert.equal(haToC('212', '°F'), 100);
  assert.equal(haToC('unavailable', '°C'), null);
  assert.equal(haToC('20', '°C'), 20);
  assert.ok(Math.abs(cToF(fToC(203)) - 203) < 1e-9);
  assert.equal(fmtDuration(125), '2 h 5 min');
});

test('estimate: rising, stalled, done', () => {
  const now = 1_000_000_000;
  const rising = Array.from({ length: 61 }, (_, i) => [now - (60 - i) * 10_000, 40 + i * 0.05]); // 0.3 °C/min
  const est = estimate(rising, 52, now);
  assert.equal(est.state, 'rising');
  assert.ok(Math.abs(est.slope - 0.3) < 1e-6);
  assert.ok(Math.abs(est.minutes - (52 - 43) / 0.3) < 1e-3);
  const flat = rising.map(([t]) => [t, 70]);
  assert.equal(estimate(flat, 93, now).state, 'stalled');
  assert.equal(estimate(rising, 30, now).state, 'done');
  assert.equal(slopePerMin(rising.slice(-3), now), null);
});

test('alerts fire once and re-arm after clearing', () => {
  const store = new Store({ persist: false });
  store.upsertDevice({ id: 'd', name: 'Hub', source: 'demo' });
  store.updateChannelSettings('c', { target: 60 });
  store.updateChannelSettings('g', { min: 100, max: 140 });
  const armed = new Set();
  store.updateChannel('c', { deviceId: 'd', kind: KIND.FOOD, name: 'Probe 1' }, 50);
  store.updateChannel('g', { deviceId: 'd', kind: KIND.AMBIENT, name: 'Grill' }, 120);
  assert.deepEqual(evaluate(store, armed), []);
  store.updateChannel('c', {}, 58);
  assert.deepEqual(evaluate(store, armed).map((a) => a.key), ['c:approach']);
  store.updateChannel('c', {}, 60.5);
  store.updateChannel('g', {}, 150);
  assert.deepEqual(evaluate(store, armed).map((a) => a.key).sort(), ['c:done', 'g:high']);
  assert.deepEqual(evaluate(store, armed), []); // no repeats
  store.updateChannel('g', {}, 130);
  evaluate(store, armed);
  store.updateChannel('g', {}, 150);
  assert.deepEqual(evaluate(store, armed).map((a) => a.key), ['g:high']);
});

test('CSV export has header first and converts units', () => {
  const store = new Store({ persist: false });
  store.upsertDevice({ id: 'd', name: 'Hub, "A"' });
  store.updateChannel('c', { deviceId: 'd', kind: KIND.FOOD, name: 'P1' }, 100, Date.UTC(2026, 0, 1));
  const lines = store.toCSV('F').split('\n');
  assert.equal(lines[0], 'timestamp,device,channel,kind,temp_F');
  assert.equal(lines[1], '2026-01-01T00:00:00.000Z,"Hub, ""A""",P1,food,212.0');
});

test('time-axis step: 1-min labels on a 5-min window, coarser for long windows', async () => {
  const { timeStep } = await import('../js/chart.js');
  assert.equal(timeStep(5, 9), 1);
  assert.equal(timeStep(5, 2), 5);
  assert.equal(timeStep(60, 9), 10);
  assert.equal(timeStep(360, 9), 60);
  assert.equal(timeStep(10_000, 9), 480);
});

test('inferKind treats Chef iQ "Probe tip N temperature" as a probe-tip sensor', () => {
  for (let n = 1; n <= 4; n++) assert.equal(inferKind(`Probe tip ${n} temperature`), KIND.TIP);
});

test('haSessionTokens reads Home Assistant\'s own saved login, and ignores junk', async () => {
  const { haSessionTokens } = await import('../js/sources/homeassistant.js');
  const mem = (v) => ({ getItem: () => v });
  const saved = { access_token: 'a', refresh_token: 'r', clientId: 'http://homeassistant.local/', hassUrl: 'http://homeassistant.local', expires: 1 };
  assert.deepEqual(haSessionTokens(mem(JSON.stringify(saved))), saved);
  assert.equal(haSessionTokens(mem(null)), null);
  assert.equal(haSessionTokens(mem('not json')), null);
  assert.equal(haSessionTokens(mem(JSON.stringify({ access_token: 'a' }))), null); // no refresh token
  assert.equal(haSessionTokens(undefined), null);
});

test('parentHassAuth borrows the login of the Home Assistant page around Grill Hub', async () => {
  const { parentHassAuth } = await import('../js/sources/homeassistant.js');
  const auth = { accessToken: 'abc', expired: false };
  const parent = { document: { querySelector: (s) => (s === 'home-assistant' ? { hass: { auth } } : null) } };
  assert.equal(parentHassAuth({ parent }), auth);
  const top = {}; top.parent = top;
  assert.equal(parentHassAuth(top), null); // not embedded
  const crossOrigin = { parent: { get document() { throw new Error('blocked'); } } };
  assert.equal(parentHassAuth(crossOrigin), null);
  assert.equal(parentHassAuth(undefined), null);
});

test('renamed entities keep their kind (grill stays the grill, tips stay tips)', () => {
  const t = { state: '100', attributes: { device_class: 'temperature', unit_of_measurement: '°F' } };
  const entities = [
    { entity_id: 'sensor.g', platform: 'weber_connect', device_id: 'w', original_name: 'Grill temperature', name: 'Back Patio Grill' },
    { entity_id: 'sensor.t1', platform: 'chef_iq', device_id: 'c', original_name: 'Probe tip 1 temperature', name: 'Brisket Probe 1' },
  ];
  const { map } = classifyEntities(entities, [], { 'sensor.g': t, 'sensor.t1': t });
  assert.equal(map.get('sensor.g').kind, KIND.AMBIENT);
  assert.equal(map.get('sensor.g').name, 'Back Patio Grill');
  assert.equal(map.get('sensor.t1').kind, KIND.TIP);
  assert.equal(map.get('sensor.t1').name, 'Brisket Probe 1');
});

test('history backfill: HA rows become °C points and merge without duplicates', async () => {
  const { historyPoints } = await import('../js/sources/homeassistant.js');
  const now = Date.now();
  const rows = [{ s: '212', lu: (now - 60_000) / 1000 }, { s: 'unavailable', lu: (now - 50_000) / 1000 }, { s: '32', lu: (now - 30_000) / 1000 }];
  const pts = historyPoints(rows, '°F');
  assert.equal(pts.length, 2);
  assert.equal(pts[0][1], 100);
  assert.equal(pts[1][1], 0);

  const store = new Store({ persist: false });
  store.upsertDevice({ id: 'd', name: 'Hub' });
  store.updateChannel('c', { deviceId: 'd', kind: KIND.FOOD, name: 'P' }, 5, now);
  store.mergeHistory('c', [...pts, [now - 30_002, 1], [now - 13 * 3600_000, 9]]);
  assert.deepEqual(store.channels.get('c').history.map((p) => p[1]), [100, 0, 5]); // too-old dropped; near-duplicates keep the newer reading
});

test('holdIndex finds the value in force at a time', async () => {
  const { holdIndex } = await import('../js/chart.js');
  const pts = [[10, 1], [20, 2], [30, 3]];
  assert.equal(holdIndex(pts, 5), -1);
  assert.equal(holdIndex(pts, 10), 0);
  assert.equal(holdIndex(pts, 25), 1);
  assert.equal(holdIndex(pts, 99), 2);
});

test('shortName trims trailing "temperature"', async () => {
  const { shortName } = await import('../js/sources/homeassistant.js');
  assert.equal(shortName('Probe tip 1 temperature'), 'Probe tip 1');
  assert.equal(shortName('Grill Temp'), 'Grill');
  assert.equal(shortName('Temperature'), 'Temperature');
});

test('Weber status sensors explain empty tiles in plain words', async () => {
  const { statusKeyFor, weberReason } = await import('../js/sources/homeassistant.js');
  assert.equal(statusKeyFor('Device state'), 'device');
  assert.equal(statusKeyFor('Reading status'), 'reading');
  assert.equal(statusKeyFor('Probe 2 reading status'), 'Probe 2');
  assert.equal(statusKeyFor('Probe 2'), null);
  assert.equal(statusKeyFor('Cook mode'), 'mode');
  assert.equal(weberReason({ device: 'idle', reading: 'connection_lost' }, 'ambient'), 'Grill is off');
  assert.equal(weberReason({ device: 'active', 'Probe 1': 'no_reading' }, 'food', 'Probe 1'), 'Probe not plugged in');
  assert.equal(weberReason({ device: 'active', reading: 'reconnecting' }, 'ambient'), 'Lost touch with the grill — reconnecting');
  assert.equal(weberReason(undefined, 'food', 'Probe 1'), 'Probe not plugged in');
});

test('a cleared graph stays clear when older history is loaded', () => {
  const store = new Store({ persist: false });
  const now = Date.now();
  store.upsertDevice({ id: 'd', name: 'Hub' });
  store.updateChannel('c', { deviceId: 'd', kind: KIND.FOOD, name: 'P' }, 50, now);
  store.clearHistory();
  store.mergeHistory('c', [[now - 3600_000, 20], [now + 10_000, 51]]);
  assert.deepEqual(store.channels.get('c').history.map((p) => p[1]), [50, 51]);
});

test('a "ready" alarm keeps ringing until acknowledged', async () => {
  const { Alerter } = await import('../js/alerts.js');
  const store = new Store({ persist: false });
  const shown = [];
  const a = new Alerter(store, (x) => shown.push(x.title));
  a._beep = () => {};
  a._notify = () => {}; // no browser notifications in Node
  a.fire({ title: 'Brisket ready', level: 'done' });
  assert.deepEqual(shown, ['Brisket ready']);
  assert.ok(a.ringing);
  a.stopRinging();
  assert.equal(a.ringing, null);
  a.fire({ title: 'Grill low', level: 'warn' });
  assert.equal(a.ringing, null); // only "ready" repeats
});

test('Weber reasons cover waiting and a grill reported off', async () => {
  const { weberReason } = await import('../js/sources/homeassistant.js');
  assert.equal(weberReason({ device: 'active', 'Probe 2': 'waiting' }, 'food', 'Probe 2'), 'Waiting for a reading…');
  assert.equal(weberReason({ device: 'active', reading: 'device_off' }, 'ambient'), 'Grill is off');
  assert.equal(weberReason({ device: 'shutting_down' }, 'food', 'Probe 1'), 'Grill is off');
});
