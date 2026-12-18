import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const cache = new URL("public/firmware/", root);
const dist = process.argv.includes("--dist") ? new URL("dist/", root) : null;
const releases = JSON.parse(await readFile(new URL("public/releases.json", root), "utf8"));
const manifest = JSON.parse(await readFile(new URL("public/manifest.json", root), "utf8"));

// CI builds the FAPs on Linux, which can change their bytes from local builds.
// Use GitHub's release digests for the files actually published to users.
if (dist) {
  const version = releases.flipper.version;
  const url = `https://api.github.com/repos/p0px/ESP32-GATTacker-Flipper/releases/tags/${version}`;
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
  if (response.ok) {
    const release = await response.json();
    const published = new Map(release.assets.map((asset) => [asset.name, asset.digest]));
    for (const asset of Object.values(releases.flipper.builds)) {
      const digest = published.get(asset.file);
      if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
        throw new Error(`${asset.file}: missing GitHub release checksum`);
      }
      asset.sha256 = digest.slice(7);
    }
  } else if (response.status !== 404) {
    throw new Error(`Flipper release metadata: HTTP ${response.status}`);
  }
}

if (manifest.version !== releases.esp32.version.slice(1)) {
  throw new Error("ESP32 manifest and release versions differ");
}
const build = manifest.builds[0];
if (manifest.builds.length !== 1 || build.parts.length !== 1 || build.chipFamily !== "ESP32-S3" ||
  build.parts[0].path !== `firmware/${releases.esp32.file}` ||
  build.parts[0].offset !== 0) {
  throw new Error("ESP32 manifest does not match the pinned release image");
}

/** Return verified release bytes from the local cache or GitHub. */
async function readAsset(repository, version, asset) {
  const destination = new URL(asset.file, cache);
  try {
    const existing = await readFile(destination);
    if (digest(existing) === asset.sha256) {
      process.stdout.write(`Verified ${asset.file}\n`);
      return existing;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const url = `https://github.com/p0px/${repository}/releases/download/${version}/${asset.file}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${asset.file}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== asset.sha256) throw new Error(`${asset.file}: checksum mismatch`);
  await writeFile(destination, bytes);
  process.stdout.write(`Downloaded ${asset.file}\n`);
  return bytes;
}

/** Return a lowercase SHA-256 digest for release integrity checks. */
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

await mkdir(cache, { recursive: true });
if (dist) {
  await mkdir(new URL("firmware/", dist), { recursive: true });
  await copyFile(new URL("public/manifest.json", root), new URL("manifest.json", dist));
  await writeFile(new URL("releases.json", dist), JSON.stringify(releases, null, 2));
}

const assets = [
  ["ESP32-GATTacker", releases.esp32.version, releases.esp32],
  ...Object.values(releases.flipper.builds).map((asset) =>
    ["ESP32-GATTacker-Flipper", releases.flipper.version, asset]),
];
for (const [repository, version, asset] of assets) {
  const bytes = await readAsset(repository, version, asset);
  if (dist) await writeFile(new URL(`firmware/${asset.file}`, dist), bytes);
}
