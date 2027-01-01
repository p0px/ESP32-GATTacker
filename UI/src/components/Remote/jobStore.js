const KEY = "gattacker.remote.job.v1";

export function readJob() {
  try {
    const job = JSON.parse(sessionStorage.getItem(KEY) || "null");
    return job && /^[0-9a-f]{32}$/.test(job.id) &&
      /^[0-9a-f]{32}$/.test(job.requestId) &&
      /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(job.mac) &&
      Number.isInteger(job.boot) && job.boot >= 0 && job.boot <= 0xffffffff ? job : null;
  } catch { return null; }
}

export function writeJob(job) {
  try {
    if (job) sessionStorage.setItem(KEY, JSON.stringify(job));
    else sessionStorage.removeItem(KEY);
  } catch { /* The in-memory job still supports cancellation in this page. */ }
}

export function ownsReplay(job, status) {
  return Boolean(job && status?.owner === "web" &&
    job.requestId === status.request_id && job.boot === status.boot_id);
}
