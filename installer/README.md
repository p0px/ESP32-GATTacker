# ESP32-GATTacker installer

This static site installs the ESP32-S3 firmware and the optional Official or
Unleashed Flipper Zero app. It uses the published ESP32 firmware v1.1.2 and
Flipper app v0.0.1. Wi-Fi setup uses the board's existing web UI.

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
After flashing, connect to its default `ESP_WIFI` hotspot with password
`gattattack`, then visit `http://1.3.3.7/settings`. Select
**Join network + setup AP**, use **Find networks**, enter the network password,
and select **Save & apply**. The board's setup AP also works without a Flipper.

The Flipper installer uploads the selected `.fap` to
`/ext/apps/GPIO/ESP32-GATTacker.fap` over USB RPC. Insert the SD card and
close the app on the Flipper first. The installer reads the uploaded file back
and backs up an existing install to a `.bak` file on the SD card.

`public/releases.json` pins the release filenames and SHA-256 hashes.
`npm run build` creates a static build in `dist/`, verifies all three binaries,
and copies only those binaries and their manifests. `npm test` checks the
Flipper USB upload, readback, and backup with a simulated device.

The **Publish installer** workflow deploys `dist/` to GitHub Pages after
installer changes land on `main`. It can also run manually. The repository's
Pages source is **GitHub Actions**. The site is available at
`https://p0px.github.io/ESP32-GATTacker/`.
