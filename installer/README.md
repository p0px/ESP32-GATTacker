# ESP32-GATTacker installer

This static site installs the ESP32-S3 firmware and optional Flipper companion
app. `public/releases.json` pins the published releases and file checksums.
The release metadata lists the exact firmware versions supported by each FAP;
the installer selects a matching family, release and compatible SDK API.

New companion releases support the latest six stable Official releases and six
stable Unleashed releases at build time. Other versions need a matching source
build. Compilation is checked for all targets; physical testing has used
Unleashed 094e.

```sh
npm ci
npm run dev
```

Open the local address in desktop Chrome, Edge or Brave. Web Serial requires
HTTPS or localhost. Download links are also available.

The ESP32 installer writes the merged image at offset `0x0`, overwriting saved
settings after confirmation. The Flipper installer copies the FAP to
`/ext/apps/GPIO/gattacker.fap`, reads it back to verify it, and backs up an existing
app. Close the app on the Flipper before installing.

After publishing both new tagged releases, refresh the pins using the actual
published files and checksums:

```sh
npm run sync-assets -- --update-releases --esp32-version v1.2.0 --flipper-version v0.1.0
npm test
npm run build
```

The update requires the companion release's `supported-firmware.json`, with six
builds per family. Missing files or mismatched checksums stop the update. Normal
builds use the pinned versions; they do not silently install a different release.
The Publish installer workflow deploys `dist/` to GitHub Pages after installer
changes land on main, or when run manually.
