import { Store, KIND } from './store.js';
import { HomeAssistantSource, DEFAULT_PLATFORMS, canUseHaLogin, weberReason } from './sources/homeassistant.js';
import { ChefIqBleSource, chefIqBleSupport } from './sources/chefiq-ble.js';
import { DemoSource } from './sources/demo.js';
import { Alerter } from './alerts.js';
import { TempChart } from './chart.js';
import { estimate } from './analysis.js';
import { PRESETS, GRILL_PRESETS } from './presets.js';
import { fmtTemp, toDisplay, fromDisplay, fToC, fmtDuration } from './units.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Tiny DOM builder. Text is always set via textContent — never innerHTML —
 *  because names come from Home Assistant and Bluetooth broadcasts. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const PALETTE = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f59f00', '#0c8599', '#e03131', '#5f3dc4', '#66a80f', '#d6336c'];
const BRAND_LABEL = { weber: 'Weber Connect', chefiq: 'Chef iQ', other: 'Sensor' };
const SOURCE_LABEL = { ha: 'Home Assistant', ble: 'Chef iQ Bluetooth', demo: 'Demo' };

// Inside Home Assistant's sidebar the page already has a "Grill Hub" title bar.
try { if (window.self !== window.top) document.documentElement.classList.add('embedded'); } catch { /* ignore */ }

const store = new Store();
const ha = new HomeAssistantSource(store);
const ble = new ChefIqBleSource(store);
const demo = new DemoSource(store);
const chart = new TempChart($('#chart'));
const alerter = new Alerter(store, toast);
let chartWindow = Number(localStorage.getItem('grillhub.window') || 60);
const EXPANDED_KEY = 'grillhub.expanded';
const expanded = new Set((() => {
  try { return JSON.parse(localStorage.getItem(EXPANDED_KEY) || '[]'); } catch { return []; }
})());
function toggleExpanded(devId) {
  if (expanded.has(devId)) expanded.delete(devId);
  else expanded.add(devId);
  try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded])); } catch { /* ignore */ }
  render();
}

// ---------------------------------------------------------------- helpers
const unit = () => store.prefs.unit;
const label = (ch) => store.settingsFor(ch.id).alias || ch.name;
const visible = (ch) => {
  const s = store.settingsFor(ch.id);
  if (s.hidden) return false;
  if (ch.kind === KIND.DIAG) return !!store.prefs.showDiag;
  return true;
};

/** Each sensor keeps its colour for good, so lines never swap colours mid-cook. */
function colorFor(id) {
  const saved = store.channelSettings[id]?.color;
  if (saved) return saved;
  // First time: the colour it would get by position, unless another sensor already has it.
  const all = [...store.channels.values()];
  const main = all.filter((c) => c.kind === KIND.FOOD || c.kind === KIND.AMBIENT).map((c) => c.id).sort();
  const tips = all.filter((c) => c.kind === KIND.TIP).map((c) => c.id).sort();
  const i = Math.max(0, [...main, ...tips].indexOf(id));
  const used = new Set(Object.values(store.channelSettings).map((s) => s.color).filter(Boolean));
  const color = [...PALETTE.slice(i % PALETTE.length), ...PALETTE].find((c) => !used.has(c)) || PALETTE[i % PALETTE.length];
  // Saved without a change event: this runs while drawing.
  store.channelSettings[id] = { ...store.channelSettings[id], color };
  store.saveSettings();
  return color;
}

/** Probe-tip sensors are off the graph by default; food/ambient are on by default. */
const onChart = (c) => {
  const s = store.settingsFor(c.id);
  return c.kind === KIND.TIP ? !!s.chartShown : !s.chartHidden;
};
const setOnChart = (c, on) =>
  store.updateChannelSettings(c.id, c.kind === KIND.TIP ? { chartShown: on || null } : { chartHidden: on ? null : true });

function ago(ts) {
  if (!ts) return 'no data';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 10) return 'live';
  if (s < 90) return `${s}s ago`;
  return `${Math.round(s / 60)} min ago`;
}

/** Has a current temperature reading (not counting hardware sensors or setpoints). */
const live = (d) => [...store.channels.values()].some((c) => c.deviceId === d.id && c.tempC != null && c.kind !== KIND.DIAG && c.kind !== KIND.SETPOINT);

