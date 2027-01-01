import { useState } from "react";
import {
  Alert, Box, Button, Checkbox, Divider, FormControlLabel, MenuItem, Paper, Stack,
  TextField, Typography,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { buildAction, initialRange } from "./actionModel.js";
import { actionFilename } from "./profile.js";
import { ProfileSteps, StepDetails } from "./StepDetails.jsx";

const seconds = ms => (ms / 1000).toFixed(3) + " s";
const perPage = 8;
function RangeEditor({ session, range, update }) {
  const [offset, setOffset] = useState(0);
  const { events } = session;
  const { setupEnd, first, last } = range;
  const selectRange = patch => update({ ...range, ...patch });
  const numberField = (label, value, min, max, change) => <TextField
    type="number" label={label} size="small" value={value} fullWidth
    slotProps={{ htmlInput: { min, max } }}
    onChange={e => change(Number(e.target.value))} />;
  return <Stack gap={1.5}>
    <Typography variant="body2">
      Keep earlier setup in order, then pick a contiguous action range. Skip only operations
      you know the action does not need.
    </Typography>
    <Stack direction={{ xs: "column", sm: "row" }} gap={1.5}>
      {numberField("Setup through (0 for none)", setupEnd, 0, first, n => selectRange({ setupEnd: n }))}
      {numberField("First action step", first + 1, setupEnd + 1, events.length, n => selectRange({ first: n - 1 }))}
      {numberField("Last action step", last + 1, first + 1, events.length, n => selectRange({ last: n - 1 }))}
    </Stack>
    <FormControlLabel control={<Checkbox checked={range.preserveTiming}
      onChange={e => selectRange({ preserveTiming: e.target.checked })} />}
      label={<Typography variant="body2">Keep captured pauses of 30 ms or longer</Typography>} />
    <Stack divider={<Divider />}>
      {events.slice(offset, offset + perPage).map((event, i) => {
        const n = i + offset;
        const status = n < setupEnd ? "Setup" : n >= first && n <= last ? "Action" : "Excluded";
        return <Box key={event.frame} sx={{ py: 1 }}>
          <Typography fontSize={12} color={status === "Excluded" ? "text.secondary" : "primary"}>
            {n + 1} · {status} · {seconds(event.time)} · Frame {event.frame}
            {event.reply && " → reply " + event.reply}
          </Typography>
          <StepDetails step={event.step} />
          <Stack direction="row" gap={1} flexWrap="wrap">
            <Button size="small" disabled={n >= events.length - 1}
              onClick={() => selectRange({ setupEnd: n + 1, first: n + 1, last: Math.max(last, n + 1) })}>
              Setup through here
            </Button>
            <Button size="small" disabled={n < setupEnd}
              onClick={() => selectRange({ first: n, last: Math.max(last, n) })}>Start here</Button>
            <Button size="small" disabled={n < first}
              onClick={() => selectRange({ last: n })}>End here</Button>
          </Stack>
        </Box>;
      })}
    </Stack>
    <Stack direction="row" gap={1} alignItems="center" justifyContent="space-between">
      <Button disabled={!offset} onClick={() => setOffset(offset - perPage)}>Previous</Button>
      <Typography variant="caption">{offset + 1}–{Math.min(events.length, offset + perPage)} of {events.length}</Typography>
      <Button disabled={offset + perPage >= events.length} onClick={() => setOffset(offset + perPage)}>Next</Button>
    </Stack>
    <Button onClick={() => { update(initialRange(session)); setOffset(0); }}>Reset selection</Button>
  </Stack>;
}

export function CaptureEditor({ draft, setDraft, onClose, onSave }) {
  const { capture, filename, index, name, trim, range } = draft;
  const session = capture.connections[index];
  const update = fields => setDraft({ ...draft, ...fields });
  const original = initialRange(session);
  const full = range.setupEnd === range.first && range.last === original.last;
  let profile, error;
  try {
    profile = buildAction(session, range, name.trim() || "Untitled");
  } catch (failure) { error = failure.message; }
  return <Stack gap={2} maxWidth={840} mx="auto">
    <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
      <Button startIcon={<ArrowBackIcon />} onClick={onClose}>Remote</Button>
      <Typography variant="h6">Review capture</Typography>
      <Box sx={{ flex: 1 }} />
      <Button onClick={() => { setDraft(null); onClose(); }}>Discard draft</Button>
    </Stack>
    <Paper variant="outlined">
      <Stack divider={<Divider />}>
        <Stack gap={1.5} p={2}>
          <Typography sx={{ overflowWrap: "anywhere" }}>{filename}</Typography>
          {capture.warnings.map(text => <Alert key={text} severity="warning">{text}</Alert>)}
          <TextField select size="small" label="Target connection" value={index}
            onChange={e => update({ index: e.target.value, trim: false,
              range: initialRange(capture.connections[e.target.value]) })}>
            {capture.connections.map((s, n) => <MenuItem key={s.frame} value={n}
              sx={{ whiteSpace: "normal", fontSize: 13 }}>
              {s.mac} · {seconds(s.start)}–{seconds(s.start + s.duration)}
              {s.error ? " · Incomplete" : ""}
            </MenuItem>)}
          </TextField>
          <Typography variant="caption" color="text.secondary">
            Only this connection is included. Other connections and phone copies are excluded.
            An action cannot span reconnects.
          </Typography>
        </Stack>
        {!session.error && <Stack gap={1.5} p={2}>
          <Stack direction="row" gap={1} alignItems="center" justifyContent="space-between" flexWrap="wrap">
            <Typography fontSize={15}>{full ? "All application steps in this connection" : "Selected steps"}</Typography>
            <Button onClick={() => update({ trim: !trim })}>{trim ? "Close trim" : "Trim"}</Button>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            {range.setupEnd} setup events · {Math.max(0, range.last - range.first + 1)} action events
          </Typography>
          {trim && <RangeEditor key={index} session={session} range={range}
            update={next => update({ range: next })} />}
          {profile && <Box component="details">
            <Box component="summary" sx={{ cursor: "pointer", color: "primary.main" }}>
              Review setup and replies · {profile.setup.length + profile.steps.length} steps
            </Box>
            <ProfileSteps profile={profile} />
          </Box>}
          <Typography variant="caption" color="text.secondary">
            Review the setup boundary in Trim. Captured replies become expectations for live events.
            Only use recordings from your own device that do not require authentication.
          </Typography>
        </Stack>}
        <Stack gap={1.5} p={2}>
          {error && <Alert severity="warning">{error}</Alert>}
          {!session.error && <TextField size="small" label="Action name" value={name}
            onChange={e => update({ name: e.target.value })}
            helperText="Use a name you recognize. It does not confirm what the commands do." />}
          <Stack direction="row" gap={1} justifyContent="space-between" alignItems="center" flexWrap="wrap">
            <Typography variant="caption" sx={{ overflowWrap: "anywhere" }}>
              {name.trim() && actionFilename(name)}
            </Typography>
            <Button variant="contained" disabled={!profile || !name.trim()}
              onClick={() => onSave(profile)}>Save action</Button>
          </Stack>
        </Stack>
      </Stack>
    </Paper>
  </Stack>;
}
