import {
  bytesField,
  concat,
  dataField,
  decodeFields,
  encodeRequest,
  RpcResponse,
  stringField,
  takeFrame,
  textField,
} from "./protobuf";

type Pending = {
  frames: RpcResponse[];
  resolve: (frames: RpcResponse[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type FirmwareInfo = {
  version: string;
  apiMajor: number | null;
  apiMinor: number | null;
  fork: string | null;
  originGit: string | null;
};

export type FirmwareVariant = "official" | "unleashed";
export type SupportedApi = "87" | "88";
export type AppBuildId = "official-api87" | "official-api88" | "unleashed-api87" |
  "unleashed-api88" | "unleashed-094-api88";
export type AppBuild = { id: AppBuildId; variant: FirmwareVariant; api: SupportedApi };

export function selectBuild(info: FirmwareInfo): AppBuild {
  if (info.apiMajor === null) {
    throw new Error("Could not read the Flipper firmware API. Check Settings → About.");
  }
  const api = String(info.apiMajor);
  if (api !== "87" && api !== "88") {
    throw new Error(`Flipper firmware ${info.version} uses API ${api}. ` +
      "This installer supports API 87 and 88. Update your Flipper or build from source.");
  }
  const fork = info.fork?.trim().toLowerCase();
  const origin = info.originGit?.toLowerCase() ?? "";
  const official = fork === "official" ||
    origin.includes("flipperdevices/flipperzero-firmware");
  const unleashed = fork === "unleashed" ||
    origin.includes("darkflippers/unleashed-firmware");
  if (official && !unleashed) {
    const expected = api === "87" ? "1.4.3" : "1.5.1";
    if (info.version !== expected) {
      throw new Error(`Official ${info.version} (API ${api}) needs a matching app build. ` +
        "Update to a listed release or build from source.");
    }
    return { id: `official-api${api}`, variant: "official", api };
  }
  if (unleashed && !official) {
    const release = /^unlshd-(\d{3})[a-z]?$/i.exec(info.version);
    const number = release ? Number(release[1]) : null;
    if (number === 89 && api === "87") {
      return { id: "unleashed-api87", variant: "unleashed", api };
    }
    if (number === 90 && api === "88") {
      return { id: "unleashed-api88", variant: "unleashed", api };
    }
    if (number === 94 && api === "88") {
      return { id: "unleashed-094-api88", variant: "unleashed", api };
    }
    throw new Error(`Unleashed ${info.version} (API ${api}) needs a matching app build. ` +
      "Update to a listed release or build from source.");
  }
  throw new Error("Could not identify Official or Unleashed firmware. " +
    "Use a manual download or build the app for your firmware.");
}

type SerialPort = {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open: (options: { baudRate: number }) => Promise<void>;
  setSignals: (signals: { dataTerminalReady: boolean }) => Promise<void>;
  close: () => Promise<void>;
};

type SerialNavigator = Navigator & {
  serial?: { requestPort: (options: {
    filters: { usbVendorId: number; usbProductId: number }[];
  }) => Promise<SerialPort> };
};

function commandLabel(tag: number): string {
  switch (tag) {
    case 39: return "RPC handshake";
    case 32: return "firmware information";
    case 13: return "SD directory setup";
    case 24: return "SD file lookup";
    case 12: return "temporary file cleanup";
    case 30: return "app replacement";
    default: return `RPC command ${tag}`;
  }
}

export class RpcError extends Error {
  constructor(public readonly status: number) {
    super(`Flipper returned error ${status}`);
  }
}

export class FlipperClient {
  private port: SerialPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private input: Uint8Array = new Uint8Array();
  private cli: Uint8Array = new Uint8Array();
  private ready = false;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private cliMarker: Uint8Array = new Uint8Array();
  private enterRpcOnMarker = false;
  private startResolve: (() => void) | null = null;
  private startReject: ((error: Error) => void) | null = null;

  async connect(): Promise<void> {
    const serial = (navigator as SerialNavigator).serial;
    if (!serial) throw new Error("Use a desktop browser with Web Serial support");
    this.port = await serial.requestPort({
      filters: [{ usbVendorId: 0x0483, usbProductId: 0x5740 }],
    });
    await this.port.open({ baudRate: 230400 });
    if (!this.port.readable || !this.port.writable) throw new Error("Flipper USB is unavailable");
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    await this.port.setSignals({ dataTerminalReady: true });
    const prompt = this.waitForCli(">: ", "Flipper USB prompt");
    void this.readLoop();
    await this.writer.write(new TextEncoder().encode("\r"));
    await prompt;
    const started = this.waitForCli("start_rpc_session\r\n", "Flipper USB RPC mode", true);
    // A trailing LF would enter binary RPC mode as an invalid frame-length byte.
    await this.writer.write(new TextEncoder().encode("start_rpc_session\r"));
    await started;
    await this.request(39, new Uint8Array());
  }

  private waitForCli(marker: string, label: string, enterRpc = false): Promise<void> {
    this.cliMarker = new TextEncoder().encode(marker);
    this.enterRpcOnMarker = enterRpc;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.startResolve = null;
        this.startReject = null;
        reject(new Error(`${label} did not appear`));
      }, 5000);
      this.startResolve = () => {
        clearTimeout(timer);
        this.startResolve = null;
        this.startReject = null;
        resolve();
      };
      this.startReject = (error) => {
        clearTimeout(timer);
        this.startResolve = null;
        this.startReject = null;
        reject(error);
      };
    });
  }

  async close(): Promise<void> {
    for (const command of this.pending.values()) {
      clearTimeout(command.timer);
      command.reject(new Error("Flipper disconnected"));
    }
    this.pending.clear();
    await this.reader?.cancel().catch(() => undefined);
    this.reader?.releaseLock();
    this.writer?.releaseLock();
    await this.port?.close().catch(() => undefined);
    this.reader = null;
    this.writer = null;
    this.port = null;
  }

  async firmwareInfo(): Promise<FirmwareInfo> {
    const frames = await this.request(32, new Uint8Array());
    const details = new Map<string, string>();
    for (const frame of frames) {
      if (frame.contentTag !== 33) continue;
      const fields = decodeFields(frame.content);
      const key = stringField(fields, 1);
      const value = stringField(fields, 2);
      if (key && value) details.set(key, value);
    }
    const apiPart = (key: string): number | null => {
      const value = details.get(key);
      return value && /^\d+$/.test(value) ? Number(value) : null;
    };
    return {
      // DeviceInfo RPC joins property segments with underscores.
      version: details.get("firmware_version") ?? "unknown version",
      apiMajor: apiPart("firmware_api_major"),
      apiMinor: apiPart("firmware_api_minor"),
      fork: details.get("firmware_origin_fork") ?? null,
      originGit: details.get("firmware_origin_git") ?? null,
    };
  }

  async install(bytes: Uint8Array, progress: (message: string) => void): Promise<void> {
    const directory = "/ext/apps/GPIO";
    const destination = `${directory}/gattacker.fap`;
    const legacy = `${directory}/ESP32-GATTacker.fap`;
    const temporary = `${directory}/.gattacker.tmp`;
    await this.mkdir("/ext/apps");
    await this.mkdir(directory);
    if (await this.exists(temporary)) await this.request(12, textField(1, temporary));
    progress("Copying app to Flipper SD…");
    await this.writeFile(temporary, bytes);
    progress("Verifying copied app…");
    const saved = await this.readFile(temporary);
    if (saved.length !== bytes.length || saved.some((byte, index) => byte !== bytes[index])) {
      throw new Error("The copied app did not match the release file");
    }
    let backup: string | null = null;
    if (await this.exists(destination)) {
      backup = `${directory}/.gattacker-${Date.now()}.bak`;
      await this.rename(destination, backup);
    }
    try {
      await this.rename(temporary, destination);
    } catch (error) {
      if (backup) await this.rename(backup, destination).catch(() => undefined);
      throw error;
    }
    if (await this.exists(legacy)) {
      await this.rename(legacy, `${directory}/.ESP32-GATTacker-${Date.now()}.bak`);
    }
    progress("Installed in Apps → GPIO. The previous app was backed up if present.");
  }

  private async mkdir(path: string): Promise<void> {
    try {
      await this.request(13, textField(1, path));
    } catch (error) {
      if (!(error instanceof RpcError) || error.status !== 6) throw error;
    }
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await this.request(24, textField(1, path));
      return true;
    } catch (error) {
      if (error instanceof RpcError && error.status === 7) return false;
      throw error;
    }
  }

  private async rename(oldPath: string, newPath: string): Promise<void> {
    await this.request(30, concat([textField(1, oldPath), textField(2, newPath)]));
  }

  private async writeFile(path: string, data: Uint8Array): Promise<void> {
    const id = this.nextId++;
    const finished = this.waitFor(id, 60000, "app upload");
    for (let offset = 0; offset < data.length; offset += 512) {
      const chunk = data.subarray(offset, offset + 512);
      const content = concat([textField(1, path), bytesField(2, bytesField(4, chunk))]);
      const hasNext = offset + chunk.length < data.length;
      await this.send(encodeRequest(id, 11, content, hasNext));
    }
    await finished;
  }

  private async readFile(path: string): Promise<Uint8Array> {
    const frames = await this.request(9, textField(1, path), 60000, "app verification");
    const parts: Uint8Array[] = [];
    for (const frame of frames) {
      if (frame.contentTag !== 10) throw new Error("Unexpected Flipper file response");
      const file = dataField(decodeFields(frame.content), 1);
      if (!file) throw new Error("Flipper returned an empty file response");
      parts.push(dataField(decodeFields(file), 4) ?? new Uint8Array());
    }
    return concat(parts);
  }

  private async request(
    tag: number,
    content: Uint8Array,
    timeout = 10000,
    label = commandLabel(tag),
  ): Promise<RpcResponse[]> {
    const id = this.nextId++;
    const finished = this.waitFor(id, timeout, label);
    await this.send(encodeRequest(id, tag, content));
    return finished;
  }

  private waitFor(id: number, timeout: number, label: string): Promise<RpcResponse[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Flipper did not reply during ${label}`));
      }, timeout);
      this.pending.set(id, { frames: [], resolve, reject, timer });
    });
  }

  private async send(bytes: Uint8Array): Promise<void> {
    if (!this.writer) throw new Error("Flipper is not connected");
    await this.writer.write(bytes);
  }

  private async readLoop(): Promise<void> {
    try {
      while (this.reader) {
        const { value, done } = await this.reader.read();
        if (done) {
          this.fail(new Error("Flipper USB connection closed"));
          break;
        }
        if (value) this.receive(value);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("Flipper USB read failed"));
    }
  }

  private receive(bytes: Uint8Array): void {
    if (!this.ready) {
      this.cli = concat([this.cli, bytes]);
      const marker = this.cliMarker;
      const index = this.cli.findIndex((byte, at) =>
        byte === marker[0] && marker.every((item, step) => this.cli[at + step] === item));
      if (index < 0) {
        if (this.cli.length > 8192) this.cli = this.cli.slice(-marker.length);
        return;
      }
      bytes = this.cli.slice(index + marker.length);
      this.cli = new Uint8Array();
      this.ready = this.enterRpcOnMarker;
      this.startResolve?.();
      if (!this.ready) return;
    }
    this.input = concat([this.input, bytes]);
    while (this.input.length) {
      const next = takeFrame(this.input);
      if (!next) break;
      this.input = next[1];
      const frame = next[0];
      const pending = this.pending.get(frame.id);
      if (!pending) continue;
      if (frame.status) {
        clearTimeout(pending.timer);
        this.pending.delete(frame.id);
        pending.reject(new RpcError(frame.status));
      } else {
        pending.frames.push(frame);
        if (!frame.hasNext) {
          clearTimeout(pending.timer);
          this.pending.delete(frame.id);
          pending.resolve(pending.frames);
        }
      }
    }
  }

  private fail(error: Error): void {
    this.startReject?.(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
