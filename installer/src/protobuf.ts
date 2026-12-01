/** Minimal protobuf wire helpers for the Flipper's documented RPC messages. */

export type Field = {
  tag: number;
  wire: number;
  value: number | Uint8Array;
};

export type RpcResponse = {
  id: number;
  status: number;
  hasNext: boolean;
  contentTag: number;
  content: Uint8Array;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function varint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid protobuf integer");
  const bytes: number[] = [];
  do {
    const next = value % 128;
    value = Math.floor(value / 128);
    bytes.push(next | (value ? 0x80 : 0));
  } while (value);
  return Uint8Array.from(bytes);
}

export function intField(tag: number, value: number): Uint8Array {
  return concat([varint(tag * 8), varint(value)]);
}

export function bytesField(tag: number, value: Uint8Array): Uint8Array {
  return concat([varint(tag * 8 + 2), varint(value.length), value]);
}

export function textField(tag: number, value: string): Uint8Array {
  return bytesField(tag, encoder.encode(value));
}

function readVarint(bytes: Uint8Array, start: number): [number, number] | null {
  let value = 0;
  let scale = 1;
  for (let index = start; index < bytes.length && index < start + 10; index++) {
    const byte = bytes[index];
    value += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return [value, index + 1];
    scale *= 128;
  }
  if (bytes.length >= start + 10) throw new Error("Invalid protobuf varint");
  return null;
}

export function decodeFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) throw new Error("Truncated protobuf field");
    const tag = Math.floor(key[0] / 8);
    const wire = key[0] % 8;
    offset = key[1];
    if (!tag) throw new Error("Invalid protobuf tag");
    if (wire === 0) {
      const value = readVarint(bytes, offset);
      if (!value) throw new Error("Truncated protobuf integer");
      fields.push({ tag, wire, value: value[0] });
      offset = value[1];
    } else if (wire === 2) {
      const length = readVarint(bytes, offset);
      if (!length || length[1] + length[0] > bytes.length) {
        throw new Error("Truncated protobuf bytes");
      }
      offset = length[1];
      fields.push({ tag, wire, value: bytes.slice(offset, offset + length[0]) });
      offset += length[0];
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > bytes.length) throw new Error("Truncated protobuf fixed field");
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

export function numberField(fields: Field[], tag: number): number | undefined {
  const field = fields.find((item) => item.tag === tag && item.wire === 0);
  return typeof field?.value === "number" ? field.value : undefined;
}

export function dataField(fields: Field[], tag: number): Uint8Array | undefined {
  const field = fields.find((item) => item.tag === tag && item.wire === 2);
  return field?.value instanceof Uint8Array ? field.value : undefined;
}

export function stringField(fields: Field[], tag: number): string | undefined {
  const bytes = dataField(fields, tag);
  return bytes ? decoder.decode(bytes) : undefined;
}

export function encodeRequest(
  id: number,
  contentTag: number,
  content: Uint8Array,
  hasNext = false,
): Uint8Array {
  const message = concat([
    intField(1, id),
    ...(hasNext ? [intField(3, 1)] : []),
    bytesField(contentTag, content),
  ]);
  return concat([varint(message.length), message]);
}

export function takeFrame(buffer: Uint8Array): [RpcResponse, Uint8Array] | null {
  const header = readVarint(buffer, 0);
  if (!header) return null;
  const [length, start] = header;
  if (length > 4096) throw new Error("Flipper RPC frame is too large");
  if (start + length > buffer.length) return null;
  const fields = decodeFields(buffer.subarray(start, start + length));
  const content = fields.find((field) => field.wire === 2 && field.tag > 4);
  const response: RpcResponse = {
    id: numberField(fields, 1) ?? 0,
    status: numberField(fields, 2) ?? 0,
    hasNext: !!numberField(fields, 3),
    contentTag: content?.tag ?? 0,
    content: content?.value instanceof Uint8Array ? content.value : new Uint8Array(),
  };
  return [response, buffer.slice(start + length)];
}
