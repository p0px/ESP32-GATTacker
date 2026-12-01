import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const cache = new URL("public/firmware/", root);
const dist = process.argv.includes("--dist") ? new URL("dist/", root) : null;
const releases = JSON.parse(await readFile(new URL("public/releases.json", root), "utf8"));
const manifest = JSON.parse(await readFile(new URL("public/manifest.json", root), "utf8"));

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
  for (const file of ["manifest.json", "releases.json"]) {
    await copyFile(new URL(`public/${file}`, root), new URL(file, dist));
  }
}

const assets = [
  ["ESP32-GATTacker", releases.esp32.version, releases.esp32],
  ["ESP32-GATTacker-Flipper", releases.flipper.version, releases.flipper.official],
  ["ESP32-GATTacker-Flipper", releases.flipper.version, releases.flipper.unleashed],
];
for (const [repository, version, asset] of assets) {
  const bytes = await readAsset(repository, version, asset);
  if (dist) await writeFile(new URL(`firmware/${asset.file}`, dist), bytes);
}
