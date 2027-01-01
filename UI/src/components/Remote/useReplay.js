import { useCallback, useEffect, useRef, useState } from "react";
import { jobActive, randomId } from "./actionModel.js";
import { readJob, writeJob, ownsReplay } from "./jobStore.js";

// Retain ownership when navigating within this tab. An unrelated controller
// or a board reboot invalidates ownership through request_id and boot_id.
let lastJob = readJob();
function remember(job) { lastJob = job; writeJob(job); return job; }
class RejectedRequest extends Error {}

// Mutating requests run exactly once from user gestures. Only status reads
// are polled. A lost transport response must never trigger another write.
async function request(path, body, signal) {
  const timeout = AbortSignal.timeout(7000);
  const response = await fetch("/api/replay/" + path, {
    method: body ? "POST" : "GET", cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const result = await response.json().catch(() => null);
  if (path === "status" && (response.status === 404 || response.ok && result?.capability !== "replay_v1"))
    return null;
  if (!response.ok) {
    const message = result?.error || "The board rejected the request.";
    if ([400, 403, 409].includes(response.status)) throw new RejectedRequest(message);
    throw new Error(message);
  }
  if (typeof result?.state !== "string") throw new Error("No replay status received.");
  return result;
}

export function useReplay() {
  const [status, setStatus] = useState(null);
  const [availability, setAvailability] = useState("checking");
  const [job, setJob] = useState(() => lastJob);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);
  const awaitingStatus = useRef(false);
  const revision = useRef(0);
  const [pollId, setPollId] = useState(0);
  const refresh = useCallback(() => setPollId(i => i + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    const poll = async () => {
      const generation = revision.current;
      const current = () => !controller.signal.aborted && generation === revision.current;
      let delay = 1500;
      try {
        if (busy.current) return;
        const result = await request("status", null, controller.signal);
        if (!current()) return;
        if (awaitingStatus.current && result) {
          awaitingStatus.current = false;
          setPending("");
          if (lastJob && result.request_id === lastJob.requestId && result.boot_id === lastJob.boot)
            setError("");
        }
        setAvailability(result ? "online" : "unsupported");
        setStatus(result);
        if (jobActive(result?.state)) delay = 350;
        if (!result) delay = 10000;
      } catch {
        if (current()) { setStatus(null); setAvailability("offline"); }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, delay);
      }
    };
    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pollId]);

  const send = async (path, entry, device) => {
    if (busy.current || awaitingStatus.current || !status) return;
    if (path === "run" && (jobActive(status.state) || !entry || !device)) return;
    if (path === "cancel" && (!ownsReplay(job, status) || !jobActive(status.state))) return;
    busy.current = true;
    revision.current++;
    setPending(path);
    setError("");
    let body = {};
    if (path === "run") {
      const requestId = randomId();
      body = { profile: entry.profile, mac: device.mac, request_id: requestId };
      setJob(remember({ id: entry.id, mac: device.mac, requestId, boot: status.boot_id }));
    } else if (path === "cancel") body = { request_id: job.requestId };
    else if (path === "disconnect" && status.request_id) body = { request_id: status.request_id };
    try {
      const result = await request(path, body);
      if (path === "run" && (result.request_id !== body.request_id || result.boot_id !== status.boot_id))
        throw new Error("The run response did not match this request.");
      setStatus(result);
      if (path === "disconnect") setJob(remember(null));
    } catch (failure) {
      if (path === "run" && !(failure instanceof RejectedRequest)) {
        // The POST may have started a real job. Invalidate the previous idle
        // snapshot until a later GET resolves ownership and current state.
        awaitingStatus.current = true;
        setStatus(null);
        setAvailability("checking");
        setError("Board reply lost. Check the device before replaying.");
      } else {
        if (path === "run") setJob(remember(null));
        setError(failure.message);
      }
    } finally {
      busy.current = false;
      setPending(awaitingStatus.current ? "reconciling" : "");
      refresh();
    }
  };
  return { status, pending, job, error, availability, send, refresh,
    canCancel: ownsReplay(job, status) && jobActive(status?.state) };
}
