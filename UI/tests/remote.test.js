import test from "node:test";
import assert from "node:assert/strict";
import { readCapture } from "../src/components/Remote/captureFile.js";
import { importCapture } from "../src/components/Remote/importCapture.js";
import { buildAction, initialRange, boardBlock } from "../src/components/Remote/actionModel.js";
import { validateProfile, parseProfile } from "../src/components/Remote/profile.js";
import { readJob, writeJob, ownsReplay } from "../src/components/Remote/jobStore.js";

// Synthetic HCI records. No capture or hardware required.
const little = n => [n & 255, n >>> 8 & 255];
const long = n => [...little(n), ...little(n >>> 16)];
const block = (type, body) => {
  const length = long(12 + body.length);
  return [...long(type), ...length, ...body, ...length];
};
const capture = (packets, { type = 201, dropped = 0 } = {}) => {
  const header = block(0x0a0d0d0a, [...long(0x1a2b3c4d), 1, 0, 0, 0, ...Array(8).fill(255)]);
  const iface = block(1, [...little(type), 0, 0, ...long(1033)]);
  const stats = block(5, [...Array(12).fill(0), 5, 0, 8, 0, ...long(dropped), ...long(0)]);
  return Uint8Array.from([...header, ...iface, ...packets.flatMap(([direction, ...data], i) => {
    const bytes = [0, 0, 0, direction, ...data];
    return block(6, [...long(0), ...long(0), ...long(i * 4000), ...long(bytes.length),
      ...long(bytes.length), ...bytes, ...Array((4 - bytes.length % 4) % 4).fill(0)]);
  }), ...stats]).buffer;
};
const connect = (role = 0) =>
  [1, 4, 62, 19, 1, 0, 1, 0, role, 0, 6, 5, 4, 3, 2, 1, ...Array(7).fill(0)];
const disconnect = [1, 4, 5, 4, 0, 1, 0, 19];
const acl = (received, data, flag = 2) => [received, 2, 1, flag << 4, ...little(data.length), ...data];
const att = (received, ...data) => acl(received, [...little(data.length), 4, 0, ...data]);
const tx = (...data) => att(0, ...data);
const rx = (...data) => att(1, ...data);
const discovery = [
  rx(2, 23, 0), tx(3, 23, 0), tx(16, 1, 0, 255, 255, 0, 40),
  rx(17, 6, 1, 0, 9, 0, 0xf0, 0xff),
  tx(8, 1, 0, 9, 0, 3, 40), rx(9, 7, 2, 0, 0x3e, 3, 0, 0xf1, 0xff),
  tx(4, 4, 0, 9, 0), rx(5, 1, 4, 0, 2, 41),
];
const subscribe = [tx(18, 4, 0, 3, 0), rx(19)];
const example = () => [connect(), ...discovery, ...subscribe, tx(10, 3, 0), rx(11, 99),
  tx(18, 3, 0, 1), rx(27, 3, 0, 55), rx(19), tx(82, 3, 0, 2), tx(82, 3, 0, 2),
  rx(29, 3, 0, 66), tx(30), disconnect];
const parse = packets => importCapture(capture(packets)).connections[0];

test("retains setup and repeated writes, receives replies only as expectations", () => {
  const session = parse(example());
  assert.equal(session.error, undefined);
  assert.equal(session.mac, "01:02:03:04:05:06");
  const action = buildAction(session, initialRange(session), "Example");
  const selector = { service: "fff0", characteristic: "fff1" };
  assert.deepEqual(action.setup, [{ op: "subscribe", ...selector, mode: "both" }]);
  assert.deepEqual(action.steps, [
    { op: "read", ...selector },
    { op: "write", ...selector, mode: "request", value: "01" },
    { op: "expect", ...selector, mode: "notify" },
    { op: "write", ...selector, mode: "command", value: "02" },
    { op: "write", ...selector, mode: "command", value: "02" },
    { op: "expect", ...selector, mode: "indicate" },
  ]);
  assert.deepEqual(parseProfile(JSON.stringify(action)), action);
  assert.deepEqual(validateProfile({ ...action, name: "Changed label" }).steps, action.steps);
});

test("coalesces a status burst without dropping commands or their pause", () => {
  const session = parse([connect(), ...discovery, ...subscribe,
    tx(82, 3, 0, 1), rx(27, 3, 0, 4), rx(27, 3, 0, 5),
    tx(82, 3, 0, 2), rx(27, 3, 0, 6), disconnect]);
  const secondUpdate = session.events.findIndex((e, i) => i && e.step.op === "expect" && session.events[i - 1].step.op === "expect");
  session.events[secondUpdate].time += 100;
  session.events[secondUpdate].finished += 100;
  for (let i = secondUpdate + 1; i < session.events.length; i++) {
    session.events[i].time += 200; session.events[i].finished += 200;
  }
  const action = buildAction(session, initialRange(session), "Burst");
  assert.deepEqual(action.steps.map(s => s.op), ["write", "expect", "delay", "write", "expect"]);
  assert.equal(action.steps[2].ms, 208);
  assert.deepEqual(action.steps.filter(s => s.op === "write").map(s => s.value), ["01", "02"]);
});

