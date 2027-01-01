# Remote replay v1

Remote converts a supported PCAPNG connection into a portable `.gatt.json` action.
In the web UI, open **Remote → From capture**, review the whole connection (the
default), name the action and save it. Optional Trim keeps an explicit setup prefix
and a contiguous action range. Choose a scanned device and press **Replay**.
Export from the action menu to use the same file on Flipper.

On Flipper, open **Remote → Open capture / action** and choose a saved `.pcapng`
or `.pcap` directly from SD. Existing **Saved captures** also offers **Use as remote**.
Flipper streams the file to the ESP32, which converts it internally without writing
to a device. If several device connections were recorded, choose one by its address
and starting packet number. A single connection is selected automatically. Then
scan, choose the live target, and press Replay. No web UI or separate JSON export
is required; the original capture stays unchanged. The selected sequence includes
the entire connection's outgoing operations, setup and captured pauses. Consecutive
updates within 250 ms of the first retained update, on the same characteristic and
mode, become one reply wait. Record one short action.

**Saved captures → choose a file → Rename** opens the native keyboard. The file
keeps its extension, and an existing name is rejected. Preview and Use as remote
remain in the same capture menu.

Optional exported `.gatt.json` files remain supported. Files in
`/ext/apps_data/gattacker/actions/` appear as up to 16 named shortcuts; the native
picker can browse all supported files anywhere on SD.
The device list's Right button scans again. Left on Remote browses actions, Back
chooses a target, and Right opens details and Disconnect. Loading another capture
clears the previous target and starts a fresh scan. Canceling file selection or
choosing an invalid file preserves the loaded action.
Back cancels a running action. OK never becomes Cancel.
The browser retains its run ID and boot ID in tab-local session storage so a page
refresh can recover Cancel. If the action panel is not open, a progress banner
provides the same control. Only matching web request and board boot IDs enable
cancellation; a Flipper-owned run is not adopted.

## What executes

The ESP32 is a normal GATT client with its own Bluetooth address. It does not clone
the target or send recorded link-layer packets. A run connects, negotiates MTU,
discovers services, resolves every UUID selector before any application write,
registers local notification callbacks, writes live CCCDs with responses, then
executes setup and action steps in order. Indications are acknowledged by the live
Bluetooth stack. Reads and write requests wait for their live completion; `expect`
waits for a matching live update, including an update received before write ACK.
Each outgoing operation starts a new reply window. Already-queued updates from an
earlier operation cannot satisfy the new operation's expectation. This does not
infer application-level acknowledgement from arbitrary status bytes.

A retained connection can reuse an identical setup prefix. A target change,
disconnect, changed setup, service change, or subscriptions within the action
steps cause a fresh connection. This preserves initial-subscription updates in
full-connection captures that perform reads before subscribing.
A fresh scan supplies the peer's public/random address type; a file's
recorded MAC is only a suggestion. Scanning an idle retained connection disconnects
it first. Proxy sessions, scanning and replay have exclusive radio ownership.

There is no automatic write retry or reconnect after a failed/cancelled run.
Cancel stops pending steps and disconnects; writes already sent may have taken
effect. `sequence_completed` means the required steps finished. It does not infer
“Hot” from an action name. A captured reply can contain changing counters or status,
so imported updates default to a mode/UUID expectation; manually authored exact
`value` expectations can verify known response bytes.
Import coalesces consecutive notifications or indications from the same
characteristic within a 250 ms window into one expectation: status bursts can have
a different number of updates on a later run. Later updates remain separate waits,
with timeouts based on their captured latency (up to 30 seconds). Every outgoing
command remains, and the pause before the
next command includes the time occupied by skipped updates. No reply still fails
the run. Explicit expectations in hand-authored JSON are not coalesced.

## File

UTF-8 JSON, at most 16,384 bytes, with these exact fields:

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `name` | Nonempty name, at most 63 UTF-8 bytes |
| `target` | Optional `{name, mac}` display hints; neither field required |
| `setup` | Ordered setup steps; empty is allowed |
| `steps` | Ordered action steps; at least one application read/write |

There are at most 64 total steps. A selector uses `service` and `characteristic`
UUID strings, lowercase, 4, 8 or 36 characters. Duplicate service/characteristic
instances cannot be selected in v1. Captured handles and authentication material
are not selectors. Unknown fields and duplicate JSON keys are rejected.

| `op` | Additional fields |
| --- | --- |
| `subscribe` | `mode`: `notify`, `indicate`, or `both` |
| `read` | Optional `descriptor` UUID and optional exact `value` |
| `write` | `mode`: `request` or `command`; required `value`; optional `descriptor` (request only) |
| `expect` | `mode`: `notify` or `indicate`; optional exact `value`; requires an earlier matching subscription |
| `delay` | Only `op` and required `ms`; no UUID selector |

`value` is lowercase hex, at most 244 bytes. Writes must also fit the live MTU
minus three; long writes are not split. CCCD changes use `subscribe`, never raw
descriptor writes. Optional `ms` on non-delay steps is the completion timeout
(default 5,000); allowed values are integer 1–30,000. Total explicit waits cannot
exceed 120 seconds; the worker also enforces a 120-second whole-run deadline.
At most 16 unread notifications and 24 queued callback events are retained;
overflow fails explicitly instead of silently ignoring required replies.

## HTTP

Local board web controls are available at the AP or station IP, with an origin/Host
check. Wi-Fi settings and MCP retain their separate existing authorization.

