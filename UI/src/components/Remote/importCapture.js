import { readConnections } from "./connections.js";
import { MAX_VALUE } from "./profile.js";

const hex = values => Array.from(values, b => b.toString(16).padStart(2, "0")).join("");
const u16 = (p, n) => p[n] + 256 * p[n + 1];
function check(condition, text = "Malformed or incomplete ATT discovery.") {
  if (!condition) throw new Error(text);
}
function uuid(bytes) {
  check([2, 4, 16].includes(bytes.length));
  const raw = hex(bytes.slice().reverse());
  if (raw.length !== 32) return raw;
  const canonical = [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16),
    raw.slice(16, 20), raw.slice(20)].join("-");
  return canonical.startsWith("0000") && canonical.endsWith("-0000-1000-8000-00805f9b34fb")
    ? canonical.slice(4, 8) : canonical;
}

function discover(db, request, response) {
  const width = response[0] === 5 ? ({ 1: 4, 2: 18 })[response[1]] : response[1];
  check(width && response.length > 2 && (response.length - 2) % width === 0);
  const declared = request[0] === 4 ? "" : uuid(request.subarray(5));
  for (let at = 2; at < response.length; at += width) {
    const row = response.subarray(at, at + width), start = u16(row, 0);
    check(start && start >= u16(request, 1) && start <= u16(request, 3));
    if (response[0] === 0x11) {
      check(["2800", "2801"].includes(declared) && [6, 20].includes(width));
      const end = u16(row, 2);
      check(end >= start);
      db.services.set(start, { start, end, id: uuid(row.subarray(4)) });
    } else if (response[0] === 9 && declared === "2803") {
      check([7, 21].includes(width) && u16(row, 3) > start);
      db.chars.set(start, { start, properties: row[2], handle: u16(row, 3), id: uuid(row.subarray(5)) });
    } else if (response[0] === 5) {
      db.info.set(start, uuid(row.subarray(2)));
    } else check(declared === "2802", "Unsupported read by type. Record a direct characteristic read.");
    check(db.info.size <= 1024 && db.chars.size <= 512 && db.services.size <= 128,
      "The captured service database is too large.");
  }
}

function buildSelectors(db) {
  const services = [...db.services.values()].sort((a, b) => a.start - b.start);
  const chars = [...db.chars.values()].sort((a, b) => a.start - b.start);
  const selectors = new Map(), counts = new Map();
  const instances = new Map();
  for (const service of services) instances.set(service.id, (instances.get(service.id) || 0) + 1);
  function add(handle, selector) {
    check(handle && !selectors.has(handle), "Overlapping attribute mappings.");
    const { service, characteristic, descriptor } = selector;
    const id = [service, characteristic, descriptor].join("/");
    counts.set(id, (counts.get(id) || 0) + 1);
    selectors.set(handle, { ...selector, id });
  }
  for (const [n, ch] of chars.entries()) {
    const parents = services.filter(s => s.start < ch.start && s.end >= ch.handle);
    check(parents.length === 1, "Missing or ambiguous service discovery. Record from before connecting.");
    const selector = { service: parents[0].id, characteristic: ch.id, properties: ch.properties };
    add(ch.handle, selector);
    const end = Math.min(parents[0].end, (chars[n + 1]?.start ?? 65536) - 1);
    for (const [handle, descriptor] of db.info) {
      if (handle > ch.handle && handle <= end && !["2800", "2801", "2802", "2803"].includes(descriptor)) {
        add(handle, { ...selector, descriptor });
      }
    }
  }
  return handle => {
    const item = selectors.get(handle);
    check(item, "Discovery is missing a required characteristic or descriptor. Record from before connecting.");
    // Firmware resolves the service before looking up its characteristic.
    check(instances.get(item.service) === 1,
      "The required service has multiple matching instances. Select a device with an unambiguous service.");
    check(counts.get(item.id) === 1 && counts.get([item.service, item.characteristic, ""].join("/")) === 1,
      "An attribute has multiple matching instances. It cannot be selected by UUID alone.");
    return item;
  };
}

