import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const cache = new URL("public/firmware/", root);
const dist = process.argv.includes("--dist") ? new URL("dist/", root) : null;
const releases = JSON.parse(await readFile(new URL("public/releases.json", root), "utf8"));
const manifest = JSON.parse(await readFile(new URL("public/manifest.json", root), "utf8"));

const option = name => {
  const at = process.argv.indexOf(name);
  return at < 0 ? null : process.argv[at + 1];
};
async function releaseInfo(repository, version) {
  const response = await fetch(`https://api.github.com/repos/p0px/${repository}/releases/tags/${version}`,
    { headers: { Accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`${repository} ${version}: HTTP ${response.status}`);
  return response.json();
}
function publishedDigest(release, file) {
  const asset = release.assets.find(asset => asset.name === file);
  if (!/^sha256:[0-9a-f]{64}$/.test(asset?.digest || ""))
    throw new Error(`${file}: missing GitHub release checksum`);
  return asset.digest.slice(7);
}

// Run after both tagged releases exist. Never invent hashes for unpublished files.
if (process.argv.includes("--update-releases")) {
  const esp32Version = option("--esp32-version"), flipperVersion = option("--flipper-version");
  if (![esp32Version, flipperVersion].every(version => /^v\d+\.\d+\.\d+$/.test(version || "")))
    throw new Error("Provide --esp32-version vX.Y.Z and --flipper-version vX.Y.Z");
  const [espRelease, appRelease] = await Promise.all([
    releaseInfo("ESP32-GATTacker", esp32Version),
    releaseInfo("ESP32-GATTacker-Flipper", flipperVersion),
  ]);
  const supportAsset = appRelease.assets.find(asset => asset.name === "supported-firmware.json");
  if (!supportAsset) throw new Error("Flipper release has no supported-firmware.json");
  const response = await fetch(supportAsset.browser_download_url);
  if (!response.ok) throw new Error(`Supported firmware manifest: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== publishedDigest(appRelease, supportAsset.name))
    throw new Error("Supported firmware manifest checksum mismatch");
  const support = JSON.parse(bytes);
  if (support.schema !== 1 || support.per_family !== 6 || support.app_version !== flipperVersion ||
      !Array.isArray(support.targets) || support.targets.length !== 12)
    throw new Error("Expected six stable firmware targets per family");
  const builds = {};
  for (const target of support.targets) {
    if (!/^(official-\d+\.\d+\.\d+|unleashed-\d{3})$/.test(target.id) || builds[target.id] ||
        target.file !== `ESP32-GATTacker-${target.id}.fap` ||
        !["official", "unleashed"].includes(target.family) ||
        !Number.isInteger(target.api_major) || !Number.isInteger(target.api_minor))
      throw new Error("Invalid or duplicate Flipper target");
    const sha256 = publishedDigest(appRelease, target.file);
    if (sha256 !== target.sha256) throw new Error(`${target.file}: manifest and release hashes differ`);
    builds[target.id] = { file: target.file, sha256, family: target.family,
      version: target.version, api_major: target.api_major, api_minor: target.api_minor };
  }
  for (const family of ["official", "unleashed"])
    if (Object.values(builds).filter(build => build.family === family).length !== 6)
      throw new Error(`${family}: expected six builds`);
  const file = `esp-gattacker-${esp32Version}.bin`;
  releases.esp32 = { version: esp32Version, file, sha256: publishedDigest(espRelease, file) };
  releases.flipper = { version: flipperVersion, builds };
  manifest.version = esp32Version.slice(1);
  manifest.builds[0].parts[0].path = `firmware/${file}`;
}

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
if (process.argv.includes("--update-releases")) {
  await writeFile(new URL("public/releases.json", root), JSON.stringify(releases, null, 2)+"\n");
  await writeFile(new URL("public/manifest.json", root), JSON.stringify(manifest, null, 2)+"\n");
}
