// Chef iQ probe (CQ50 / CQ60) BLE advertisement decoder.
//
// Pure function, no browser APIs, so it can be unit-tested in Node.
// Port of the community parser `chefiq-ble` 1.1.1 (PyPI), which was verified
// against a live CQ60 on advertisement protocol 5.0.0. Layouts for protocol
// majors 2-4 are documented by that project but marked "not yet verified on
// hardware" there; they are carried over unchanged.
//
// Manufacturer data (company id 0x05CD) — note: Web Bluetooth strips the
// 2-byte company id, so `bytes` here is the payload *after* the id.
//   low nibble of byte 0  = packet type (0 name, 1 temperature, 3 status)
//   version               = major: byte1 >> 4, minor: byte1 & 0xF, patch: byte0 >> 4
// All 16-bit temperatures are signed little-endian tenths of a degree Celsius.

export const CHEFIQ_COMPANY_ID = 0x05cd;

export const PACKET_NAME = 0x0;
export const PACKET_TEMPERATURE = 0x1;
export const PACKET_STATUS = 0x3;

const MAX_PROBE_PAYLOAD_LEN = 18; // the iQ Sense hub uses a longer payload
const TEMP_MIN_C = -40;
const TEMP_MAX_C = 600;
const SENTINEL_MIN_RAW = 32000; // 0x7FFF observed when a ring has no reading

const LEGACY = { ambient: 12, food: 10, tips: [], battery: null, soc: 9 };
const LAYOUTS = {
  2: LEGACY,
  3: { ...LEGACY, battery: 8 },
  4: { ambient: 4, food: 6, tips: [8, 10, 12], battery: 2, soc: 3 },
  5: { ambient: 2, food: 4, tips: [6, 8, 10, 12], battery: null, soc: null },
};

function int16le(bytes, offset) {
  const v = bytes[offset] | (bytes[offset + 1] << 8);
  return v >= 0x8000 ? v - 0x10000 : v;
}

function isTempField(raw) {
  return raw >= SENTINEL_MIN_RAW || (raw / 10 >= TEMP_MIN_C && raw / 10 <= TEMP_MAX_C);
}

function tempOrNull(raw) {
  const c = raw / 10;
  return c >= TEMP_MIN_C && c <= TEMP_MAX_C ? c : null;
}

/**
 * Decode one Chef iQ manufacturer-data payload.
 * @param {Uint8Array|number[]} input payload after the 0x05CD company id
 * @returns {null | {type:'name'|'temperature'|'status', version:string, ...}}
 *   null when the payload is not a recognisable probe packet.
 */
export function decodeChefIq(input) {
  const b = input instanceof Uint8Array ? input : Uint8Array.from(input);
  if (b.length < 2 || b.length > MAX_PROBE_PAYLOAD_LEN) return null;

  const type = b[0] & 0x0f;
  const major = b[1] >> 4;
  const version = `${major}.${b[1] & 0x0f}.${b[0] >> 4}`;
  const layout = LAYOUTS[major];
  if (!layout) return null;

  if (type === PACKET_NAME) {
    if (b.length < 14) return null;
    let name = '';
    for (let i = 2; i < 14 && b[i] !== 0; i++) {
      if (b[i] < 0x20 || b[i] > 0x7e) return null;
      name += String.fromCharCode(b[i]);
    }
    return { type: 'name', version, name };
  }

  if (type === PACKET_TEMPERATURE) {
    const offsets = [layout.ambient, layout.food, ...layout.tips];
    const minLen = Math.max(...offsets) + 2;
    if (b.length < minLen) return null;
    if (!offsets.every((o) => isTempField(int16le(b, o)))) return null;
    const out = {
      type: 'temperature',
      version,
      ambientC: tempOrNull(int16le(b, layout.ambient)),
      foodC: tempOrNull(int16le(b, layout.food)),
      tipsC: layout.tips.map((o) => tempOrNull(int16le(b, o))),
    };
    if (layout.battery != null) out.battery = b[layout.battery];
    return out;
  }

  if (type === PACKET_STATUS && major >= 4) {
    if (major >= 5) {
      if (b.length < 10) return null;
      return { type: 'status', version, battery: b[8] };
    }
    if (b.length < 8) return null;
    return { type: 'status', version };
  }

  return null;
}
