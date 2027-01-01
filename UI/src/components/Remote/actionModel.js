import { MAX_STEPS, MAC, validateProfile } from "./profile.js";

const STORAGE_KEY = "gattacker.remote.v1";
export function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n => n.toString(16).padStart(2, "0")).join("");
}

export function loadActions() {
  try {
    const entries = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(entries)) throw new Error();
    return { entries: entries.map(({ id, profile }) => {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error();
      return { id, profile: validateProfile(profile) };
    }) };
  } catch {
    return { entries: [], error: "Saved actions could not be opened. Browser storage will be left untouched." };
  }
}

export function storeActions(entries) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
}

export function initialRange(session) {
  const events = session.events;
  // Boundaries are expressed as indices into the original operation list.
  // Keep every supported operation by default. A manual trim can retain an
  // earlier prefix as initialization, even when that prefix contains writes.
  return { setupEnd: session.first ?? 0, first: session.first ?? 0, last: events.length - 1,
    preserveTiming: true };
}

export function captureDraft(capture, filename) {
  const index = Math.max(0, capture.connections.findIndex(session => !session.error));
  return { capture, filename, index, name: "", trim: false, range: initialRange(capture.connections[index]) };
}

export function buildAction(session, range, name) {
  if (session.error) throw new Error(session.error);
  const { first, last, setupEnd, preserveTiming } = range;
  const events = session.events;
  if (![first, last, setupEnd].every(Number.isInteger) ||
      setupEnd < 0 || first < setupEnd || last < first || last >= events.length)
    throw new Error("Select a complete sequence after the retained setup.");
  const setup = [], steps = [];
  let end = 0;
  let previous, previousDestination, previousTime;
  for (let index = 0; index <= last; index++) {
    if (index >= setupEnd && index < first) continue;
    const event = events[index];
    const destination = index < setupEnd ? setup : steps;
    // A changing status can produce several updates for one command. Require
    // one reply per consecutive burst, while retaining time until the next send.
    if (event.step.op === "expect" && previous?.op === "expect" &&
        previousDestination === destination && previous.service === event.step.service &&
        previous.characteristic === event.step.characteristic && previous.mode === event.step.mode &&
        event.time - previousTime <= 250)
      continue;
    // Do not wait for time that was deliberately trimmed out. Expectations
    // already wait for live events. Do not add their captured latency twice.
    const gap = index === 0 || index === first && setupEnd < first ? 0 : event.time - end;
    if (preserveTiming && gap >= 30 && event.step.op !== "expect") {
      if (gap > 30000) throw new Error("A pause exceeds 30 seconds. Trim the range or exclude pauses.");
      destination.push({ op: "delay", ms: gap });
    }
    const step = { ...event.step };
    if (step.op === "expect") {
      if (gap > 30000) throw new Error("A captured reply took more than 30 seconds.");
      if (gap > 4000) step.ms = Math.min(30000, Math.ceil(gap) + 1000);
    }
    destination.push(step);
    previous = event.step;
    previousDestination = destination;
    previousTime = event.time;
    if (setup.length + steps.length > MAX_STEPS)
      throw new Error("More than 64 steps. Trim the range or record a shorter action.");
    end = Math.max(end, event.finished);
  }
  return validateProfile({ version: 1, name: name.trim(), target: { mac: session.mac }, setup, steps });
}

export function deviceList(results, suggestion) {
  return results.filter(device => typeof device.mac === "string" && MAC.test(device.mac))
    .map(device => ({ ...device, mac: device.mac.toUpperCase() }))
    .sort((a, b) => Number(b.mac === suggestion) - Number(a.mac === suggestion) || b.rssi - a.rssi);
}

const labels = { connecting: "Connecting…", discovering: "Checking device…", setup: "Preparing…",
  sending: "Sending…", waiting: "Waiting for reply…", cancelled: "Replay cancelled",
  failed: "Replay failed", completed: "Sequence completed" };
export function jobActive(state) {
  return ["connecting", "discovering", "setup", "sending", "waiting"].includes(state);
}
export function jobLabel(status, job, selected) {
  if (!job || !selected || selected.id !== job.id || selected.mac !== job.mac) return "No replay yet";
  if (!status || status.boot_id !== job.boot || status.request_id !== job.requestId)
    return "Outcome unknown";
  if (status.state === "completed" && status.result === "sent") return "Sent";
  return labels[status.state] || "Outcome unknown";
}

export function boardBlock(board, status, availability) {
  if (!board.connected || availability === "offline") return "offline";
  if (availability === "unsupported") return "unsupported";
  if (board.state < 0 || !status) return "checking";
  if (board.state >= 3) return "proxy";
  if (status.owner === "flipper" && (status.connected || jobActive(status.state))) return "flipper";
  return "";
}