| Endpoint | Body |
| --- | --- |
| `GET /api/replay/status` | None |
| `POST /api/replay/run` | `{request_id, mac, profile}` |
| `POST /api/replay/cancel` | `{request_id}`; current web-owned run only |
| `POST /api/replay/disconnect` | `{}` or `{request_id}`; idle connection only |

Accepted mutations return HTTP 202 with status. Rejections return `{error}`.
Status includes `version`, `capability: "replay_v1"`, numeric `boot_id`, `owner`
(`web`, `flipper`, or initially empty), `request_id`, `mac`, `connected`, `step`,
`total`, `state`, `result`, and `error`. State is `idle`, `connecting`, `discovering`,
`setup`, `sending`, `waiting`, `completed`, `failed`, or `cancelled`. Result is
`sequence_completed` only on success, otherwise null. Errors are text or null.
Request IDs are 1–48 ASCII letters/digits/underscore/hyphen. The last eight IDs are
rejected on reuse within a boot. Clients never retry a run POST automatically;
they query status using the request ID and boot ID to resolve lost responses.

## UART v1 extension

Existing CRC-framed UART transport is unchanged. `hello` additionally emits
`replay_capability\treplay_v1`. Commands and events below use actual tab separators.
Direct capture loading additionally requires `replay_capture_capability\tpcap_v1`.

```
replay_upload_begin<TAB>TOKEN<TAB>FILE_BYTES
replay_upload_chunk<TAB>TOKEN<TAB>OFFSET<TAB>BASE64
replay_upload_commit<TAB>TOKEN
replay_capture_begin<TAB>TOKEN<TAB>FILE_BYTES<TAB>BASE64_NAME
replay_capture_commit<TAB>TOKEN
replay_capture_select<TAB>TOKEN<TAB>CONNECTION_INDEX
replay_upload_abort<TAB>TOKEN
replay_run<TAB>RUN_ID<TAB>MAC<TAB>TOKEN
replay_cancel<TAB>RUN_ID
replay_disconnect
replay_status
```

Chunks contain up to 384 decoded bytes. Offsets must be contiguous, or an identical
duplicate of already received bytes. Commit checks complete size and validates the
whole JSON before it becomes executable. Raw uploads expire after 60 seconds
without accepted upload commands; status polling does not extend this limit.
Flipper aborts failed or cancelled imports. A prepared profile remains until another
upload, explicit abort, or board restart. Uploading never connects or writes to a BLE device.
Capture uploads use the same chunk command. Capture commit validates the complete
container and emits `replay_capture_count<TAB>TOKEN<TAB>COUNT`, followed by
`replay_capture_connection<TAB>TOKEN<TAB>INDEX<TAB>MAC<TAB>START_PACKET` for each
device connection. Select converts the chosen connection, validates the resulting
profile, and frees the raw upload. Only a separate `replay_run` executes it.
Abort and idle expiry also release capture memory. Flipper reuses the prepared
profile for subsequent button presses; a board restart requires loading it again.
Each command replies `ok\treplay` or `error\tMESSAGE`, followed by:

```
replay_status<TAB>BOOT_ID<TAB>STATE<TAB>OWNER<TAB>RUN_ID<TAB>MAC<TAB>CONNECTED<TAB>STEP<TAB>TOTAL<TAB>ERROR
```

## Supported captures

The browser accepts PCAPNG HCI captures with direction (link type 201), up to
8 MiB. Direct import from Flipper accepts classic PCAP and PCAPNG of the same
link type, up to 4 MiB and 50 recorded device connections. Unsupported operations,
ambiguous UUIDs, missing discovery/setup, malformed fragments and reported packet
loss are rejected. Record from before connection through the action's reply.

Static replay depends on the device accepting the recorded commands in a fresh
session. Application protocols may require session-specific data. A successful
import does not establish that a device will accept the sequence. Tile static
replay has not succeeded; its observed failure is a missing response after the
second write. The sauna recording completed its recorded sequence.

## Builds and release pairing

The companion workflow resolves the latest six stable Official releases and six
stable Unleashed releases on every build. Drafts and prereleases are excluded.
It builds one FAP per exact firmware release and publishes supported-firmware.json
with SDK versions and the hashes of the built files. The installer uses that
manifest to select an exact firmware family, release and compatible API.

The next planned releases are ESP32 v1.2.0 and companion v0.1.0. After both tagged
releases exist, update installer pins from the repository root:

```sh
cd installer
npm run sync-assets -- --update-releases --esp32-version v1.2.0 --flipper-version v0.1.0
npm test
npm run build
```

The update verifies the published manifest and binary checksums before changing
the pins. Until those releases exist, the installer retains its published pins.
No local build hashes stand in for final published artifacts.

## Verification

Host tests exercise production importers and the replay worker with malformed
files, missing setup, early/stale/missing replies, separate command and response
characteristics, controller ownership and failed saves. Real ESP32/Flipper checks
covered scanning, direct SD import, repeated replay, subscriptions, capture rename,
SD export, error paging and Favorites launch. The physical Flipper uses Unleashed
094e; all twelve current SDK targets compile. Other targets have not been checked
on their respective firmware hardware.

A recording-side low-memory reboot was mitigated by bounding recent traffic to
eight entries. The user reports normal current operation. RAM capture survived
the reboot and was recovered to SD with zero reported drops. Detailed development
logs, device addresses and captures are kept outside the repository.
