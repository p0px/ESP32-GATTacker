import assert from "node:assert/strict";
import test from "node:test";
import { FlipperClient, selectBuild } from "../src/flipper";
import {
  bytesField,
  concat,
  dataField,
  decodeFields,
  intField,
  stringField,
  takeFrame,
  textField,
  varint,
} from "../src/protobuf";

const destination = "/ext/apps/GPIO/gattacker.fap";
const legacy = "/ext/apps/GPIO/ESP32-GATTacker.fap";
const encoder = new TextEncoder();

/** Simulate the documented USB RPC storage responses, including chunked file I/O. */
function fakeFlipper(): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>([
    [destination, encoder.encode("old app")],
    [legacy, encoder.encode("legacy app")],
  ]);
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let input = new Uint8Array();
  let writing: Uint8Array[] = [];
  let rpcStarted = false;
  let dtrEnabled = false;
  const readable = new ReadableStream<Uint8Array>({
    start(streamController) { controller = streamController; },
  });

  function reply(id: number, tag = 4, content = new Uint8Array(), status = 0,
    hasNext = false): void {
    const message = concat([
      intField(1, id),
      ...(status ? [intField(2, status)] : []),
      ...(hasNext ? [intField(3, 1)] : []),
      bytesField(tag, content),
    ]);
    controller.enqueue(concat([varint(message.length), message]));
  }

  function handleRequest(frame: NonNullable<ReturnType<typeof takeFrame>>[0]): void {
    const fields = decodeFields(frame.content);
    const path = stringField(fields, 1) ?? "";
    switch (frame.contentTag) {
      case 39:
        reply(frame.id, 40);
        break;
      case 32:
        reply(frame.id, 33, concat([
          textField(1, "firmware_version"), textField(2, "1.5.1"),
        ]), 0, true);
        reply(frame.id, 33, concat([
          textField(1, "firmware_api_major"), textField(2, "88"),
        ]), 0, true);
        reply(frame.id, 33, concat([
          textField(1, "firmware_api_minor"), textField(2, "2"),
        ]), 0, true);
        reply(frame.id, 33, concat([
          textField(1, "firmware_origin_fork"), textField(2, "Official"),
        ]), 0, true);
        reply(frame.id, 33, concat([
          textField(1, "firmware_origin_git"),
          textField(2, "https://github.com/flipperdevices/flipperzero-firmware"),
        ]));
        break;
      case 13:
        reply(frame.id, 4, new Uint8Array(), 6);
        break;
      case 24:
        reply(frame.id, files.has(path) ? 25 : 4, new Uint8Array(), files.has(path) ? 0 : 7);
        break;
      case 12:
        files.delete(path);
        reply(frame.id);
        break;
      case 11: {
        const file = dataField(fields, 2);
        assert.ok(file);
        writing.push(dataField(decodeFields(file), 4) ?? new Uint8Array());
        if (!frame.hasNext) {
          files.set(path, concat(writing));
          writing = [];
          reply(frame.id);
        }
        break;
      }
      case 9: {
        const bytes = files.get(path);
        assert.ok(bytes);
        for (let offset = 0; offset < bytes.length; offset += 512) {
          const chunk = bytes.subarray(offset, offset + 512);
          reply(frame.id, 10, bytesField(1, bytesField(4, chunk)), 0,
            offset + chunk.length < bytes.length);
        }
        break;
      }
      case 30: {
        const oldPath = path;
        const newPath = stringField(fields, 2) ?? "";
        const bytes = files.get(oldPath);
        assert.ok(bytes);
        files.delete(oldPath);
        files.set(newPath, bytes);
        reply(frame.id);
        break;
      }
      default:
        assert.fail(`Unexpected RPC request ${frame.contentTag}`);
    }
  }

  const writable = new WritableStream<Uint8Array>({
    write(bytes) {
      if (!rpcStarted) {
        assert.ok(dtrEnabled);
        if (new TextDecoder().decode(bytes) === "\r") return;
        assert.equal(new TextDecoder().decode(bytes), "start_rpc_session\r");
        rpcStarted = true;
        controller.enqueue(encoder.encode("start_rpc_session\r\n"));
        return;
      }
      input = concat([input, bytes]);
      while (input.length) {
        const next = takeFrame(input);
        if (!next) break;
        input = next[1];
        handleRequest(next[0]);
      }
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serial: { requestPort: async (options: { filters: unknown[] }) => {
      assert.deepEqual(options.filters, [{ usbVendorId: 0x0483, usbProductId: 0x5740 }]);
      return {
        readable,
        writable,
        open: async () => undefined,
        close: async () => undefined,
        setSignals: async (signals: { dataTerminalReady: boolean }) => {
          dtrEnabled = signals.dataTerminalReady;
          controller.enqueue(encoder.encode("Flipper CLI\r\n>: "));
        },
      };
    } } },
  });
  return files;
}

