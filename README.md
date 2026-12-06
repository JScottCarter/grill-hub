# Grill Hub: Weber Connect + Chef iQ in one dashboard

Grill Hub is a phone-friendly web app (PWA) that shows your **Weber Connect** grill and probe temperatures next to your **Chef iQ** wireless probes. Everything is on one screen, with one graph, one set of alarms and one CSV export.

| Feature | Details |
|---|---|
| Unified live view | One card per device (Weber hub/grill, each Chef iQ probe). Grill temperature appears with its setpoint, food probes appear with their targets. |
| Targets & presets | Tap a tile, pick the food, tap the doneness: one-tap buttons for 20 presets (beef, pork, poultry, lamb, seafood), −/+ to nudge, and a warning if a target is below the USDA safe minimum. Grill ranges are one tap too. |
| Time-to-done | A least-squares rate-of-rise over the last 10 min gives a clock time ("Ready ~3:45 PM"), minutes left and °/min, an "Almost there" state within 10 °F, and a preheat ETA for the grill. It also detects the BBQ **stall** (150–170 °F plateau). |
| Plain-words status | Empty readings say why: "Grill is off", "Probe not plugged in", "Probe in its charger", from Weber's own status sensors. A grill that's off folds to one line. |
| Big numbers | One tap makes temperatures huge, for reading from across the yard. |
| Next up | The top bar pins the food that needs you soonest ("Brisket 188° → 203° · ready ~3:45 PM", or "is ready — pull it"). Tap it to jump to that probe. |
| Rest timer | When food hits its target, tap **Start 10-min rest**; the tile counts down and alerts when it is time to slice. |
| Ready alarm | The "food is ready" alarm repeats every 8 s for up to 2 minutes until you tap the screen, so it is hard to miss outdoors. |
| Coldest point | On multi-sensor Chef iQ probes, the coldest sensor (the true centre of the meat) is tagged, and shown on the collapsed "Probe sensors" bar. |
| Steady taps | Home Assistant streams updates several times a second; the cards redraw at most twice a second and never while a finger is down, so taps always land. |
| Test alert | Settings → **Test alert** shows, sounds and vibrates a sample alert (and unlocks sound on phones, which stay silent until the first tap). |
| Alerts | "Almost ready" fires 5 °F before target, then "done". Grill low/high alerts use presets for low-and-slow, hot-and-fast, roast and sear. Lost-signal alerts cover Bluetooth probes. Alerts use sound, vibration and system notifications. Hysteresis prevents repeated alarms. |
| Graph | Every probe on one timeline, with 5 min / 30 min / 1 h / 3 h / 6 h / all windows, current values at the line ends, a hover or tap readout and dashed target lines. Opens with the last 12 h from Home Assistant's history, so every device sees the whole cook. Each sensor keeps its colour. Tap a legend name to hide it; hidden ones show as "+ name" to add back. |
| Session | History survives a page reload. You can export the cook to CSV. A "Keep screen on" option is available. Works offline once loaded. |
| °F / °C | Switch at any time. Readings are stored internally in °C. |
| Demo mode | A simulated cook (brisket, pork butt, chicken) so you can try the app without hardware. |

The app is **read-only**: it never changes a grill setpoint or sends any control command.

---

## Research summary: why the app is built this way

Neither Weber nor Chef iQ publishes an API, so this app relies on community reverse-engineering.

