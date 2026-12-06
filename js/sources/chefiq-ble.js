// Direct Chef iQ probe reading via Web Bluetooth (no Home Assistant needed).
//
// Chef iQ probes broadcast their readings in BLE advertisements, so we never
// connect to them — the official Chef iQ app can stay connected at the same
// time. This needs `BluetoothDevice.watchAdvertisements()`, which Chrome only
// exposes with chrome://flags/#enable-experimental-web-platform-features
// turned on (Android, ChromeOS, macOS, Windows, Linux). iOS browsers have no
// Web Bluetooth at all; use the Home Assistant source there.

import { CHEFIQ_COMPANY_ID, decodeChefIq } from './chefiq-decoder.js';
import { KIND } from '../store.js';

export function chefIqBleSupport() {
  if (!('bluetooth' in navigator)) return { ok: false, reason: 'This browser has no Web Bluetooth (iPhone/iPad browsers and Firefox do not support it). Use Chrome on Android/desktop, or the Home Assistant source.' };
  if (typeof BluetoothDevice === 'undefined' || !('watchAdvertisements' in BluetoothDevice.prototype)) {
    return { ok: false, reason: 'Chrome needs chrome://flags/#enable-experimental-web-platform-features enabled to read Chef iQ broadcasts.' };
  }
  return { ok: true };
}

export class ChefIqBleSource extends EventTarget {
  constructor(store) {
    super();
    this.store = store;
    this.devices = new Map();
    this.status = 'idle';
    this.error = '';
  }

  setStatus(status, error = '') {
    this.status = status;
    this.error = error;
    this.dispatchEvent(new Event('status'));
  }

  async addProbe() {
    const support = chefIqBleSupport();
    if (!support.ok) {
      this.setStatus('error', support.reason);
      return;
    }
    let device;
    try {
      device = await navigator.bluetooth.requestDevice({
        filters: [
          { manufacturerData: [{ companyIdentifier: CHEFIQ_COMPANY_ID }] },
          { namePrefix: 'CQ' },
        ],
        optionalManufacturerData: [CHEFIQ_COMPANY_ID],
      });
    } catch (err) {
      if (err?.name !== 'NotFoundError') this.setStatus('error', String(err.message || err));
      return; // NotFoundError = user cancelled the chooser
    }
    await this._watch(device);
  }

  /** Re-attach to probes the user granted earlier (Chrome remembers them). */
  async restore() {
    if (!chefIqBleSupport().ok || !navigator.bluetooth.getDevices) return;
    try {
      for (const d of await navigator.bluetooth.getDevices()) await this._watch(d);
    } catch {
      /* permission store unavailable */
    }
  }

  async _watch(device) {
    if (this.devices.has(device.id)) return;
    const deviceId = `ble:${device.id}`;
    const short = device.id.slice(-4).toUpperCase();
    const state = { device, name: device.name || `Chef iQ ${short}` };
    this.devices.set(device.id, state);
    this.store.upsertDevice({ id: deviceId, source: 'ble', brand: 'chefiq', name: state.name, model: device.name || 'CQ60', online: false });

    device.addEventListener('advertisementreceived', (ev) => {
      const dv = ev.manufacturerData?.get(CHEFIQ_COMPANY_ID);
      if (!dv) return;
      const pkt = decodeChefIq(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      if (!pkt) return;
      const patch = { id: deviceId, online: true, rssi: ev.rssi ?? null };
      if (pkt.battery != null) patch.battery = pkt.battery;
      if (pkt.type === 'name' && pkt.name) patch.name = pkt.name;
      this.store.upsertDevice(patch);
      if (pkt.type === 'temperature') {
        const now = Date.now();
        this.store.updateChannel(`${deviceId}:food`, { deviceId, kind: KIND.FOOD, name: 'Internal' }, pkt.foodC, now);
        this.store.updateChannel(`${deviceId}:ambient`, { deviceId, kind: KIND.AMBIENT, name: 'Ambient' }, pkt.ambientC, now);
        pkt.tipsC.forEach((c, i) =>
          this.store.updateChannel(`${deviceId}:tip${i + 1}`, { deviceId, kind: KIND.TIP, name: `Sensor ${i + 1}` }, c, now),
        );
      }
    });
    try {
      await device.watchAdvertisements();
      this.setStatus('connected');
    } catch (err) {
      this.setStatus('error', `Could not listen to ${state.name}: ${err.message || err}`);
    }
  }

  forgetAll() {
    for (const { device } of this.devices.values()) {
      try {
        device.forget?.();
      } catch {
        /* ignore */
      }
    }
    this.devices.clear();
    this.store.removeSourceData('ble');
    this.setStatus('idle');
  }
}