// ---------------------------------------------------------------- rendering
// Readings arrive every second or so. Redrawing the cards between finger-down and
// finger-up would replace the button being tapped and swallow the tap, so hold
// redraws while a pointer is down and catch up right after the click lands.
let pressing = false;
let renderPending = false;
let pressTimer = null;
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest?.('#devices, #legend, .topbar')) return;
  pressing = true;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(release, 3000); // never freeze if the release happens outside the page
}, true);
let lastTap = 0;
function release() {
  lastTap = Date.now();
  clearTimeout(pressTimer);
  if (!pressing) return;
  pressing = false;
  if (renderPending) setTimeout(render, 0); // after the click event has been dispatched
};
document.addEventListener('pointerup', release, true);
document.addEventListener('pointercancel', release, true);

function render() {
  if (pressing) { renderPending = true; return; }
  renderPending = false;
  const devices = [...store.devices.values()];
  $('#empty').hidden = devices.length > 0;
  $('#chartPanel').hidden = devices.length === 0;

  // What's cooking comes first: devices with live readings, then Weber, Chef iQ, others.
  const order = { weber: 0, chefiq: 1, other: 2 };
  // "Recently live" (a reading in the last 10 min) so a brief dropout doesn't make cards jump around.
  const active = (d) => live(d) || [...store.channels.values()].some((c) => c.deviceId === d.id && c.updatedAt > Date.now() - 600_000);
  devices.sort((a, b) => active(b) - active(a) || (order[a.brand] ?? 3) - (order[b.brand] ?? 3) || a.name.localeCompare(b.name));
  $('#devices').replaceChildren(...devices.map(renderDevice));

  renderPills();
  renderNextUp();
  renderChart();
  $$('.seg [data-unit]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.unit === unit())));
  $$('#windowSeg [data-win]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.win) === chartWindow)));
  $('#btnDemo').textContent = demo.timer ? 'Stop demo' : 'Start demo';
}

function renderDevice(dev) {
  const chans = [...store.channels.values()].filter((c) => c.deviceId === dev.id);
  const setpoint = chans.find((c) => c.kind === KIND.SETPOINT);
  const main = chans
    .filter((c) => (c.kind === KIND.FOOD || c.kind === KIND.AMBIENT || c.kind === KIND.DIAG) && visible(c))
    .sort((a, b) => (a.kind === KIND.AMBIENT ? -1 : 0) - (b.kind === KIND.AMBIENT ? -1 : 0) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const tips = chans
    .filter((c) => c.kind === KIND.TIP && visible(c))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  // Only Bluetooth broadcasts arrive on a steady beat. Home Assistant reports
  // changes only, so a steady reading is not a lost signal there.
  const stale = dev.source === 'ble' && dev.lastSeen && Date.now() - dev.lastSeen > 90_000;
  const offline = dev.online === false || stale;

  // Weber's cook mode while the grill is on, e.g. "Smoke Boost".
  const mode = dev.status?.mode;
  const showMode = mode && !['unknown', 'unavailable'].includes(mode) && !['idle', 'off'].includes(dev.status?.device);
  const meta = h('div', { class: 'device-meta' },
    showMode ? h('span', { class: 'mode' }, mode.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())) : null,
    dev.battery != null ? h('span', { title: 'Battery' }, `🔋 ${Math.round(dev.battery)}%`) : null,
    dev.rssi != null ? h('span', { title: 'Signal strength' }, `${dev.rssi} dBm`) : null,
    // "79 min ago" says nothing useful next to "Grill is off".
    asleep(dev, main) ? null : h('span', { class: offline ? 'offline' : '' }, offline ? `offline · ${ago(dev.lastSeen)}`
      // Home Assistant sends changes only: a connected device with a reading is live.
      : dev.source === 'ha' && ha.status === 'connected' && live(dev) ? 'live' : ago(dev.lastSeen)),
  );

  return h('article', { class: 'device', 'data-brand': dev.brand },
    h('div', { class: 'device-head' },
      h('span', { class: 'brand-tag' }, BRAND_LABEL[dev.brand] || 'Sensor'),
      h('h2', {}, dev.name),
      meta,
    ),
    // A grill that's switched off is one line, not a row of empty tiles.
    asleep(dev, main)
      ? h('p', { class: 'asleep' }, asleep(dev, main), ...(() => {
        // Still let people set the grill's alert range before lighting it.
        const grill = dev.brand === 'weber' && main.find((c) => c.kind === KIND.AMBIENT);
        return grill ? [' ', h('button', { type: 'button', class: 'linkish', onclick: () => openChannel(grill.id) }, 'Set grill alert range')] : [];
      })())
      : h('div', { class: 'tiles' }, main.length ? main.map((c) => renderTile(c, setpoint)) : h('p', { class: 'fine' }, 'Waiting for probe readings…')),
    tips.length && !(asleep(dev, main) && tips.every((t) => t.tempC == null)) ? renderTips(dev, tips) : null,
  );
}

/** Expandable list of the sensors along a multi-point probe, each with a graph toggle. */
function renderTips(dev, tips) {
  const open = expanded.has(dev.id);
  const u = unit();
  const shown = tips.filter(onChart).length;
  // The coldest point along the probe is the true centre of the meat: that's what doneness is about.
  const readings = tips.filter((t) => t.tempC != null);
  const coldest = readings.length > 1 ? readings.reduce((a, b) => (b.tempC < a.tempC ? b : a)) : null;
  const toggle = h('button', {
    type: 'button', class: 'tips-toggle', 'aria-expanded': String(open),
    onclick: () => toggleExpanded(dev.id),
  }, h('span', { class: 'chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
  `Probe sensors (${tips.length})`,
  !open && coldest ? h('span', { class: 'tips-cold' }, ` · coldest ${fmtTemp(coldest.tempC, u, 1)}`) : null,
  shown ? h('span', { class: 'tips-count' }, `${shown} on graph`) : null);
  if (!open) return h('div', { class: 'tips' }, toggle);

  const allOn = tips.every(onChart);
  return h('div', { class: 'tips open' },
    toggle,
    h('div', { class: 'tips-grid' },
      tips.map((t) => {
        const on = onChart(t);
        return h('button', {
          type: 'button', class: 'tip', 'aria-pressed': String(on),
          title: on ? 'Remove from cook graph' : 'Add to cook graph',
          onclick: () => setOnChart(t, !on),
        },
        h('span', { class: 'tip-name' }, h('span', { class: 'swatch', style: { background: colorFor(t.id) } }), label(t)),
        h('span', { class: `tip-temp${t.tempC == null ? ' na' : ''}` }, fmtTemp(t.tempC, u, 1),
          t === coldest ? h('span', { class: 'coldest', title: 'Coldest point: the centre of the meat' }, 'coldest') : null),
        h('span', { class: 'tip-graph' }, on ? '✓ On graph' : '+ Graph'));
      }),
    ),
    h('button', {
      type: 'button', class: 'btn ghost small',
      onclick: () => tips.forEach((t) => setOnChart(t, !allOn)),
    }, allOn ? 'Hide all from graph' : 'Show all on graph'),
  );
}

/** One-line message when a whole device has nothing to show, or null. */
function asleep(dev, main) {
  if (!main.length || main.some((c) => c.tempC != null)) return null;
  if (dev.brand === 'weber' && ['idle', 'off', 'shutting_down'].includes(dev.status?.device)) {
    return 'Grill is off — readings appear here when you fire it up.';
  }
  if (dev.brand === 'chefiq') return 'Probe is in its charger or out of range — readings appear when you take it out.';
  return null;
}

/** Say why a tile shows "--" instead of leaving people guessing. */
function missingReason(ch) {
  const dev = store.devices.get(ch.deviceId);
  if (dev?.brand === 'chefiq') return 'No signal — probe in its charger or out of range';
  if (dev?.brand === 'weber') return weberReason(dev.status, ch.kind, ch.base || ch.name);
  return 'No reading yet';
}

function renderTile(ch, setpoint) {
  const s = store.settingsFor(ch.id);
  const u = unit();
  const cls = ['tile'];
  if (ch.tempC == null) cls.push('quiet');
  let sub = [];
  let bar = null;

  const restLeft = s.restUntil ? s.restUntil - Date.now() : 0;
  if (ch.kind === KIND.FOOD && restLeft > 0) {
    // Resting after the cook: a countdown instead of targets (the meat is off the heat).
    cls.push('resting');
    const m = Math.ceil(restLeft / 60_000);
    sub.push(h('div', { class: 'tile-eta' }, 'Resting · ', h('strong', {}, m > 1 ? `${m} min left` : 'under a minute')));
    sub.push(h('span', { class: 'chip', role: 'button', onclick: (e) => { e.stopPropagation(); store.updateChannelSettings(ch.id, { restUntil: null }); } }, 'Stop rest'));
  } else if (ch.kind === KIND.FOOD) {
    if (s.target != null) {
      const est = estimate(ch.history, s.target);
      const start = ch.history[0]?.[1] ?? ch.tempC;
      const pct = ch.tempC == null ? 0 : Math.max(0, Math.min(1, (ch.tempC - start) / Math.max(0.1, s.target - start)));
      bar = h('div', { class: 'bar' }, h('i', { style: { width: `${(pct * 100).toFixed(1)}%` } }));
      sub.push(h('div', { class: 'tile-sub' }, 'Target ', h('strong', {}, `${fmtTemp(s.target, u)}${u}`), s.preset ? ` · ${s.preset}` : ''));
      let line;
      const near = ch.tempC != null && est.state !== 'done' && s.target - ch.tempC <= 5.5; // within ~10°F
      if (near) cls.push('near');
      if (est.state === 'done') {
        cls.push('done');
        line = 'Ready — pull and rest';
        sub.push(h('div', { class: 'tile-sub' }, h('strong', {}, line)));
        line = null;
        sub.push(h('span', {
          class: 'chip', role: 'button',
          onclick: (e) => { e.stopPropagation(); alerter.unlockAudio(); store.updateChannelSettings(ch.id, { restUntil: Date.now() + 10 * 60_000 }); },
        }, 'Start 10-min rest'));
      } else if (est.state === 'rising') {
        const at = new Date(Date.now() + est.minutes * 60_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        sub.push(h('div', { class: 'tile-eta' }, near ? 'Almost there · ' : 'Ready ~', h('strong', {}, near ? fmtDuration(est.minutes) : at)));
        line = `${near ? `~${at}` : fmtDuration(est.minutes)} · +${(u === 'F' ? est.slope * 1.8 : est.slope).toFixed(1)}°/min`;
      } else if (near) line = 'Almost there';
      else if (est.state === 'stalled') line = 'In the stall — holding steady';
      else if (est.state === 'falling') line = 'Temperature falling';
      else line = 'Estimating time…';
      if (line) sub.push(h('div', { class: 'tile-sub' }, line));
    } else {
      sub.push(h('span', { class: 'chip' }, '+ Set target'));
    }
  } else if (ch.kind === KIND.AMBIENT) {
    if (setpoint && setpoint.tempC != null) {
      sub.push(h('div', { class: 'tile-sub' }, 'Set ', h('strong', {}, `${fmtTemp(setpoint.tempC, u)}${u}`)));
      // Heating up: when will the grill reach its set temperature?
      if (ch.tempC != null && ch.tempC < setpoint.tempC - 3) {
        const est = estimate(ch.history, setpoint.tempC);
        if (est.state === 'rising') {
          const at = new Date(Date.now() + est.minutes * 60_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
          sub.unshift(h('div', { class: 'tile-eta' }, 'Preheating · ready ', h('strong', {}, `~${at}`)));
        }
      }
    }
    if (s.min != null || s.max != null) {
      if (ch.tempC != null && s.min != null && ch.tempC < s.min) cls.push('low');
      if (ch.tempC != null && s.max != null && ch.tempC > s.max) cls.push('high');
      sub.push(h('div', { class: 'tile-sub' }, `Range ${s.min != null ? fmtTemp(s.min, u) : '—'} – ${s.max != null ? fmtTemp(s.max, u) : '—'}`));
    } else sub.push(h('span', { class: 'chip' }, '+ Set alert range'));
  } else {
    sub.push(h('div', { class: 'tile-sub' }, 'Hardware sensor'));
  }
  if (ch.tempC == null) sub.unshift(h('div', { class: 'tile-why' }, missingReason(ch)));

  return h('button', { type: 'button', class: cls.join(' '), 'data-ch': ch.id, onclick: () => openChannel(ch.id), 'aria-label': `${label(ch)}: ${fmtTemp(ch.tempC, u)}${u}. Edit settings` },
    h('div', { class: 'tile-name' }, ch.kind !== KIND.DIAG ? h('span', { class: 'swatch', style: { background: colorFor(ch.id) } }) : null, label(ch)),
    h('div', { class: `tile-temp${ch.tempC == null ? ' na' : ''}` }, fmtTemp(ch.tempC, u, ch.tempC != null && Math.abs(toDisplay(ch.tempC, u)) < 100 ? 1 : 0)),
    sub,
    bar,
  );
}

/** The food that needs you soonest, pinned in the top bar so it's visible while scrolling. */
function renderNextUp() {
  const el = $('#nextUp');
  if (!el) return;
  const u = unit();
  const items = [];
  for (const ch of store.channels.values()) {
    if (ch.kind !== KIND.FOOD || !visible(ch)) continue;
    const s = store.settingsFor(ch.id);
    const restLeft = s.restUntil ? s.restUntil - Date.now() : 0;
    if (restLeft > 0) {
      items.push({ ch, rank: restLeft / 60_000, text: `${label(ch)} resting · ${Math.ceil(restLeft / 60_000)} min left` });
    } else if (s.target != null && ch.tempC != null) {
      const est = estimate(ch.history, s.target);
      const temps = `${fmtTemp(ch.tempC, u)} → ${fmtTemp(s.target, u)}`; // fmtTemp includes the °
      if (est.state === 'done') items.push({ ch, rank: -1, text: `${label(ch)} is ready — pull it`, done: true });
      else if (est.state === 'rising') {
        const at = new Date(Date.now() + est.minutes * 60_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        items.push({ ch, rank: est.minutes, text: `${label(ch)} ${temps} · ready ~${at}` });
      } else items.push({ ch, rank: 1e6, text: `${label(ch)} ${temps}${est.state === 'stalled' ? ' · in the stall' : ''}` });
    }
  }
  items.sort((a, b) => a.rank - b.rank);
  const first = items[0];
  el.hidden = !first;
  if (!first) return;
  el.textContent = first.text + (items.length > 1 ? `  +${items.length - 1} more` : '');
  el.setAttribute('aria-label', `Next up: ${first.text}. Show this probe`);
  el.classList.toggle('done', !!first.done);
  el.onclick = () => document.querySelector(`[data-ch="${CSS.escape(first.ch.id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderPills() {
  const pills = [];
  const add = (key, src) => {
    if (src.status === 'idle') return;
    // Inside Home Assistant a healthy connection goes without saying; only problems show.
    if (key === 'ha' && src.status === 'connected' && document.documentElement.classList.contains('embedded')) return;
    pills.push(h('span', { class: `pill ${src.status}`, title: src.error || '' }, `${SOURCE_LABEL[key]}${src.status === 'connected' ? '' : ` · ${src.status}`}`));
  };
  add('ha', ha);
  add('ble', ble);
  if (demo.timer) pills.push(h('span', { class: 'pill connected' }, 'Demo · 10× speed'));
  $('#sourcePills').replaceChildren(...pills);
}

function renderChart() {
  const all = [...store.channels.values()].filter((c) => visible(c));
  // Probe-tip sensors only join the legend once they've been added from their card.
  const chs = [
    ...all.filter((c) => c.kind === KIND.FOOD || c.kind === KIND.AMBIENT),
    ...all.filter((c) => c.kind === KIND.TIP && onChart(c)),
  ].filter((c) => c.history.length || c.tempC != null); // skip sensors that never reported (unplugged probes)
  const devName = (c) => store.devices.get(c.deviceId)?.name || '';
  $('#legend').replaceChildren(
    ...chs.map((c) => {
      const on = onChart(c);
      return h('button', {
        type: 'button', 'aria-pressed': String(on), title: `${devName(c)} — tap to ${on ? 'hide from' : 'show on'} the graph`,
        onclick: () => setOnChart(c, !on),
      }, h('span', { class: 'swatch', style: { background: colorFor(c.id) } }), label(c));
    }),
  );
  chart.windowMin = chartWindow;
  chart.draw({
    unit: unit(),
    series: chs
      .filter(onChart)
      .map((c) => ({
        name: label(c),
        color: colorFor(c.id),
        points: c.history,
        hold: store.devices.get(c.deviceId)?.source === 'ha',
        live: c.tempC != null,
        dashed: c.kind === KIND.AMBIENT,
        target: c.kind === KIND.FOOD ? store.settingsFor(c.id).target : undefined,
      })),
  });
}

// ---------------------------------------------------------------- toasts
function toast({ title, body, level = 'info' }) {
  const el = h('div', { class: `toast ${level}`, role: 'status', onclick: () => el.remove() }, h('strong', {}, title), body ? h('span', {}, body) : null);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), level === 'done' ? 20_000 : 8_000);
}

// ---------------------------------------------------------------- channel dialog
let editing = null;
function openChannel(id) {
  const ch = store.channels.get(id);
  if (!ch) return;
  editing = id;
  const s = store.settingsFor(id);
  const u = unit();
  const dev = store.devices.get(ch.deviceId);
  $('#chTitle').textContent = `${ch.name} · ${dev?.name ?? ''}`;
  $('#chAlias').value = s.alias || '';
  $('#chAlias').placeholder = ch.name;
  $$('#dlgChannel .u').forEach((e) => (e.textContent = `°${u}`));
  $('#chFood').hidden = ch.kind !== KIND.FOOD;
  $('#chAmbient').hidden = ch.kind !== KIND.AMBIENT;
  $('#chHidden').checked = !!s.hidden;

  pickedPreset = s.preset || null;
  pickedGroup = PRESETS.find((p) => p.label === pickedPreset)?.group || lastGroup || PRESETS[0].group;
  $('#chTarget').value = s.target != null ? Math.round(toDisplay(s.target, u)) : '';
  renderPresetPicker();
  updateUsda();

  $('#chMin').value = s.min != null ? Math.round(toDisplay(s.min, u)) : '';
  $('#chMax').value = s.max != null ? Math.round(toDisplay(s.max, u)) : '';
  // No range yet but the grill has a set temperature: suggest 15 °F under to 25 °F over it.
  const sp = [...store.channels.values()].find((c) => c.deviceId === ch.deviceId && c.kind === KIND.SETPOINT && c.tempC != null);
  if (ch.kind === KIND.AMBIENT && s.min == null && s.max == null && sp) {
    $('#chMin').value = Math.round(toDisplay(sp.tempC - 15 / 1.8, u));
    $('#chMax').value = Math.round(toDisplay(sp.tempC + 25 / 1.8, u));
  }
  renderRangePicker();
  $('#dlgChannel').showModal();
}

// One-tap doneness buttons, grouped by food, instead of a long dropdown.
let pickedPreset = null;
let pickedGroup = null;
let lastGroup = null;
const degrees = (f) => `${unit() === 'F' ? f : Math.round(fToC(f))}°`;
function renderPresetPicker() {
  const groups = [...new Set(PRESETS.map((p) => p.group))];
  $('#chGroups')?.replaceChildren(...groups.map((g) => h('button', {
    type: 'button', 'aria-pressed': String(g === pickedGroup),
    onclick: () => { pickedGroup = lastGroup = g; renderPresetPicker(); },
  }, g)));
  $('#chPresets')?.replaceChildren(...PRESETS.filter((p) => p.group === pickedGroup).map((p) => h('button', {
    type: 'button', class: 'preset', 'aria-pressed': String(p.label === pickedPreset),
    onclick: () => {
      pickedPreset = p.label;
      $('#chTarget').value = Math.round(toDisplay(fToC(p.f), unit()));
      renderPresetPicker();
      updateUsda();
    },
  }, h('span', { class: 'preset-name' }, p.label.replace(/^(Steak|Lamb) – /, '')), h('span', { class: 'preset-temp' }, degrees(p.f)))));
}
function renderRangePicker() {
  const u = unit();
  const curMin = fromDisplay($('#chMin').value, u);
  const curMax = fromDisplay($('#chMax').value, u);
  $('#chRanges')?.replaceChildren(...GRILL_PRESETS.map((p) => {
    const on = curMin != null && curMax != null && Math.abs(curMin - fToC(p.minF)) < 1 && Math.abs(curMax - fToC(p.maxF)) < 1;
    const [name, temps] = p.label.split(/ \((.*)\)/);
    return h('button', {
      type: 'button', class: 'preset', 'aria-pressed': String(on),
      onclick: () => {
        $('#chMin').value = Math.round(toDisplay(fToC(p.minF), u));
        $('#chMax').value = Math.round(toDisplay(fToC(p.maxF), u));
        renderRangePicker();
      },
    }, h('span', { class: 'preset-name' }, name), h('span', { class: 'preset-temp' }, u === 'F' ? temps : `${Math.round(fToC(p.minF))}–${Math.round(fToC(p.maxF))}°C`));
  }));
}

function updateUsda() {
  const p = PRESETS.find((x) => x.label === pickedPreset);
  const targetC = fromDisplay($('#chTarget').value, unit());
  const usdaF = p?.usda;
  const note = $('#chUsda');
  if (usdaF && targetC != null && targetC < fToC(usdaF) - 0.3) {
    note.hidden = false;
    note.textContent = `Below the USDA safe minimum for this food (${unit() === 'F' ? usdaF : fToC(usdaF).toFixed(0)}°${unit()}). Your call — just know it.`;
  } else note.hidden = true;
}

// Typing or nudging the number makes it a custom target unless it still matches the preset.
function targetEdited() {
  const p = PRESETS.find((x) => x.label === pickedPreset);
  if (p && Number($('#chTarget').value) !== Math.round(toDisplay(fToC(p.f), unit()))) {
    pickedPreset = null;
    renderPresetPicker();
  }
  updateUsda();
}
$('#chTarget').addEventListener('input', targetEdited);
$$('#dlgChannel [data-step]').forEach((b) => b.addEventListener('click', () => {
  const cur = Number($('#chTarget').value);
  const start = $('#chTarget').value === '' ? (unit() === 'F' ? 145 : 63) : cur;
  $('#chTarget').value = Math.round(start + Number(b.dataset.step));
  targetEdited();
}));
$('#chClearTarget')?.addEventListener('click', () => {
  $('#chTarget').value = '';
  pickedPreset = null;
  renderPresetPicker();
  updateUsda();
});
['#chMin', '#chMax'].forEach((s) => $(s).addEventListener('input', renderRangePicker));
$('#channelForm').addEventListener('submit', () => {
  if (!editing) return;
  const ch = store.channels.get(editing);
  const u = unit();
  const patch = { alias: $('#chAlias').value.trim() || null, hidden: $('#chHidden').checked || null };
  if (ch.kind === KIND.FOOD) {
    patch.target = fromDisplay($('#chTarget').value, u);
    patch.preset = patch.target != null ? pickedPreset : null;
  }
  if (ch.kind === KIND.AMBIENT) {
    patch.min = fromDisplay($('#chMin').value, u);
    patch.max = fromDisplay($('#chMax').value, u);
  }
  store.updateChannelSettings(editing, patch);
  editing = null;
});

// ---------------------------------------------------------------- settings dialog
function fillSettings() {
  const c = store.sources.ha || {};
  $('#haUrl').value = c.url || (location.protocol.startsWith('http') && location.pathname.includes('/local/') ? location.origin : '');
  $('#haToken').value = c.token || '';
  $('#haPlatforms').value = (c.platforms || DEFAULT_PLATFORMS).join(', ');
  $('#haExtra').value = (c.extraEntities || []).join('\n');
  $('#prefAlerts').checked = !!store.prefs.alerts;
  $('#prefSound').checked = !!store.prefs.sound;
  $('#prefWake').checked = !!store.prefs.wakeLock;
  $('#prefDiag').checked = !!store.prefs.showDiag;
  renderSourceStatus();
}

function renderSourceStatus() {
  const set = (el, src, idleText) => {
    el.className = `status ${src.status}`;
    el.textContent = src.error || ({ idle: idleText, connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…' }[src.status] ?? src.status);
  };
  set($('#haStatus'), ha, 'Not connected');
  if (ha.status === 'connected') $('#haStatus').textContent = `Connected${ha.usingSession ? ' with your Home Assistant login' : ''} — ${ha.entityCount ?? 0} sensors found${ha.entityCount ? '' : '. Is the Chef iQ / Weber Connect integration installed?'}`;
  const sup = chefIqBleSupport();
  set($('#bleStatus'), ble, sup.ok ? `${ble.devices.size} probe(s) listening` : sup.reason);
  // Nothing to do there when this browser can't use Bluetooth and Home Assistant already brings the probes.
  const fsBle = $('#fsBle');
  if (fsBle) fsBle.hidden = !sup.ok && ha.status === 'connected';
  $('#fsHa').classList.toggle('via-login', ha.status === 'connected' && !!ha.usingSession);
  // Browsers only allow notifications and keep-screen-on on https addresses.
  const secure = window.isSecureContext;
  const n = !secure ? 'insecure' : 'Notification' in window ? Notification.permission : 'unsupported';
  $('#notifStatus').textContent = {
    granted: 'Notifications allowed',
    denied: 'Notifications blocked in browser settings',
    default: 'Notifications not yet allowed',
    unsupported: 'This browser has no notifications (on iPhone, add to Home Screen first)',
    insecure: 'On-screen alerts and sound work here. Lock-screen notifications need an https address, so the button is off.',
  }[n];
  $('[data-action="notif"]').disabled = !secure;
  $('#prefWake').disabled = !secure || !('wakeLock' in navigator);
  $('#prefWake').closest('label').title = $('#prefWake').disabled ? 'Needs an https address — set your phone’s auto-lock longer while cooking instead' : '';
}

// Big numbers: glanceable from across the yard. Remembered per device.
function setBig(on) {
  document.documentElement.classList.toggle('big', on);
  $('#btnBig')?.setAttribute('aria-pressed', String(on));
  try { localStorage.setItem('grillhub.big', on ? '1' : ''); } catch { /* ignore */ }
  requestAnimationFrame(render);
}
$('#btnBig')?.addEventListener('click', () => setBig(!document.documentElement.classList.contains('big')));
try { if (localStorage.getItem('grillhub.big')) setBig(true); } catch { /* ignore */ }

$('#btnSettings').addEventListener('click', () => {
  fillSettings();
  $('#dlgSettings').showModal();
});
$$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
$$('dialog').forEach((d) => d.addEventListener('click', (e) => e.target === d && d.close())); // backdrop click

$('#prefAlerts').addEventListener('change', (e) => store.setPref('alerts', e.target.checked));
$('#prefSound').addEventListener('change', (e) => store.setPref('sound', e.target.checked));
$('#prefDiag').addEventListener('change', (e) => store.setPref('showDiag', e.target.checked));
$('#prefWake').addEventListener('change', (e) => {
  store.setPref('wakeLock', e.target.checked);
  syncWakeLock();
});

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action],[data-open],[data-unit],[data-win]');
  if (!btn) return;
  if (btn.dataset.unit) return store.setPref('unit', btn.dataset.unit);
  if (btn.dataset.win != null) {
    chartWindow = Number(btn.dataset.win);
    try { localStorage.setItem('grillhub.window', String(chartWindow)); } catch { /* ignore */ }
    return render();
  }
  if (btn.dataset.open === 'ha') {
    fillSettings();
    $('#dlgSettings').showModal();
    return $('#haUrl').focus();
  }
  switch (btn.dataset.action) {
    case 'ha-connect': {
      const platforms = $('#haPlatforms').value.split(',').map((s) => s.trim()).filter(Boolean);
      store.sources.ha = {
        url: $('#haUrl').value.trim(),
        token: $('#haToken').value.trim(),
        platforms: platforms.length ? platforms : DEFAULT_PLATFORMS,
        extraEntities: $('#haExtra').value.split(/\s+/).map((s) => s.trim()).filter(Boolean),
        enabled: true,
      };
      store.saveSettings();
      ha.connect();
      break;
    }
    case 'ha-disconnect':
      store.sources.ha = { ...(store.sources.ha || {}), enabled: false };
      store.saveSettings();
      ha.disconnect();
      store.removeSourceData('ha');
      break;
    case 'ble-add':
      await ble.addProbe();
      break;
    case 'ble-forget':
      ble.forgetAll();
      break;
    case 'demo':
      if (demo.timer) demo.stop();
      else demo.start();
      store.sources.demo = !!demo.timer;
      store.saveSettings();
      $('#dlgSettings').close();
      break;
    case 'notif':
      await alerter.requestPermission();
      break;
    case 'test-alert':
      alerter.test();
      break;
    case 'csv': {
      const blob = new Blob([store.toCSV()], { type: 'text/csv' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `grill-cook-${new Date().toISOString().slice(0, 16).replace(':', '')}.csv` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      break;
    }
    case 'clear':
      if (confirm('Clear the graph history for this cook?')) store.clearHistory();
      break;
  }
  renderSourceStatus();
  render();
});

// ---------------------------------------------------------------- wake lock
let wakeLock = null;
async function syncWakeLock() {
  try {
    if (store.prefs.wakeLock && document.visibilityState === 'visible' && 'wakeLock' in navigator) {
      if (!wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => (wakeLock = null));
      }
    } else if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* denied (battery saver, etc.) */
  }
}
document.addEventListener('visibilitychange', () => { syncWakeLock(); if (!document.hidden) render(); });

// ---------------------------------------------------------------- wiring
// Home Assistant streams many small updates; redrawing at most twice a second still
// looks live and saves the phone's battery.
let lastRender = 0;
let renderTimer = null;
store.addEventListener('change', () => {
  alerter.check();
  // Right after a tap the change is the user's own: show it at once.
  const wait = Date.now() - lastTap < 1000 ? 0 : 500 - (Date.now() - lastRender);
  if (wait <= 0) { lastRender = Date.now(); render(); return; }
  if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; lastRender = Date.now(); render(); }, wait);
});
for (const src of [ha, ble]) src.addEventListener('status', () => {
  renderPills();
  if ($('#dlgSettings').open) renderSourceStatus();
  if (src.status === 'error' && !$('#dlgSettings').open) toast({ title: `${SOURCE_LABEL[src === ha ? 'ha' : 'ble']} problem`, body: src.error, level: 'warn' });
});
setInterval(() => {
  // Refresh "x s ago", stale state and the graph's moving time axis, but skip the
  // drawing while the page is hidden (phone locked, other tab) to save battery.
  if (!document.hidden) render();
  alerter.check();
  // Rest timers that just ran out.
  for (const [id, s] of Object.entries(store.channelSettings)) {
    if (s.restUntil && s.restUntil <= Date.now()) {
      const ch = store.channels.get(id);
      store.updateChannelSettings(id, { restUntil: null });
      if (ch) alerter.fire({ title: `${label(ch)} has rested`, body: 'Slice and serve.', level: 'done' });
    }
  }
}, 5000);

// Connect if set up, or automatically with the Home Assistant login this page
// already has (sidebar dashboard, HA phone app, or a saved browser login).
if (store.sources.ha?.enabled || canUseHaLogin()) ha.connect();
if (store.sources.demo) demo.start();
ble.restore();
syncWakeLock();
// Phones keep sound muted until the first tap; unlock it then so alarms can beep later.
document.addEventListener('pointerdown', () => alerter.unlockAudio(), { once: true });
document.addEventListener('pointerdown', () => alerter.stopRinging()); // any tap acknowledges a ringing alarm
render();
alerter.check(); // prime: record current conditions without alarming

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
