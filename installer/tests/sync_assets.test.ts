import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("normal packaging enforces committed hashes even when release metadata changes", async () => {
  const hash = (data: string) => createHash("sha256").update(data).digest("hex");
  for (const replaced of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "gattacker-pin-test-"));
    try {
      await mkdir(join(root, "scripts"));
      await mkdir(join(root, "public"));
      await mkdir(join(root, "dist"));
      await copyFile(new URL("../scripts/sync_assets.mjs", import.meta.url), join(root, "scripts/sync_assets.mjs"));
      const releases = {
        esp32: { version: "v1.0.0", file: "esp.bin", sha256: hash("firmware") },
        flipper: { version: "v1.0.0", builds: { app: { file: "app.fap", sha256: hash("reviewed app") } } },
      };
      const committed = JSON.stringify(releases);
      await writeFile(join(root, "public/releases.json"), committed);
      await writeFile(join(root, "public/manifest.json"), JSON.stringify({ version: "1.0.0",
        builds: [{ chipFamily: "ESP32-S3", parts: [{ path: "firmware/esp.bin", offset: 0 }] }] }));
      await writeFile(join(root, "network.mjs"), `
        globalThis.fetch = async url => {
          if (url.includes('/releases/tags/')) return Response.json({assets:[
            {name:'app.fap',digest:'sha256:${hash("replacement app")}'}]});
          return new Response(url.endsWith('esp.bin') ? 'firmware' : ${JSON.stringify(replaced ? "replacement app" : "reviewed app")});
        };
      `);
      const build = () => execFileSync(process.execPath,
        ["--import", pathToFileURL(join(root, "network.mjs")).href, join(root, "scripts/sync_assets.mjs"), "--dist"], { stdio: "pipe" });
      if (replaced) assert.throws(build, /checksum mismatch/);
      else {
        build();
        assert.equal(await readFile(join(root, "dist/firmware/app.fap"), "utf8"), "reviewed app");
        assert.equal(JSON.parse(await readFile(join(root, "dist/releases.json"), "utf8")).flipper.builds.app.sha256,
          releases.flipper.builds.app.sha256);
      }
      assert.equal(await readFile(join(root, "public/releases.json"), "utf8"), committed);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
