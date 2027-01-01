export const PROFILE_BYTES = 16384;
export const MAX_STEPS = 64;
export const MAX_VALUE = 244;
export const MAX_NAME = 63;
const UUID = /^(?:[a-f0-9]{4}|[a-f0-9]{8}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
export const MAC = /^(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}$/;
const CONTROL = /\p{Cc}/u;
const bytes = text => new TextEncoder().encode(text).length;

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

function object(value, allowed, where) {
  ensure(value && typeof value === "object" && !Array.isArray(value), where + " must be an object.");
  ensure(Object.keys(value).every(key => allowed.includes(key)), where + " has unsupported fields.");
}

function validName(name) {
  return typeof name === "string" && name.trim() && !CONTROL.test(name) && bytes(name) <= MAX_NAME;
}

const fields = {
  delay: ["ms"], subscribe: ["mode", "ms"], read: ["descriptor", "value", "ms"],
  write: ["descriptor", "mode", "value", "ms"], expect: ["mode", "ms", "value"],
};
function validateStep(step, n) {
  const where = "Step " + (n + 1);
  const { op, service, characteristic, descriptor, value, mode, ms } = step || {};
  ensure(typeof op === "string" && Object.hasOwn(fields, op), where + " has an unsupported operation.");
  object(step, ["op", ...(op === "delay" ? [] : ["service", "characteristic"]), ...fields[op]], where);
  if (op === "delay" || ms !== undefined) {
    ensure(Number.isInteger(ms) && ms >= 1 && ms <= 30000, where + " requires 1–30,000 ms.");
  }
  if (op === "delay") return;
  ensure([service, characteristic, ...(descriptor === undefined ? [] : [descriptor])]
    .every(s => typeof s === "string" && UUID.test(s)), where + " needs valid lowercase UUIDs.");
  if (descriptor !== undefined) {
    ensure(!/^(?:0000)?2902(?:-0000-1000-8000-00805f9b34fb)?$/.test(descriptor),
      where + " must use a subscription for client configuration.");
  }
  if (op === "subscribe" || op === "expect") {
    ensure(["notify", "indicate"].includes(mode) || op === "subscribe" && mode === "both",
      where + " needs a supported update mode.");
  }
  if (op === "write") {
    ensure(["command", "request"].includes(mode), where + " needs a write mode.");
    ensure(!descriptor || mode === "request", where + " needs an acknowledged descriptor write.");
  }
  if (op === "write" || value !== undefined) {
    ensure(typeof value === "string" && /^(?:[0-9a-f]{2})*$/.test(value) &&
      value.length <= MAX_VALUE * 2, where + " requires lowercase hexadecimal data up to 244 bytes.");
  }
}

export function validateProfile(profile) {
  object(profile, ["version", "name", "target", "setup", "steps"], "Action file");
  ensure(profile.version === 1, "Unsupported action file version. Open a version 1 .gatt.json file.");
  ensure(validName(profile.name), "Use a non-empty action name up to " + MAX_NAME + " UTF-8 bytes.");
  if (profile.target !== undefined) {
    const target = profile.target;
    object(target, ["name", "mac"], "Device hint");
    ensure((!Object.hasOwn(target, "name") || target.name === "" || validName(target.name)) &&
      (!Object.hasOwn(target, "mac") || typeof target.mac === "string" && MAC.test(target.mac)),
      "Invalid recorded device hint.");
  }
  ensure(Array.isArray(profile.setup) && Array.isArray(profile.steps) && profile.steps.length,
    "An action needs setup and a non-empty sequence.");
  ensure(profile.setup.length + profile.steps.length <= MAX_STEPS,
    "This sequence exceeds 64 steps. Record one short action or trim the range.");
  const all = [...profile.setup, ...profile.steps];
  all.forEach(validateStep);
  ensure(profile.steps.some(s => s.op === "write" || s.op === "read"),
    "Include at least one application read or write.");
  const subscriptions = new Map();
  let waits = 0;
  for (const step of all) {
    const id = step.service + "/" + step.characteristic;
    if (step.op === "subscribe") subscriptions.set(id, step.mode);
    if (step.op === "expect") {
      ensure([step.mode, "both"].includes(subscriptions.get(id)),
        "A required update has no matching earlier subscription.");
    }
    waits += step.op === "expect" ? step.ms ?? 5000 : step.op === "delay" ? step.ms : 0;
  }
  ensure(waits <= 120000, "The sequence exceeds the two-minute replay limit.");
  ensure(bytes(JSON.stringify(profile)) <= PROFILE_BYTES, "This action exceeds 16 KiB.");
  return profile;
}

export function parseProfile(text) {
  ensure(bytes(text) <= PROFILE_BYTES, "Open an action file up to 16 KiB.");
  let action;
  try { action = JSON.parse(text); }
  catch { throw new Error("The selected file is not valid JSON."); }
  // JSON.parse silently takes the last of two duplicate properties. The board
  // rejects those files. Check keys, including escaped spellings, before saving.
  const keys = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const literal = token[0];
    if (literal === "{") keys.push(new Set());
    else if (literal === "}") keys.pop();
    else if (/^\s*:/.test(text.slice(token.index + literal.length))) {
      const key = JSON.parse(literal), objectKeys = keys.at(-1);
      ensure(!objectKeys.has(key), "The action file contains a duplicate field.");
      objectKeys.add(key);
    }
  }
  return validateProfile(action);
}

export function actionFilename(name) {
  const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  return (slug || "action") + ".gatt.json";
}

export function stepDescription(step) {
  switch (step.op) {
  case "read": return step.value !== undefined ? "Read and verify" : "Read";
  case "write": return step.mode === "command" ? "Write without reply" : "Write and wait for acknowledgement";
  case "subscribe": return step.mode === "both" ? "Enable notifications and indications" :
    step.mode === "notify" ? "Enable notifications" : "Enable indications";
  case "delay": return "Wait " + step.ms + " ms";
  case "expect": return (step.value !== undefined ? "Verify " : "Wait for ") +
    (step.mode === "notify" ? "notification" : "indication");
  default: return "Unsupported step";
  }
}
