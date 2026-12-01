import "esp-web-tools/dist/install-button.js";
import { FlipperClient } from "./flipper";
import "./style.css";

type ReleaseAsset = { file: string; sha256: string };
type Releases = {
  esp32: ReleaseAsset & { version: string };
  flipper: { version: string; official: ReleaseAsset; unleashed: ReleaseAsset };
};

const eraseConfirm = required<HTMLInputElement>("erase-confirm");
const espInstall = required<HTMLElement>("esp-install");
const espStatus = required<HTMLElement>("esp-status");
const espDownload = required<HTMLAnchorElement>("esp-download");
const espPlaceholder = required<HTMLButtonElement>("esp-placeholder");
const flipperInstall = required<HTMLButtonElement>("flipper-install");
const flipperStatus = required<HTMLElement>("flipper-status");
const flipperDownload = required<HTMLAnchorElement>("flipper-download");
let releases: Releases | null = null;
let espReady = false;
const usbSupported = window.isSecureContext && "serial" in navigator;

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing installer element ${id}`);
  return element as T;
}

function assetUrl(file: string): string {
  return new URL(`./firmware/${file}`, document.baseURI).href;
}

function variant(): "official" | "unleashed" {
  const selected = document.querySelector<HTMLInputElement>('input[name="variant"]:checked');
  return selected?.value === "unleashed" ? "unleashed" : "official";
}

function showStatus(element: HTMLElement, message: string, error = false): void {
  element.textContent = message;
  element.classList.toggle("error", error);
}

async function readVerified(asset: ReleaseAsset): Promise<Uint8Array> {
  const response = await fetch(assetUrl(asset.file));
  if (!response.ok) throw new Error(`Release file is unavailable: ${asset.file}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
  if (actual !== asset.sha256) {
    throw new Error(`Release file failed integrity check: ${asset.file}`);
  }
  return bytes;
}

function updateEspButton(): void {
  espInstall.hidden = !usbSupported || !espReady || !eraseConfirm.checked;
  espPlaceholder.hidden = !espInstall.hidden;
}

async function prepareEsp(asset: ReleaseAsset): Promise<void> {
  showStatus(espStatus, "Checking firmware image…");
  try {
    await readVerified(asset);
    espDownload.href = assetUrl(asset.file);
    espDownload.download = asset.file;
    espDownload.hidden = false;
    espReady = true;
    updateEspButton();
    showStatus(espStatus, usbSupported ? "" : "USB flashing needs a desktop Chromium browser.");
  } catch (error) {
    showStatus(espStatus, error instanceof Error ? error.message : "Firmware check failed", true);
  }
}

function updateFlipperDownload(): void {
  if (!releases) return;
  const asset = releases.flipper[variant()];
  flipperDownload.href = assetUrl(asset.file);
  flipperDownload.download = asset.file;
}

async function loadReleases(): Promise<void> {
  try {
    const response = await fetch(new URL("./releases.json", document.baseURI));
    if (!response.ok) throw new Error("Release manifest is unavailable");
    releases = await response.json() as Releases;
    required<HTMLElement>("esp-version").textContent = releases.esp32.version;
    required<HTMLElement>("flipper-version").textContent = releases.flipper.version;
    updateFlipperDownload();
    void prepareEsp(releases.esp32);
    showStatus(flipperStatus, "Checking the Flipper app files…");
    const checks = await Promise.allSettled([
      readVerified(releases.flipper.official),
      readVerified(releases.flipper.unleashed),
    ]);
    const appFailure = checks.find((check) => check.status === "rejected");
    if (!appFailure) {
      flipperDownload.hidden = false;
    } else if (appFailure.status === "rejected") {
      showStatus(flipperStatus, appFailure.reason.message, true);
    }
    if (!usbSupported) {
      const message = "USB installation needs a desktop Chromium browser on localhost or HTTPS";
      if (!appFailure) showStatus(flipperStatus, message, true);
      return;
    }
    if (!appFailure) {
      showStatus(flipperStatus, "");
      flipperInstall.disabled = false;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Release setup failed";
    showStatus(espStatus, message, true);
    showStatus(flipperStatus, message, true);
  }
}

async function installFlipper(): Promise<void> {
  if (!releases) return;
  const asset = releases.flipper[variant()];
  const client = new FlipperClient();
  flipperInstall.disabled = true;
  showStatus(flipperStatus, "Select the Flipper USB port…");
  try {
    // Port selection must happen before an asynchronous download to retain user activation.
    await client.connect();
    const firmware = await client.firmwareLabel();
    showStatus(flipperStatus, `Connected to Flipper (${firmware}). Checking app…`);
    const bytes = await readVerified(asset);
    await client.install(bytes, (message) => showStatus(flipperStatus, message));
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      showStatus(flipperStatus, "No Flipper selected. Nothing changed.");
      return;
    }
    const message = error instanceof Error ? error.message : "Flipper install failed";
    showStatus(flipperStatus, message, true);
  } finally {
    await client.close();
    flipperInstall.disabled = false;
  }
}

eraseConfirm.addEventListener("change", updateEspButton);
document.querySelectorAll<HTMLInputElement>('input[name="variant"]').forEach((input) => {
  input.addEventListener("change", updateFlipperDownload);
});
flipperInstall.addEventListener("click", () => void installFlipper());
void loadReleases();
