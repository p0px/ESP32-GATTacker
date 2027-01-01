import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle,
  LinearProgress, Paper, Stack, TextField, Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import BluetoothIcon from "@mui/icons-material/Bluetooth";
import DownloadIcon from "@mui/icons-material/Download";
import { useBoard } from "../BLE/BoardSessionProvider.jsx";
import { boardBlock, captureDraft, deviceList, jobActive, loadActions, randomId, storeActions } from "./actionModel.js";
import { PROFILE_BYTES, actionFilename, parseProfile, validateProfile } from "./profile.js";
import { MAX_CAPTURE_BYTES } from "./captureFile.js";
import { CaptureEditor } from "./CaptureEditor.jsx";
import { ActionLibrary, RemotePanel } from "./RemotePanel.jsx";
import { useReplay } from "./useReplay.js";

// Retain an in-progress review and the explicit device selection across SPA
// navigation. Never write recordings or the current session to localStorage.
const memory = { draft: null, selected: "", device: null };
function usePageValue(key) {
  const [value, setValue] = useState(() => memory[key]);
  return [value, next => { memory[key] = next; setValue(next); }];
}

function exportAction(profile) {
  const data = JSON.stringify(validateProfile(profile));
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = actionFilename(profile.name);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

const blockedText = {
  offline: "ESP32 unavailable. Reconnect to the board network.",
  unsupported: "This firmware does not support Remote. Update the ESP32 firmware and check again.",
  proxy: "A proxy session is active. Finish that session before replaying.",
  flipper: "The Flipper controls this connection. Disconnect there before using Remote.",
  checking: "Checking ESP32 support…",
};

function Targets({ devices, suggestion, scanning, onChoose, onScan, onBack, disabled }) {
  return <Paper variant="outlined" sx={{ p: 2, minWidth: 0 }}>
    <Stack gap={1.5}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap">
        <Button startIcon={<ArrowBackIcon />} onClick={onBack}>Back</Button>
        <Typography>Choose device</Typography>
        <Button onClick={onScan} disabled={disabled || scanning}>Scan again</Button>
      </Stack>
      {scanning ? <>
        <LinearProgress aria-label="Scanning for devices" />
        <Typography variant="body2">Scanning for devices…</Typography>
      </> : <>
        {!devices.length && <Typography variant="body2">
          No devices found. Check that your device is advertising, then scan again.
        </Typography>}
        {devices.map(device =>
          <Button key={device.mac} onClick={() => onChoose(device)} disabled={disabled}
            variant="outlined" startIcon={<BluetoothIcon />} sx={{
              minHeight: 64, textTransform: "none", textAlign: "left", gap: 1,
              justifyContent: "flex-start", borderColor: "divider", color: "text.primary",
            }}>
            <Box sx={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
              <Typography>{device.name || "Unnamed device"}</Typography>
              <Typography variant="caption" color="text.secondary">
                {device.mac}{suggestion === device.mac && " · Suggested"}
              </Typography>
            </Box>
            {Number.isFinite(device.rssi) && <Typography variant="caption">{device.rssi} dBm</Typography>}
          </Button>)}
        <Typography variant="caption" color="text.secondary">
          Check the address. The device is checked for compatibility when you press Replay.
        </Typography>
      </>}
    </Stack>
  </Paper>;
}

export default function Remote() {
  const board = useBoard();
  const replay = useReplay();
  const navigate = useNavigate(), location = useLocation();
  const [library, setLibrary] = useState(loadActions);
  const [selected, setSelected] = usePageValue("selected");
  const [draft, setDraft] = usePageValue("draft");
  const [choice, setChoice] = usePageValue("device");
  const [view, setView] = useState("remote");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [modal, setModal] = useState("");
  const [name, setName] = useState("");
  const [reading, setReading] = useState(false);
  const [scanBefore, setScanBefore] = useState(null);
  const worker = useRef(null);
  const profileFile = useRef(null), captureFile = useRef(null);
  const { status, pending, availability } = replay;
  const block = boardBlock(board, status, availability);
  const entry = library.entries.find(a => a.id === selected);
  const device = choice && (!status || choice.boot === status.boot_id) ? choice : null;
  const locked = reading || Boolean(pending) || jobActive(status?.state);
  const scanning = board.state === 1 || board.pending === "scan" ||
    scanBefore === board.resultsRevision && !board.error;
  const disabled = locked || Boolean(block || board.pending || board.state === 1);
  const suggestion = choice?.mac || entry?.profile.target?.mac?.toUpperCase();

  useEffect(() => () => worker.current?.terminate(), []);
  useEffect(() => {
    // Clicking Remote while reviewing leaves the draft available for Resume.
    setView("remote");
  }, [location.key]);

  function scan() {
    if (disabled) return;
    setScanBefore(board.resultsRevision);
    setView("targets");
    board.send("scan");
  }
  function openAction(id) {
    setSelected(id);
    setView("remote");
    if (!device && !disabled && !status?.connected) scan();
  }
  function persist(entries) {
    if (library.error) throw new Error(library.error);
    try { storeActions(entries); }
    catch { throw new Error("Cannot save actions in this browser. Check storage permissions and space."); }
    setLibrary({ entries });
  }
  function save(profile, source) {
    try {
      const next = { id: randomId(), profile: validateProfile(profile) };
      persist([next, ...library.entries]);
      if (source === "capture") setDraft(null);
      setError("");
      setNotice("Action saved in this browser.");
      openAction(next.id);
    } catch (failure) { setError(failure.message); }
  }
  async function openFile(event) {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    try {
      if (file.size > PROFILE_BYTES) throw new Error("Open an action file up to 16 KiB.");
      save(parseProfile(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())), "file");
    } catch (failure) { setError(failure.message); }
  }
  function readCapture(event) {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_CAPTURE_BYTES) { setError("Choose a PCAPNG recording up to 8 MiB."); return; }
    setError("");
    setNotice("");
    setReading(true);
    const finish = failure => {
      worker.current?.terminate();
      worker.current = null;
      setReading(false);
      if (failure) setError(failure);
    };
    try {
      const decoder = new Worker(new URL("./capture.worker.js", import.meta.url), { type: "module" });
      worker.current = decoder;
      decoder.onerror = () => finish("The capture reader could not start. Reload this page and try again.");
      decoder.onmessage = ({ data }) => {
        finish(data.error);
        if (data.capture) {
          setDraft(captureDraft(data.capture, file.name));
          setView("editor");
        }
      };
      file.arrayBuffer().then(buffer => {
        if (worker.current === decoder) decoder.postMessage(buffer, [buffer]);
      }).catch(() => finish("Could not read the selected file."));
    } catch { finish("The browser could not start the capture reader."); }
  }
  function command(action) {
    setError("");
    if (action === "library") { setView("library"); return; }
    if (action === "targets") {
      if (board.state === 2 && board.results.length) setView("targets");
      else scan();
      return;
    }
    if (action === "run" || action === "cancel") {
      if (action === "run" && disabled) return;
      setNotice("");
      replay.send(action, entry, device);
      return;
    }
    if (action === "export") {
      exportAction(entry.profile);
      setNotice("Copy " + actionFilename(entry.profile.name) + " to Flipper SD. Open Remote to select it.");
      return;
    }
    setName(entry.profile.name);
    setModal(action);
  }
  function confirm() {
    try {
      if (modal === "rename") {
        const changed = validateProfile({ ...entry.profile, name: name.trim() });
        persist(library.entries.map(a => a.id === entry.id ? { ...entry, profile: changed } : a));
      } else if (modal === "delete") {
        persist(library.entries.filter(a => a.id !== entry.id));
        setSelected("");
        setNotice("");
      } else if (modal === "disconnect") replay.send("disconnect");
      setModal("");
      setError("");
    } catch (failure) { setError(failure.message); }
  }

  const editor = draft && view === "editor";
  const libraryOnly = !entry || view === "library";
  const errorMessage = error || library.error || replay.error || board.error;
  return <Stack gap={2} sx={{
    "& .MuiButton-root": { minHeight: { xs: 44, sm: 36 } },
    "& .MuiAlert-message": { overflowWrap: "anywhere" },
  }}>
    <input hidden type="file" accept=".json,application/json" aria-label="Open action file"
      ref={profileFile} onChange={openFile} />
    <input hidden type="file" accept=".pcapng" aria-label="Open PCAPNG"
      ref={captureFile} onChange={readCapture} />
    {!editor && <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
      <Typography variant="h5" component="h1">Remote</Typography>
      <Button variant="outlined" startIcon={<AddIcon />} disabled={locked}
        onClick={() => draft ? setView("editor") : captureFile.current.click()}>
        {draft ? "Resume draft" : "From capture"}
      </Button>
    </Stack>}
    {reading && <LinearProgress aria-label="Opening recording" />}
    {replay.canCancel && (editor || libraryOnly || view !== "remote" ||
      entry?.id !== replay.job.id || device?.mac !== replay.job.mac) &&
      <Alert severity="info" action={<Button disabled={Boolean(pending)}
        onClick={() => replay.send("cancel")}>Cancel replay</Button>}>
        Replay in progress on {status.mac} · Step {status.step} of {status.total}
      </Alert>}
    {errorMessage && !modal && <Alert severity="error">{errorMessage}</Alert>}
    {editor ? <CaptureEditor draft={draft} setDraft={setDraft}
      onClose={() => setView("remote")} onSave={profile => save(profile, "capture")} /> : <>
      {block && <Alert severity={block === "checking" ? "info" : "warning"}
        action={block !== "checking" && <Button
          onClick={() => block === "proxy" ? navigate("/home") : replay.refresh()}>
          {block === "proxy" ? "Open Home" : "Check again"}
        </Button>}>
        {blockedText[block]}
      </Alert>}
      {choice && status && !device && <Alert severity="warning">
        The ESP32 restarted. Scan again and choose the device before replaying.
      </Alert>}
      {status?.connected && !device && status.owner === "web" && <Alert severity="info">
        The ESP32 is connected to {status.mac}. Starting a new scan closes that link.
      </Alert>}
      {notice && entry && <Alert severity="success"
        action={<Button startIcon={<DownloadIcon />} onClick={() => command("export")}>Export file</Button>}>
        {notice}
      </Alert>}
      {libraryOnly && entry && <Box>
        <Button onClick={() => setView("remote")} startIcon={<ArrowBackIcon />}>Back to remote</Button>
      </Box>}
      <Box sx={{ display: "grid", alignItems: "start", gap: 2, width: "100%",
        gridTemplateColumns: libraryOnly ? "minmax(0, 1fr)" :
          { xs: "minmax(0, 1fr)", md: "minmax(240px, 28%) minmax(0, 1fr)" } }}>
        <Box sx={{ display: libraryOnly ? "block" : { xs: "none", md: "block" },
          minWidth: 0, width: "100%", maxWidth: libraryOnly ? 760 : undefined, mx: "auto" }}>
          <ActionLibrary entries={library.entries} selected={selected} disabled={locked}
            onOpen={id => { setNotice(""); openAction(id); }} onFile={() => profileFile.current.click()} />
        </Box>
        {!libraryOnly && (view === "targets" ?
          <Targets devices={deviceList(board.results, suggestion)} suggestion={suggestion}
            scanning={scanning} disabled={disabled} onScan={scan}
            onBack={() => setView("remote")} onChoose={next => {
              setChoice({ ...next, boot: status.boot_id });
              setView("remote");
            }} /> :
          <RemotePanel entry={entry} device={device} replay={replay} disabled={disabled} onCommand={command} />)}
      </Box>
      {libraryOnly && <Typography variant="caption" textAlign="center" color="text.secondary">
        Files stay in this browser. Open only actions you trust and use devices you own.
      </Typography>}
    </>}
    <Dialog open={Boolean(modal)} onClose={() => setModal("")} aria-labelledby="remote-modal">
      <DialogTitle id="remote-modal">
        {{ rename: "Rename action", delete: "Remove saved action?", disconnect: "Disconnect device?" }[modal]}
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert>}
        {modal === "rename" ? <TextField autoFocus sx={{ mt: 1 }} fullWidth label="Action name"
          value={name} onChange={e => setName(e.target.value)} /> :
          <DialogContentText sx={{ overflowWrap: "anywhere" }}>
            {modal === "disconnect" ? "Closing the Bluetooth connection does not turn off the device." :
              "Remove " + entry?.profile.name + " from this browser? Exported copies will stay available."}
          </DialogContentText>}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setModal("")}>Cancel</Button>
        <Button variant="contained" onClick={confirm} disabled={locked || modal === "rename" && !name.trim()}>
          {{ rename: "Save name", delete: "Remove", disconnect: "Disconnect" }[modal]}
        </Button>
      </DialogActions>
    </Dialog>
  </Stack>;
}