### Chef iQ (CQ60 / CQ50 probes)
- The probes **broadcast their readings openly** in Bluetooth LE advertisements under manufacturer ID `0x05CD`. Readings include internal (food), ambient, up to 4 tip sensors and battery. No connection or login is needed.
- Because nothing connects to the probe, **the official Chef iQ app keeps working at the same time.**
- The byte layout comes from the open-source [`chefiq-ble`](https://pypi.org/project/chefiq-ble/) parser, which was verified on a live CQ60 (protocol 5.0.0). Home Assistant ships an official [Chef iQ integration](https://home-assistant.io/integrations/chef_iq) built on the same approach.
- ⚠️ A [community report](https://community.home-assistant.io/t/chef-iq-smart-wireless-meat-thermometer/654248) says a firmware update changed the broadcast format once. If the app stops decoding after a probe firmware update, the decoder (`js/sources/chefiq-decoder.js`) needs updating.

### Weber Connect (Smart Grilling Hub, SmokeFire, Searwood, Genesis)
- Live telemetry over Bluetooth is **encrypted and authenticated**: a secure session is set up through Weber's cloud. A browser cannot simply read it.
- The community project [`weber-connect-unofficial`](https://github.com/ProspectOre/weber-connect-unofficial) (Home Assistant / HACS) solves this:
  - It pairs once. You press the hub's top button within 60 s while all four probe lights are lit.
  - It then exposes the probes, grill temperature and setpoint as sensors.
  - Its docs say the **official Weber app keeps working** alongside it.
- The project's compatibility status:
  - Smart Grilling Hub and SmokeFire EX4 Gen 2: **implemented**
  - Searwood: needs qualification
  - Genesis: partial
  - Pulse and the older iGrill line: not supported
- Discussion: [Home Assistant forum thread](https://community.home-assistant.io/t/weber-connect-smart-grilling-hub-integration/194199).

### The resulting architecture

```
 Weber hub/grill ──(BLE pairing + Weber cloud)──► Home Assistant ┐
                                                  (weber_connect) │  WebSocket
 Chef iQ probe ──(BLE broadcast)──► Home Assistant (chef_iq) ─────┼──────────► Grill Hub
             └──(BLE broadcast, Chrome only)──────────────────────┘             (this app)
```

Home Assistant is the recommended bridge because it handles both brands and works on **iPhone and Android**. Reading Chef iQ directly over Web Bluetooth is optional and works without Home Assistant on Chrome.

---

## Setup

### Option A: Home Assistant (recommended; Weber + Chef iQ, any phone)
1. **Bluetooth near the grill.** Home Assistant needs a Bluetooth adapter in range of the probes. An [ESPHome Bluetooth proxy](https://esphome.io/components/bluetooth_proxy.html) by the patio is the usual answer.
2. **Chef iQ:** go to *Settings → Devices & services → Add integration → Chef iQ*. Probes in range are discovered automatically.
3. **Weber Connect:**
   1. Install [HACS](https://hacs.xyz/).
   2. Add the custom repository `ProspectOre/weber-connect-unofficial`.
   3. Install it and restart Home Assistant.
   4. Add the *Weber Connect* integration and follow its pairing steps (close the Weber app first, then press the hub when prompted).
4. **Host the app on Home Assistant.** Copy this `grill-dashboard` folder to `/config/www/grill-dashboard/` (File Editor, Samba or SSH add-on).
5. **Add it to the sidebar:** *Settings → Dashboards → Add dashboard → Webpage*, URL `/local/grill-dashboard/index.html`, title *Grill Hub*, icon `mdi:grill`.
6. Open **Grill Hub** from the sidebar, in any browser or the Home Assistant phone app. It connects with the Home Assistant login you're already using: **no token needed**, and it loads the last 12 hours of readings from Home Assistant's history so the graph is complete on every device.

Opening `index.html` directly (outside the sidebar) also works without a token when that browser is signed in to Home Assistant with *Keep me logged in*. Otherwise, create a long-lived token (profile → *Security*) and paste it in Settings.

**Updates show up on the next visit.** Home Assistant tells browsers to keep `/local` files for 31 days, so `index.html` is a tiny launcher that never changes: it opens `app.html` with a fresh address, and `app.html` loads every script with a per-visit version. Don't edit `index.html`; edit `app.html`.

> Files in `/config/www` are served **without login**. That is fine here because the app contains no secrets: your token stays only in your browser's storage. Don't put other private files in that folder.

**Integration names:** the app reads entities from the `chef_iq` and `weber_connect` integrations by default. If your Weber integration uses a different domain, or you want another thermometer on the board, set it under *Settings → Advanced*. You can add an integration name or list individual `sensor.*` entities there.

### Option B: Chef iQ directly over Bluetooth (no Home Assistant)
- Requires **Chrome** on Android, Windows, macOS, Linux or ChromeOS.
- Enable `chrome://flags/#enable-experimental-web-platform-features`, because reading broadcasts (`watchAdvertisements`) is still behind that flag.
- The page must be served over **HTTPS** or from `localhost`.
- Tap **Add Chef iQ probe** and pick the probe.
- iPhone browsers do not support Web Bluetooth at all, so use Option A on iOS.

### Option C: Demo
Tap **Try the demo**. It runs at 10× speed.

### Run locally
```bash
python3 -m http.server 8080      # then open http://localhost:8080
npm test                          # unit tests (Node 18+)
```

---

## Reliable alerts when your phone is locked
Browsers pause background tabs, so in-app alerts are guaranteed only while the app is open. **Keep screen on** and browser notifications need an `https` address; over plain `http` they're greyed out in Settings, and on-screen alerts plus sound still work.

For alerts that reach your phone **even when it's locked**, also add a Home Assistant automation. Replace the entity IDs with yours:

```yaml
automation:
  - alias: "Brisket done"
    trigger:
      - platform: numeric_state
        entity_id: sensor.weber_connect_probe_1     # your Weber probe entity
        above: 202
    action:
      - service: notify.mobile_app_your_phone
        data:
          title: "Brisket is ready"
          message: "Probe 1 hit {{ states('sensor.weber_connect_probe_1') }}°F — pull and rest."
```

---

## Project layout
```
index.html                      launcher (never changes; defeats HA's 31-day cache)
app.html, css/app.css           UI shell and styles (light and dark)
js/app.js                       rendering, dialogs, wiring
js/store.js                     devices, channels, history, settings, CSV export
js/analysis.js                  rate of rise, ETA, stall detection
js/alerts.js                    target / range / lost-signal alerts
js/chart.js                     dependency-free canvas graph
js/presets.js                   doneness and grill-range presets (USDA minimums)
js/sources/homeassistant.js     HA WebSocket bridge + entity classification
js/sources/chefiq-ble.js        Web Bluetooth Chef iQ listener
js/sources/chefiq-decoder.js    Chef iQ advertisement decoder (pure, tested)
js/sources/demo.js              simulated cook
sw.js, manifest.webmanifest     offline support and installable app
test/core.test.js               unit tests
```

## License
Released under the [MIT License](LICENSE). The Chef iQ decoder is a port of [chefiq-ble](https://github.com/Invader444/chefiq-ble), also MIT; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Disclaimer
This is an independent project. It is not affiliated with or endorsed by Weber-Stephen Products LLC or CHEF iQ. Product names identify compatible hardware only. The Weber and Chef iQ protocols are community reverse-engineered, so manufacturer firmware updates can break them. Always confirm doneness with a reliable thermometer and follow food-safety guidance.
