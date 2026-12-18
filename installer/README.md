# ESP32-GATTacker installer

This static site installs the ESP32-S3 firmware and the optional Official or
Unleashed Flipper Zero app. It uses ESP32 firmware v1.1.3 and five Flipper app
v0.0.2 builds. Wi-Fi setup is available from the Flipper app or the
board's web UI.

The five Flipper builds use pinned SDKs: Official 1.4.3 (API 87) and 1.5.1
(API 88), plus Unleashed 089 (API 87), 090 (API 88), and 094 (API 88).
The installer reads the connected Flipper's firmware fork and release, then
selects the matching file before copying it. Other firmware releases need a
matching app build. An app built against Unleashed 090 rebooted an Unleashed
094e Flipper even though both reported API 88; the 094 build launched there.
The other pinned builds compile and pass symbol checks but have not been
tested on their respective hardware.

```powershell
cd C:\Users\intn\esp32-gattacker\installer
npm ci
npm run dev
```

Open the local address in desktop Chrome, Edge, or Brave. Web Serial requires
HTTPS or localhost. Download links remain available if the browser does not
support Web Serial.

The ESP32 flash uses the merged release image at offset `0x0`. This overwrites
saved Wi-Fi and other settings, so the page requires explicit confirmation.
For first use, connect the board to the Flipper and open
**Apps → GPIO → ESP32-GATTacker**. The app can connect the board to a Wi-Fi
network. Alternatively, connect to the board's default `ESP_WIFI` hotspot with password
`gattattack`, then visit `http://1.3.3.7/settings`. Select
**Join network + setup AP**, use **Find networks**, enter the network password,
and select **Save & apply**. The board's setup AP also works without a Flipper.

The Flipper installer uploads the selected `.fap` to
`/ext/apps/GPIO/gattacker.fap` over USB RPC. Insert the SD card and
close the app on the Flipper first. The installer reads the uploaded file back
and backs up an existing install to a `.bak` file on the SD card. It also moves
the previous `ESP32-GATTacker.fap` path to a hidden backup so the app appears once.

`public/releases.json` pins the release filenames and SHA-256 hashes.
`npm run build` creates a static build in `dist/`, verifies all six binaries,
and copies only those binaries and their manifests. `npm test` checks the
Flipper USB upload, readback, and backup with a simulated device.

The **Publish installer** workflow deploys `dist/` to GitHub Pages after
installer changes land on `main`. It can also run manually. The repository's
Pages source is **GitHub Actions**. The site is available at
`https://p0px.github.io/ESP32-GATTacker/`.