// A response completes an already-issued operation. Only an observed update is
// a separate expectation. Its recorded value is never used as a command.
function decode(session) {
  const db = { services: new Map(), chars: new Map(), info: new Map() };
  const items = [];
  let request;
  for (const event of session.events) {
    const { data, received, frame, time } = event, code = data[0];
    const size = data.length;
    const item = { code, frame, time: Math.round(time - session.start), data };
    // Either peer may initiate MTU exchange. The live stack owns both directions.
    if (code === 2 || code === 3) {
      check(size === 3, "Malformed MTU exchange.");
      continue;
    }
    if (!received) {
      if (code === 0x1e) continue; // The live stack confirms indications.
      check([4, 8, 0x10, 0x0a, 0x12, 0x52].includes(code),
        "Unsupported ATT operation. Long, signed or reliable writes cannot be imported.");
      if (code !== 0x52) {
        check(!request, "An ATT response is missing before the next request.");
        request = item;
      }
      if ([0x0a, 0x12, 0x52].includes(code)) {
        check(code === 0x0a ? size === 3 : size > 3 && size - 3 <= MAX_VALUE,
          "An application operation is empty, malformed or too long.");
        items.push(item);
      } else {
        check(code === 4 ? size === 5 : [7, 21].includes(size));
      }
    } else if ([0x1b, 0x1d].includes(code)) {
      check(size >= 3);
      items.push(item);
    } else {
      check(request, "An ATT reply has no corresponding request. Record the complete connection.");
      if (code === 1) {
        check(size === 5 && data[1] === request.code);
        check(![5, 8, 12, 15].includes(data[4]), "Authentication or encryption is required.");
        check(data[4] === 10 && [4, 8, 0x10].includes(request.code),
          "The target rejected a captured operation.");
      } else {
        check(code === request.code + 1, "Unexpected ATT response type.");
        if ([5, 9, 0x11].includes(code)) discover(db, request.data, data);
        if (code === 0x13) check(size === 1);
        request.reply = frame;
        request.finished = item.time;
      }
      request = undefined;
    }
  }
  check(!request, "The recording ended before a required reply.");
  const lookup = buildSelectors(db);
  const subscriptions = new Map();
  return items.map(({ data, code, frame, time, finished, reply }) => {
    const { service, characteristic, descriptor, properties } = lookup(u16(data, 1));
    const target = { service, characteristic, ...(descriptor ? { descriptor } : {}) };
    const id = service + "/" + characteristic;
    let step;
    if (descriptor === "2902") {
      check(code === 0x12 && data.length === 5 && [1, 2, 3].includes(u16(data, 3)),
        "Unsupported subscription change. Record only through the action reply.");
      const mask = u16(data, 3);
      check((properties & (mask << 4)) === mask << 4, "Updates conflict with discovered properties.");
      subscriptions.set(id, mask);
      step = { op: "subscribe", service, characteristic, mode: ["", "notify", "indicate", "both"][mask] };
    } else if (code === 0x0a) {
      check(descriptor || properties & 2, "Read is incompatible with recorded properties.");
      step = { op: "read", ...target };
    } else if (code === 0x1b || code === 0x1d) {
      const notify = code === 0x1b;
      check(!descriptor && (subscriptions.get(id) & (notify ? 1 : 2)),
        "A required update has no earlier subscription. Record the connection setup.");
      step = { op: "expect", ...target, mode: notify ? "notify" : "indicate" };
    } else {
      const acknowledged = code === 0x12;
      check(descriptor || properties & (acknowledged ? 8 : 4), "Write conflicts with recorded properties.");
      step = { op: "write", ...target, mode: acknowledged ? "request" : "command",
        value: hex(data.subarray(3)) };
    }
    return { frame, reply, time, finished: finished ?? time, step };
  });
}

export function importCapture(buffer) {
  const capture = readConnections(buffer);
  const origin = capture.connections[0].start;
  const connections = capture.connections.map(session => {
    const { mac, addressType, frame, start, end, error } = session;
    const row = { mac, addressType, frame, start: Math.round(start - origin), duration: Math.round(end - start) };
    try {
      if (error) throw new Error(error);
      const events = decode(session);
      const first = events.findIndex(e => ["read", "write"].includes(e.step.op));
      check(first >= 0, "No supported application reads or writes in this connection.");
      return { ...row, events, first };
    } catch (failure) {
      return { ...row, error: failure.message, events: [] };
    }
  });
  return { ...capture, connections };
}
