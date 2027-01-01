import { useState } from "react";
import {
  Alert, Box, Button, Divider, IconButton, LinearProgress, Menu, MenuItem, Paper,
  Stack, Typography,
} from "@mui/material";
import BluetoothIcon from "@mui/icons-material/Bluetooth";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import FolderOpenIcon from "@mui/icons-material/FolderOpen";
import SettingsRemoteIcon from "@mui/icons-material/SettingsRemote";
import StopIcon from "@mui/icons-material/Stop";
import { jobActive, jobLabel } from "./actionModel.js";
import { actionFilename } from "./profile.js";
import { ProfileSteps } from "./StepDetails.jsx";
import { ownsReplay } from "./jobStore.js";

export function RemotePanel({ entry, device, replay, disabled, onCommand }) {
  const [anchor, setAnchor] = useState(null);
  const { job, status, pending } = replay;
  const profile = entry.profile;
  const ownsJob = ownsReplay(job, status);
  const active = jobActive(status?.state);
  const matches = ownsJob && entry.id === job.id && device?.mac === job.mac;
  const connected = status?.connected && status.mac?.toUpperCase() === device?.mac;
  const label = pending === "run" ? "Starting…" : pending === "cancel" ? "Cancelling…" :
    pending === "reconciling" ? "Checking replay status…" :
    active && !matches ? "Another replay is active" :
      jobLabel(status, job, { id: entry.id, mac: device?.mac });
  const warning = label === "Outcome unknown" || matches && status?.state === "failed";
  const open = command => { setAnchor(null); onCommand(command); };
  return <Paper variant="outlined" sx={{ minWidth: 0, overflow: "hidden" }}>
    <Stack divider={<Divider />}>
      <Stack direction="row" alignItems="center" gap={1.5} sx={{ p: 2 }}>
        <SettingsRemoteIcon color="primary" />
        <Typography variant="h6" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{profile.name}</Typography>
        <Button sx={{ display: { md: "none" } }} disabled={active || Boolean(pending)}
          onClick={() => onCommand("library")}>Actions</Button>
        <IconButton aria-label="Action menu" disabled={active || Boolean(pending)}
          onClick={e => setAnchor(e.currentTarget)}><MoreVertIcon /></IconButton>
        <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={() => setAnchor(null)}>
          <MenuItem onClick={() => open("rename")}>Rename</MenuItem>
          <MenuItem onClick={() => open("export")}>Export file</MenuItem>
          {status?.connected && status.owner !== "flipper" &&
            <MenuItem onClick={() => open("disconnect")}>Disconnect</MenuItem>}
          <Divider />
          <MenuItem onClick={() => open("delete")}>Remove saved action</MenuItem>
        </Menu>
      </Stack>
      <Stack direction="row" alignItems="center" gap={1.5} flexWrap="wrap"
        sx={{ p: 2, backgroundColor: "rgba(0,0,0,0.08)" }}>
        <BluetoothIcon color="primary" />
        <Box sx={{ flex: 1, minWidth: 145, overflowWrap: "anywhere" }}>
          <Typography>{device ? device.name || "Unnamed device" : "Choose a device"}</Typography>
          <Typography variant="caption" color={connected ? "primary" : "text.secondary"}>
            {device?.mac}{connected && " · Connected"}
          </Typography>
        </Box>
        <Button disabled={disabled} onClick={() => onCommand("targets")}>
          {device ? "Change device" : "Scan"}
        </Button>
      </Stack>
      <Stack sx={{ px: 2, pt: 2, pb: 1 }} gap={1}>
        <Button fullWidth variant="contained" startIcon={<PlayArrowIcon />}
          sx={{ minHeight: 50, fontSize: 16 }} disabled={disabled || !device}
          onClick={() => onCommand("run")}>Replay</Button>
        <Stack direction="row" justifyContent="space-between" flexWrap="wrap"
          alignItems="center" gap={0.5} minHeight={42} role="status">
          <Typography variant="body2" color={warning ? "warning.main" :
            matches && status?.state === "completed" ? "success.light" : "text.secondary"}>
            {label}{active && matches && status.step > 0 ? " · " + status.step + "/" + status.total : ""}
          </Typography>
          {active && ownsJob && <Button startIcon={<StopIcon />} color="warning"
            disabled={Boolean(pending)} onClick={() => onCommand("cancel")}>Cancel replay</Button>}
        </Stack>
        {active && <LinearProgress />}
        {matches && status.error && <Alert severity="warning">{status.error}</Alert>}
        {label === "Outcome unknown" && <Typography variant="caption">
          The board did not confirm this run. Check the device before replaying.
        </Typography>}
        {matches && status.state === "cancelled" && <Typography variant="caption">
          Pending steps stopped. A previously sent command may have taken effect.
        </Typography>}
      </Stack>
      <Box component="details" sx={{ px: 2, py: 1.5 }}>
        <Box component="summary" sx={{ color: "text.secondary", cursor: "pointer" }}>Details</Box>
        <Typography component="p" variant="caption" sx={{ overflowWrap: "anywhere", mt: 1 }}>
          {actionFilename(profile.name)} · v{profile.version}
        </Typography>
        {profile.target?.mac && <Typography variant="caption">
          Recorded device · {profile.target.mac}
        </Typography>}
        <ProfileSteps profile={profile} />
        {matches && status.state === "completed" && <Typography component="p" variant="caption" mt={1}>
          All required steps completed. The action name does not confirm a device state.
        </Typography>}
      </Box>
    </Stack>
  </Paper>;
}

export function ActionLibrary({ entries, selected, onOpen, onFile, disabled }) {
  return <Paper variant="outlined" sx={{ overflow: "hidden", minWidth: 0 }}>
    <Typography sx={{ px: 2, py: 1.5 }}>Saved actions · {entries.length}</Typography>
    {!entries.length && <Typography sx={{ px: 2, pb: 2 }} variant="body2" color="text.secondary">
      Open a .gatt.json file or create an action from a PCAPNG recording.
    </Typography>}
    {entries.map(({ id, profile }) => <Box key={id}>
      <Divider />
      <Button fullWidth disabled={disabled} onClick={() => onOpen(id)} aria-pressed={id === selected}
        sx={{ textTransform: "none", py: 1.5, px: 2, gap: 1.5, textAlign: "left",
          justifyContent: "flex-start", color: id === selected ? "primary.main" : "text.primary",
          bgcolor: id === selected ? "action.selected" : "transparent", borderRadius: 0,
          borderLeft: "3px solid", borderColor: id === selected ? "primary.main" : "transparent" }}>
        <SettingsRemoteIcon fontSize="small" />
        <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
          <Typography>{profile.name}</Typography>
          <Typography variant="caption" color="text.secondary">
            {profile.target?.name || profile.target?.mac || profile.steps.length + " action steps"}
          </Typography>
        </Box>
      </Button>
    </Box>)}
    <Divider />
    <Box p={2}>
      <Button fullWidth variant="outlined" disabled={disabled} startIcon={<FolderOpenIcon />}
        onClick={onFile}>Open action file</Button>
    </Box>
  </Paper>;
}