test("uploads, reads back, and backs up an existing Flipper app", async () => {
  const files = fakeFlipper();
  const client = new FlipperClient();
  const app = Uint8Array.from({ length: 1537 }, (_, index) => index % 251);
  const progress: string[] = [];
  try {
    await client.connect();
    assert.deepEqual(await client.firmwareInfo(), {
      version: "1.5.1",
      apiMajor: 88,
      apiMinor: 2,
      fork: "Official",
      originGit: "https://github.com/flipperdevices/flipperzero-firmware",
    });
    await client.install(app, (message) => progress.push(message));
    assert.deepEqual(files.get(destination), app);
    assert.equal(files.has(legacy), false);
    const backups = [...files.entries()].filter(([path]) => path.endsWith(".bak"));
    assert.equal(backups.length, 2);
    assert.ok(backups.some(([, bytes]) => new TextDecoder().decode(bytes) === "old app"));
    assert.ok(backups.some(([, bytes]) => new TextDecoder().decode(bytes) === "legacy app"));
    assert.match(progress.at(-1) ?? "", /Installed in Apps/);
  } finally {
    await client.close();
  }
});

test("selects each app build from the connected firmware", () => {
  const builds = Object.fromEntries([
    ...["1.5.1", "1.4.3", "1.4.2", "1.3.4", "1.2.0", "1.1.2"].map((version, i) =>
      [`official-${version}`, { family: "official" as const, version,
        api_major: [88, 87, 87, 86, 79, 78][i], api_minor: [2, 1, 1, 0, 2, 1][i] }]),
    ...[99, 98, 97, 96, 95, 94].map((release, i) => [`unleashed-${release.toString().padStart(3, "0")}`,
      { family: "unleashed" as const, version: `unlshd-${release.toString().padStart(3, "0")}`,
        api_major: 88, api_minor: [44, 39, 30, 30, 26, 19][i] }]),
  ]);
  const official = {
    version: "1.5.1",
    apiMajor: 88,
    apiMinor: 2,
    fork: "Official",
    originGit: null,
  };
  for (const [id, build] of Object.entries(builds)) {
    assert.deepEqual(selectBuild({ ...official, version: build.version,
      apiMajor: build.api_major, apiMinor: build.api_minor,
      fork: build.family === "official" ? "Official" : "Unleashed" }, builds),
    { id, variant: build.family, api: String(build.api_major) });
  }
  const unleashed = { ...official, fork: "Unleashed", originGit: null };
  assert.deepEqual(selectBuild({ ...unleashed, version: "unlshd-094e", apiMinor: 19 }, builds),
    { id: "unleashed-094", variant: "unleashed", api: "88" });
  assert.deepEqual(selectBuild({ ...official, fork: null,
    version: "unlshd-094e", apiMinor: 19,
    originGit: "https://github.com/DarkFlippers/unleashed-firmware" }, builds),
    { id: "unleashed-094", variant: "unleashed", api: "88" });
  assert.throws(() => selectBuild({ ...unleashed, version: "unlshd-093" }, builds),
    /matching app build/);
  assert.throws(() => selectBuild({ ...official, version: "1.5.2" }, builds),
    /matching app build/);
  assert.throws(() => selectBuild({ ...official, apiMajor: 86 }, builds), /matching app build/);
  assert.throws(() => selectBuild({ ...official, apiMinor: 1 }, builds), /matching app build/);
  assert.throws(() => selectBuild({ ...official, apiMajor: null }, builds), /Could not read/);
  assert.throws(() => selectBuild({ ...official, fork: "Momentum" }, builds), /Could not identify/);
});
