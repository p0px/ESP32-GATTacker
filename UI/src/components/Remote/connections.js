import { readCapture } from "./captureFile.js";

const MAX_CONNECTIONS = 128;
const MAX_PDU = 1024;
const MAX_EVENTS = 32_768;
const MAX_RECORDS = 80_000;
const hex = b => b.toString(16).padStart(2, "0");
const u16 = (bytes, pos) => bytes[pos] + bytes[pos + 1] * 256;
const key = (iface, handle) => iface + "/" + (handle & 0xfff);

function close(session) {
  if (session.parts.some(Boolean)) session.error ||= "A packet fragment is missing.";
  session.parts.fill(null);
}

// HCI connection handles can be reused. A connection event always opens a new
// record, and its role (not the H4 direction field) identifies the device leg.
export function readConnections(buffer) {
  const active = new Map();
  const connections = [];
  let orphaned = 0, excluded = 0, records = 0;
  const summary = readCapture(buffer, (packet, meta) => {
    const { ifaceId, frame, time, received } = meta;
    if (packet[0] === 4 && received) {
      const event = packet[1];
      if (event === 0x3e && [1, 10, 41].includes(packet[3]) && packet[4] === 0) {
        if (packet.length < (packet[3] === 1 ? 22 : 34)) throw new Error("Incomplete connection event.");
        const id = key(ifaceId, u16(packet, 5));
        if (active.has(id)) {
          close(active.get(id));
          active.get(id).error ||= "The connection ended without a disconnect event.";
        }
        if (connections.length + excluded >= MAX_CONNECTIONS)
          throw new Error("Too many connections. Select a shorter recording.");
        const mac = Array.from(packet.subarray(9, 15), hex).reverse().join(":").toUpperCase();
        const session = { frame, start: time, end: time, mac, addressType: packet[8],
          central: packet[7] === 0, parts: [null, null], events: [], error: "" };
        active.set(id, session);
        if (session.central) connections.push(session);
        else excluded++;
        return;
      }
      if ((event === 5 || event === 8 || event === 0x59) && packet[3] === 0) {
        if (packet.length < 7) throw new Error("Incomplete link event.");
        const id = key(ifaceId, u16(packet, 4)), session = active.get(id);
        if (!session) return;
        if (event === 5) {
          session.end = time;
          close(session);
          active.delete(id);
        } else if (packet[6]) {
          session.error = "Encrypted connections are unsupported.";
        }
      }
      return;
    }
    if (packet[0] !== 2) return;
    const header = u16(packet, 1), session = active.get(key(ifaceId, header));
    if (!session) { orphaned++; return; }
    if (!session.central || session.error) return;
    if (time < session.end) { session.error = "Packets are out of timestamp order."; return; }
    session.end = time;
    const direction = Number(received), flag = (header >> 12) & 3;
    const fragment = packet.subarray(5);
    let part = session.parts[direction];
    if (flag === 1) {
      if (!part || !fragment.length) { session.error = "Missing first packet fragment."; return; }
    } else {
      if (part || flag === 3 || fragment.length < 4 || header & 0xc000) {
        session.error = "Invalid or incomplete ACL fragments.";
        return;
      }
      const size = u16(fragment, 0) + 4;
      if (size > MAX_PDU + 4 || size === 4) { session.error = "Unsupported L2CAP length."; return; }
      part = { data: new Uint8Array(size), length: 0, frame, time, received };
      session.parts[direction] = part;
    }
    if (part.length + fragment.length > part.data.length) {
      session.error = "Packet length exceeds its L2CAP frame.";
      return;
    }
    part.data.set(fragment, part.length);
    part.length += fragment.length;
    if (part.length !== part.data.length) return;
    session.parts[direction] = null;
    const cid = u16(part.data, 2);
    if (cid === 6) { session.error = "Pairing or authentication traffic is unsupported."; return; }
    if (cid === 5) return; // LE signalling is managed by the live stack.
    if (cid !== 4) { session.error = "Only ordinary ATT connections are supported."; return; }
    if (session.events.length >= MAX_EVENTS || ++records > MAX_RECORDS) {
      throw new Error("The recording has too many events. Record one short action.");
    }
    session.events.push({ ...part, data: part.data.subarray(4) });
  });
  for (const session of active.values()) close(session);
  if (!connections.length) throw new Error(orphaned ?
    "The connection start is missing. Begin recording before connecting." :
    "No ESP32 client connection was found in this capture.");
  if (orphaned) summary.warnings.push("Traffic outside known connections was excluded.");
  return { ...summary, connections, excluded };
}