test("keeps distinct updates outside the burst window and allows their captured latency", () => {
  const session=parse([connect(),...discovery,...subscribe,tx(82,3,0,1),rx(27,3,0,4),rx(27,3,0,5),disconnect]);
  const last=session.events.at(-1);
  last.time+=8000;last.finished+=8000;
  const action=buildAction(session,initialRange(session),"Slow update");
  assert.deepEqual(action.steps.map(s=>s.op),["write","expect","expect"]);
  assert.equal(action.steps.at(-1).ms,9004);
  assert.equal(last.step.ms,undefined); // Editing a draft must not mutate its source.
});

test("recovers cancellation ownership after a reload but not after a reboot or controller change", () => {
  const values=new Map();
  globalThis.sessionStorage={getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
  const job={id:"a".repeat(32),requestId:"b".repeat(32),mac:"02:00:00:00:00:01",boot:42};
  writeJob(job);
  assert.deepEqual(readJob(),job);
  const status={owner:"web",request_id:job.requestId,boot_id:42};
  assert.equal(ownsReplay(readJob(),status),true);
  assert.equal(ownsReplay(readJob(),{...status,boot_id:43}),false);
  assert.equal(ownsReplay(readJob(),{...status,owner:"flipper"}),false);
  writeJob(null);assert.equal(readJob(),null);
  delete globalThis.sessionStorage;
  assert.equal(readJob(),null);
});

test("separates handle reuse, excludes phone connections and reassembles fragments", () => {
  const first = [connect(), ...discovery, acl(0, [3, 0, 4, 0, 10]), acl(0, [3, 0], 1),
    rx(11, 15), disconnect];
  const report = importCapture(capture([connect(1), ...discovery, disconnect, ...first,
    connect(), tx(10, 3, 0), rx(11, 0), disconnect]));
  assert.equal(report.excluded, 1);
  assert.equal(report.connections.length, 2);
  assert.equal(report.connections[0].events[0].step.op, "read");
  assert.match(report.connections[1].error, /Discovery/);
});

test("blocks incomplete, encrypted, ambiguous or unsupported connections", () => {
  assert.throws(() => parse([tx(10, 3, 0)]), /connection start/);
  assert.match(parse([connect(), acl(0, [1], 1)]).error, /fragment/);
  assert.match(parse([connect(), [1, 4, 8, 4, 0, 1, 0, 1]]).error, /Encrypted/);
  assert.match(parse([connect(), tx(22, 3, 0, 0, 0, 1)]).error, /Unsupported/);
  assert.match(parse([connect(), ...discovery, tx(10, 3, 0)]).error, /required reply/);
  assert.match(parse([connect(), ...discovery, rx(27, 3, 0, 3)]).error, /subscription/);
  assert.match(parse([connect(), ...discovery, tx(8, 5, 0, 9, 0, 3, 40),
    rx(9, 7, 5, 0, 2, 6, 0, 0xf1, 0xff), tx(10, 3, 0), rx(11, 0)]).error, /multiple/);
});

test("checks capture bounds, block ends, link type and reported loss", () => {
  assert.throws(() => readCapture(new ArrayBuffer(0), () => {}), /PCAPNG/);
  assert.throws(() => importCapture(capture(example(), { type: 1 })), /201/);
  assert.throws(() => importCapture(capture(example(), { dropped: 2 })), /dropped/);
  const buffer = capture(example());
  new Uint8Array(buffer)[buffer.byteLength - 1] ^= 1;
  assert.throws(() => importCapture(buffer), /length/);
  assert.throws(() => importCapture(capture(example()).slice(0, -2)), /length/);
});

test("a unique characteristic cannot disambiguate a duplicate service UUID", () => {
  const extraService = uuid => [tx(16, 10, 0, 255, 255, 0, 40), rx(17, 6, 10, 0, 15, 0, uuid, 0xff)];
  const session = uuid => parse([connect(), ...discovery, ...extraService(uuid), tx(10, 3, 0), rx(11, 1)]);
  assert.match(session(0xf0).error, /service has multiple/);
  assert.equal(session(0xf2).events[0].step.characteristic, "fff1");
});

test("keeps setup when trimming, rejects invalid names, selectors and unbounded steps", () => {
  const session = parse(example());
  const action = buildAction(session, { ...initialRange(session), first: 4, last: 5 }, "Example");
  assert.equal(action.setup.length, 1);
  assert.equal(action.steps.length, 2);
  assert.throws(() => validateProfile({ ...action, name: "é".repeat(32) }), /63/);
  assert.throws(() => validateProfile({ ...action, steps: Array(65).fill(action.steps[0]) }), /64/);
  assert.throws(() => validateProfile({ ...action, steps: [{ ...action.steps[0], service: "x" }] }), /UUID/);
  assert.throws(() => validateProfile({ ...action, steps: [{ ...action.steps[0], value: "1" }] }), /hex/);
  assert.throws(() => validateProfile({ ...action, steps: [{ ...action.steps[0], descriptor: "2902" }] }), /subscription/);
  assert.throws(() => buildAction(session, { ...initialRange(session), first: 0 }, "Example"), /range|setup/);
  assert.throws(() => parseProfile(JSON.stringify({ ...action, version: 2 })), /version/);
  assert.throws(() => parseProfile('{"name":"one","na\\u006de":"two"}'), /duplicate/);
});

test("blocks replay when firmware is unsupported, the proxy is active, or Flipper owns the link", () => {
  const board = { connected: true, state: 2 };
  assert.equal(boardBlock(board, {}, "unsupported"), "unsupported");
  assert.equal(boardBlock({ ...board, state: 7 }, {}, "online"), "proxy");
  assert.equal(boardBlock(board, { owner: "flipper", connected: true }, "online"), "flipper");
});
