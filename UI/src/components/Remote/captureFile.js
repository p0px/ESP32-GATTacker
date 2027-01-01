// PCAPNG as written by components/pcapng/pcap.c. Only H4 with direction
// (link type 201) is accepted. Never infer HCI direction from an ATT opcode.
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_PACKETS = 150_000;
const MAX_BLOCKS = 170_000;
const padded = n => Math.ceil(n / 4) * 4;

function requireCapture(condition, message) {
  if (!condition) throw new Error(message);
}

export function readCapture(buffer, onPacket) {
  requireCapture(buffer instanceof ArrayBuffer && buffer.byteLength <= MAX_CAPTURE_BYTES,
    "Select a PCAPNG capture up to 8 MiB.");
  const data = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  requireCapture(bytes.length >= 28 && data.getUint32(0) === 0x0a0d0d0a,
    "Choose an ESP32 PCAPNG capture. Classic PCAP and radio captures are unsupported.");
  const little = data.getUint32(8) === 0x4d3c2b1a;
  const word = offset => data.getUint16(offset, little);
  const long = offset => data.getUint32(offset, little);
  requireCapture(long(8) === 0x1a2b3c4d && word(12) === 1,
    "Unsupported PCAPNG byte order or version.");

  function options(start, end, visit) {
    for (let at = start; at < end;) {
      requireCapture(at + 4 <= end, "Truncated PCAPNG option.");
      const key = word(at), length = word(at + 2);
      at += 4;
      requireCapture(at + padded(length) <= end, "Malformed PCAPNG option.");
      if (key === 0) {
        requireCapture(!length && at === end, "Invalid end of PCAPNG options.");
        return;
      }
      visit(key, at, length);
      at += padded(length);
    }
  }
  const checkLoss = (at, length) => {
    requireCapture(length === 8 && data.getBigUint64(at, little) === 0n,
      "The recorder reported dropped packets. Record again without packet loss.");
  };
  const interfaces = [];
  let packets = 0, blocks = 0;
  for (let offset = 0; offset < bytes.length;) {
    requireCapture(++blocks <= MAX_BLOCKS && offset + 12 <= bytes.length,
      "The capture has too many blocks or ends before the last block.");
    const type = long(offset), size = long(offset + 4);
    const end = offset + size - 4;
    requireCapture(size >= 12 && size % 4 === 0 && end + 4 <= bytes.length && long(end) === size,
      "Invalid PCAPNG block length. Check that the recording finished.");
    if (type === 0x0a0d0d0a) {
      requireCapture(offset === 0 && size >= 28, "Select a single PCAPNG section.");
    } else if (type === 1) {
      requireCapture(size >= 20 && interfaces.length < 8, "Invalid PCAPNG interface block.");
      requireCapture(word(offset + 8) === 201,
        "This capture is not ESP32 HCI traffic with direction (link type 201).");
      const iface = { snaplen: long(offset + 12), tick: 0.001, final: false };
      options(offset + 16, end, (key, at, length) => {
        if (key !== 9) return;
        requireCapture(length === 1, "Invalid timestamp resolution.");
        const resolution = bytes[at];
        iface.tick = 1000 / (resolution & 128 ? 2 ** (resolution & 127) : 10 ** resolution);
      });
      interfaces.push(iface);
    } else if (type === 5 || type === 6) {
      requireCapture(size >= (type === 5 ? 24 : 32), "Truncated PCAPNG data block.");
      const ifaceId = long(offset + 8), iface = interfaces[ifaceId];
      requireCapture(iface, "The capture refers to an unknown interface.");
      if (type === 5) {
        options(offset + 20, end, (key, at, length) => {
          if (key === 5 || key === 7) checkLoss(at, length);
          if (key === 1) {
            const note = new TextDecoder().decode(bytes.subarray(at, at + Math.min(100, length)));
            requireCapture(!note.startsWith("Interrupted capture"),
              "The capture was interrupted. Record again from before connection.");
          }
        });
        iface.final = true;
      } else {
        requireCapture(++packets <= MAX_PACKETS, "Too many packets. Choose a shorter recording.");
        const captured = long(offset + 20), original = long(offset + 24);
        const start = offset + 28;
        requireCapture(captured >= 7 && captured <= 1033 && captured === original &&
          (!iface.snaplen || captured <= iface.snaplen) && start + padded(captured) <= end,
          "A captured HCI packet is truncated or too large.");
        const direction = data.getUint32(start); // Direction is always network byte order.
        requireCapture(direction <= 1, "Missing HCI packet direction.");
        const h4 = bytes.subarray(start + 4, start + captured);
        const expectedLength = h4[0] === 1 ? h4[3] + 4 :
          h4[0] === 2 ? h4[3] + 256 * h4[4] + 5 : h4[0] === 4 ? h4[2] + 3 : -1;
        requireCapture(h4.length === expectedLength, "Invalid or unsupported HCI packet.");
        options(start + padded(captured), end, (key, at, length) => {
          if (key === 4) checkLoss(at, length);
        });
        const ticks = long(offset + 12) * 0x100000000 + long(offset + 16);
        const time = ticks * iface.tick;
        requireCapture(Number.isFinite(time) && time <= Number.MAX_SAFE_INTEGER,
          "The recording timestamp is out of range.");
        iface.final = false;
        onPacket(h4, { ifaceId, frame: packets, time, received: Boolean(direction) });
      }
    } else {
      requireCapture(type !== 2 && type !== 3, "Only enhanced PCAPNG packet blocks are supported.");
    }
    offset += size;
  }
  requireCapture(packets > 0, "The selected recording contains no packets.");
  return { packets, warnings: interfaces.every(iface => iface.final) ? [] :
    ["The capture has no final loss counters. Verify that recording finished."] };
}
