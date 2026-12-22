# Rocky fork of Opensky — what was built

Simple English: Rocky is Opensky with one small extra door for Rock.
Rock sends one command at a time. Rocky does it on the laptop.
Risky things (pay, delete, send, move, run, agree, Delete key) show a
popup on the laptop. Harshith must click Allow. Default is Deny.

## Files changed (in opensky-source/)
- `app/rocky.js` (new) — token check, approval gate. Auto-detects the
  Tailscale address (100.64.0.0/10) from network interfaces and binds it;
  falls back to 127.0.0.1 when Tailscale is off. `ROCKY_HOST` may override.
  LAN/public addresses are refused.
- `app/main.js` — starts Rocky automatically when Opensky opens (no .bat,
  no env; `ROCKY_ENABLE=0` disables); wires it to
  Opensky's own `act()` (click/type/key/open), `media("frame")`
  (screenshot) and `stop()`. Approval = Electron dialog, Deny default.
- `test/rocky.test.js` (new) — 5 tests, all passing on Linux/Node 24.

## How Rock connects
1. Harshith just opens Opensky (Tailscale ON first). Rocky starts itself
   and binds the laptop's Tailscale IPv4, or 127.0.0.1 if Tailscale is off
   (then restart Opensky after turning Tailscale on).
2. Rocky listens on `<tailnet-ip>:47615`. Rock reaches it at
   `http://<laptop-tailnet-ip>:47615` through Tailscale.
3. Token: auto-created at `%APPDATA%\Opensky\rocky-token` (or
   `ROCKY_TOKEN` env). Never put it in chat/memory.
4. Rock reaches it through a secure tunnel (Tailscale or SSH port
   forward to the laptop), then:
   `POST /command` with `Authorization: Bearer <token>`
   Body examples:
   - `{"action":"screenshot"}`
   - `{"action":"click","x":500,"y":400}` (0–1000 grid)
   - `{"action":"type","text":"hello"}`
   - `{"action":"key","text":"enter"}` / `"ctrl+s"`
   - `{"action":"open","text":"notepad"}` (listed apps/folders only)
   - `{"action":"click","x":500,"y":400,"effect":"pay"}` → approval popup
   - `{"action":"stop"}`
   `GET /health` for status. Client helper: `rocky-client.js`.

## Build the Windows installer (on a Windows PC, Node 24)
```
cd opensky-source
npm ci --ignore-scripts
npm run dist
```
Output: `dist\Opensky-<version>-win-x64-Setup.exe` (unsigned fork build;
Windows may warn — only install this exact file, built by us).
Just open Opensky; Rocky starts itself. Keep the official 0.9.9 installed
until the fork is tested in Notepad.

## Not tested yet
- Real Windows run: screenshot via media frame, click/type through
  act(), approval dialog focus, token file path, installer build.
- Live tunnel test after re-download (Tailscale chosen, both sides connected 2026-12-21) and Beast Laptop space wiring.
- Speed/RAM on the 4 GB laptop.

## Risks
- Anyone with the token + tunnel access controls the laptop: treat the
  token like a password; rotate by deleting `rocky-token` and restarting.
- Effect labels come from Rock; a mislabelled click could skip the popup.
  Opensky's own guard/review still runs inside act().
- Screenshot can show private things. Test on empty desktop/Notepad first.
- Upstream note: Opensky repo asks contributors to read its
  announcement (https://github.com/saadkamal/opensky/blob/main/ANNOUNCEMENT.md)
  and focus on bug fixes until 31 Dec 2026; this is Harshith's own fork,
  not an upstream submission.

## Pairing + open folder (2026-12-21)
- `GET /health` is public on the tailnet, minimal: `{ok, service, busy, paired}`.
- Pairing: Rock `POST /pair {"name":"Rock"}` → dialog on laptop
  "Rocky: allow Rock to connect?" Deny default. On Allow, Rocky returns a
  fresh token once, over the encrypted tailnet. Laptop stores only its
  SHA-256 hash in `%APPDATA%\Opensky\rocky-authorized.json`. Revoke by
  deleting that file and restarting Opensky. One pending pair, 30s cooldown.
  Rock must store the returned token privately (mode 0600 file in
  workspace, never chat/memory) and send it as Bearer.
- `{"action":"open_folder","text":"desktop/harshith iphone"}` opens a
  folder under Desktop/Downloads/Documents/Pictures/Videos/home only
  (real paths via Electron, so OneDrive Desktop works). Bare names are
  searched as direct children of those roots. Absolute paths, `..`,
  drive letters and symlink escapes are rejected. Sensitive names
  (.ssh, AppData, credentials…) need the Allow popup.
- Bar: "open the harshith iphone folder on the desktop", "open downloads",
  "open my pictures folder" now run locally in Opensky, no Gemini.

## Navigation accuracy (2026-12-21)
Rocky now sees windows before acting — no blind X clicks.
- `{"action":"list_windows"}` → windows with title, app, pid, bounds,
  foreground, minimized (Z-order, Opensky's own windows excluded).
- `{"action":"close_window","text":"harshith iphone"}` → WM_CLOSE to the
  exact title/app match only. `close_app` closes every window of the app.
  Ambiguous partial matches are refused with the candidate list.
- `{"action":"focus_window","text":"Brave"}` → bring to front.
- `{"action":"open_app","text":"Muse"}` → any installed app by Start Menu
  shortcut name (exact, then unique contains). Paths/.exe refused.
- `{"action":"click_element","text":"Allow"}` → finds a visible control by
  label text in the window tree, clicks its centre; error if not found.
- Every command response now includes `foreground` (title/app/bounds) so
  Rock verifies the result instead of guessing.
- `alt+f4` and F1–F12 keys now valid.
New file: `app/windows-nav.js`. Tests: rocky 9/9.

## Improvements (2026-12-21, Harshith approved all)
- Web seeing: `{"action":"list_elements"}` → UIA buttons/links/tabs in the
  foreground window (incl. inside Brave pages), label/role + 0-1000 centre.
  `click_element` now tries UIA first, child-window fallback; ambiguous
  labels refused with candidates.
- `{"action":"open_url","text":"https://youtube.com"}` direct, http/https
  only — no typing/Enter mistakes.
- `minimize_window` / `maximize_window` / `restore_window` by name
  (ShowWindow, no blind clicks).
- `{"action":"status"}` → RAM total/used/%, CPU %, battery/charging,
  uptime, stuck (RAM≥92% or CPU≥95% x3 samples), foreground.
- `{"action":"running_apps"}` → grouped apps with RAM MB, top 30.
- `{"action":"close_all"}` → approval popup, closes user windows, keeps
  Muse, Opensky/Rocky, Tailscale and Windows shell.
- `{"action":"wait_for_window","text":"Brave","timeout_ms":10000}`;
  open_app verifies the window appeared, retries once (never retries
  clicks/typing).
- Faster screenshot: `{"action":"screenshot","region":{"x":0,"y":0,"width":500,"height":500}}`
  cropped on the 0-1000 grid.
- Safety: password/banking/OTP/credential windows block input, screenshot
  and element listing (403, approval cannot override). Action log at
  `%APPDATA%\Opensky\rocky-actions.log` (action/time/ok only, no text).
- Bridge: files/iphone_file open_folder, brave/claude open_app, stop,
  close_all real now; `node rocky-bridge.js status|running_apps` for the
  space cron; free-form close/minimize/maximize/open-url parsed.
New file: `app/rocky-status.js`. Tests: rocky+status 18/18.
Not yet live-tested on Windows: UIA element walk in Brave, Win32
status/running-apps, ShowWindow modes, close_all keepers.

## Model: Rocky = eyes + hands, Rock = brain (2026-12-21)
Harshith's model: Opensky/Rocky only feeds live info and executes single
direct commands. Rocky must not think/act alone; no Gemini brain in the
Rock path (Rocky API never calls any AI model — verified in code).
- Eyes: `{"action":"live_feed"}` → one snapshot: foreground, windows,
  elements, status (RAM/CPU/battery/stuck), running apps, screen image
  (null on sensitive windows). Optional `region` crop.
- Hands (only on Rock command): click/type/key/open_app/open_url/
  open_folder/close_window/close_app/minimize/maximize/restore/close_all.
- Bridge: `node rocky-bridge.js live_feed` for the space/Rock feed.

## Speed hands (2026-12-22, Harshith approved)
One command does the whole job — no one-dot-at-a-time clicks.
- Drag: `{"action":"drag","x":100,"y":100,"x2":400,"y2":100}` — button held,
  interpolated locally, always released.
- Draw path: `{"action":"draw_path","points":[{"x":300,"y":650},{"x":600,"y":650},{"x":600,"y":450},{"x":450,"y":350},{"x":300,"y":450},{"x":300,"y":650}]}` — house in one command (2-500 points, expanded to <=4000).
- Batch: `{"action":"batch","steps":[{"action":"click","x":10,"y":10},{"action":"type","text":"hi"},{"action":"key","text":"enter"}]}` — 1-50 steps, whole batch validated before first action, no nested batch/screenshot/stop.
- Smart verify: drag/draw/batch skip foreground check unless `"verify":true`.
- Fast eyes: cropped screenshot region (existing) + `live_feed` with
  `"screen":false` and `"since":"<hash>"` → `{changed:false}` when nothing changed.
- Live push: `GET /events` (Bearer) SSE, sends feed only on change, 1s check.
- Keep-alive: HTTP keep-alive on server + responses; bridge reuses curl per call.
- Bridge: `node rocky-bridge.js drag|draw_path|batch '<json>'`.
Native drag in app/native.js (Windows mouse_event / macOS CGEvent), wired
in main.js grid->screen. Tests: rocky 13/13. Not live-tested on Windows yet.

## Safe Loop (2026-12-22, Harshith said Install)
See -> one action -> settle -> verify. No blind commands (Paint Resize
popup lesson). New file: `app/rocky-safe-loop.js`.
- Observe first: `{"action":"observe"}` -> screen, foreground, windows,
  popup, `frame_id`. Screenshot/live_feed also issue frame_id.
- Coordinate/input actions (click/move/scroll/type/key/drag/draw_path)
  need that fresh `frame_id` (20s, same foreground, same popup state,
  point inside seen region). One action per frame. Stale/reused/blind
  = 409 `stale_frame`, nothing runs.
- Popup/modal watcher: dialog class (#32770), dialog title, or small
  new focus-stealing window. While a popup is in front, drawing/typing
  behind it is blocked (409 `popup_blocking`) unless Rock's frame saw
  that popup, or the action targets it: click by label, Escape/Enter,
  close/focus by name.
- Button-name grounding first: `{"action":"click","label":"Cancel"}`
  resolves the control fresh by name (button role beats link, ambiguous
  refused, not-found returns visible candidates). Coordinates are the
  fallback and need a frame.
- Settle + verify after every mutating action (250ms): foreground,
  popup, takeover, cropped verify screen around the action, new
  frame_id in `verify`. Batch: whole batch validated first, then each
  step gated/settled/verified; popup/takeover/focus-change stops the
  batch and returns partial results + `paused` reason.
- Takeover pause: Harshith touching mouse/keyboard latches Rocky
  paused (409 `takeover_paused`); Allow-click on approval dialogs is
  not takeover. `{"action":"resume"}` clears after observing. Stop
  also pauses. Health shows `safe_loop` + `paused`.
- Live change feed cropped: `live_feed` with `"screen":true` crops to
  the foreground window (or given region); hash includes screen pixels,
  so drawing changes are seen. SSE: `GET /events?screen=1&interval_ms=500`
  (optional `region=x,y,width,height`), sends only on change.
- Action log expanded: time/action/ok/duration/foreground/popup/error
  code in `rocky-actions.log`. Still never typed text or screenshots.
- Bridge observes before click/type/drag/draw/batch and attaches
  frame_id; refuses when a popup is in front. `observe|resume` modes.
Tests: rocky+status+safe-loop 28/28. Not live-tested on Windows yet
(laptop closed): physical takeover timing, dialog class detection,
verify screenshot cost on 4GB.

## Live feed client (2026-12-22, Harshith: "Get the live feed then")
Rocky already pushed changed cropped frames over SSE; nothing consumed
them, so Rock still paid a screenshot round-trip per look. New bridge
client `rocky-live-feed.js` (also `node rocky-bridge.js live`):
- Subscribes `GET /events?screen=1&interval_ms=1000` (Bearer, tunnel
  proxy; bypassed for localhost mocks). Default 1 fps cap, writes
  coalesced to at most ~2/sec — light on the 4GB laptop.
- Keeps `beast-laptop/live/latest.jpg` (newest cropped foreground
  frame) + `live/state.json` (frame_id, hash/screen_hash, foreground,
  popup, paused/sensitive, region, RAM%, captured/received times,
  connected). Atomic tmp+rename writes; jpg first, then state.
- Only changed frames: server hash gate + client hash/screen_hash
  dedupe. Sensitive window: screen null and stale latest.jpg deleted.
- Reconnect: exponential backoff 1s->15s + jitter, 12s no-data
  watchdog, state.json marked connected:false with last_error while
  down (last frame kept, clearly stale via timestamps).
- How Rock reads it: read `live/state.json`, check connected +
  received_at freshness + popup, then read `live/latest.jpg`. The
  frame_id in state is a real Safe Loop frame (20s TTL) — usable for
  the next click/draw if still fresh, else observe again.
- Honest limit: fresh frame file, not video inside the model. Rock
  still looks at one frame at a time; the win is zero-wait, always
  current, popup state known before acting.
- live/ is gitignored (private screen data, never push frames).
Tests: `node --test test/rocky-live-feed.test.js` 6/6 (mock SSE:
write+dedupe, sensitive purge, reconnect; real createRocky /events
with fake screen; mock-proxy curl transport).
Proxy bug fixed 2026-12-22: Node 24 + NODE_USE_ENV_PROXY=1 rejects
manual proxy requests ("Host in options.headers must match the
request authority (hatch-egress-proxy:3130)"); env egress proxy
:3128 cannot reach the tailnet. Proxied transport is now curl
streaming (`curl -N --proxy http://<host>:3130`, token via stdin
config, never argv), same as rocky-bridge.js; direct http kept for
localhost. Live-verified against real Rocky: 2 frames to /tmp and
1 frame into live/ (foreground Muse, popup null, real JPEG).
Note laptop clock runs ~6 min ahead of workspace (feed `at` vs
`received_at`); frame_id TTL is server-side, unaffected.
Shape-tool helper deferred: live feed first, per Harshith priority.
Asar rebuild (verified 2026-12-22): plain electron-builder smart-unpacks
the whole koffi package (4 files) — that breaks copy-asar-only installs
(ENOENT lesson). Correct: `npx electron-builder --win --dir --publish
never -c.asar.smartUnpack=false -c.asarUnpack='**/*.node'` after
deleting old app.asar + app.asar.unpacked. Result byte-identical to
installed Safe Loop asar (11851709 bytes, sha256 d1b27a86...b27854),
634 entries, only koffi.node unpacked. Live client is bridge-side
(workspace), not in asar, so no laptop reinstall needed for it.

## Speed fix 2026-12-22 (brain/hand too slow)
Measured live before: health 2.3-9.1s, observe 14.2s (105KB),
screenshot timed out 60s, status/live_feed empty at 8s. RAM 90%, stuck.
Root cause: SSE live tick every 1s ran full live_feed (screenshot +
UIA listElements walk + runningApps enum) and ticks stacked with no
in-flight guard, flooding the 4GB laptop and starving commands.
Fix: events tick guard (skip while previous running), light live_feed
for SSE (skip elements/apps), 400ms screenshot frame cache + crop
resize max 1024 JPEG65 in main, settle 80ms simple input / 250ms
focus-changing, bridge reuses fresh live frame_id instead of extra
observe round-trip. Safe Loop unchanged. Tests rocky+safe-loop 21/21.
Asar rebuilt only koffi.node unpacked, sha256 2a138027...8f89d.
Parent installs; re-measure after install.

## System controls (2026-12-22, Harshith: all special laptop things)
New file: `app/rocky-system.js`. Actions (Rock command only):
- Media/special keys: `volume_up|volume_down|mute|play_pause|media_next|media_prev|media_stop`
  with optional `count` 1-50. Also `{"action":"key","text":"volume_up"}`
  (aliases volumeup/"volume up" work). Windows VK codes, extended flag.
- `{"action":"set_volume","percent":100}` — volume keys in 2% steps:
  down to zero, then up to target. No COM/audio-endpoint code.
- `brightness_up|brightness_down` (±10% per count), `set_brightness`
  `{percent}`, `get_brightness` — dxva2 physical-monitor API; laptop
  panels may refuse, then error says open Settings display + slider.
- `{"action":"open_settings","text":"wifi"}` — allowlisted pages only
  (home/wifi/network/bluetooth/display/sound/battery/power/apps/
  notifications/privacy/microphone/camera/location/update/storage/
  personalization/lock_screen/accounts/date_time/keyboard/mouse/
  touchpad/accessibility/airplane/hotspot/vpn/printers/about...).
  Raw ms-settings URIs refused. Then click toggles by label (Safe Loop).
- `lock` / `sleep` — always Harshith approval popup on laptop first,
  banned in batch. No shutdown/restart action.
- Safety unchanged: sensitive password/banking windows still block,
  delete/send/pay still approval, no shell/arbitrary program/URI.
- Bridge text: "volume 100", "volume up", "mute", "brightness 80",
  "open wifi settings", "lock laptop".
Tests: rocky-system 6/6. Not yet live-tested on Windows (parent installs).

## Popup watcher fix (2026-12-22, Brave "Close all tabs?")
Live failure: close_app brave returned ok while Brave held its window
behind the in-page "Close all tabs? / Don't ask me again / Close all /
Cancel" dialog (no HWND, foreground null, TextInputHost on top), and
click-by-label missed both buttons.
Fix:
- `detectDialogElements` (rocky-safe-loop): strong dialog wording
  (close all tabs/are you sure/save changes/leave site/don't ask me
  again...) counts anywhere; Cancel+action button pair counts only
  right after a close, so webpage Save/Cancel forms are not popups.
- observe scans UIA elements when front window is a browser (or
  elements:true); full live_feed reuses its walk; light feed inherits
  last known dialog. Foreground falls back to topmost non-shell window.
- UIA scan targeted by point inside the window (listElements(at)), so
  it works when foreground is null/Opensky bar, even fullscreen.
- close_window/close_app/close_all verify: poll up to 2s until target
  windows are gone (`closed_verified:true`); dialog holding one ->
  `ok:false, code:"popup_pending"` + popup/elements/screen/frame_id;
  still open, no dialog -> `close_pending`. Batch stops on either.
- click label fallback: fresh targeted scan, click element bounds
  centre (`via:"element_bounds"`).
- Bridge: popup_pending detail with button labels; observe check
  reports in-page popup; "close brave app" -> close_app.
Tests: test/rocky-popup.test.js 5/5; rocky+safe-loop+system+status+
typed+guard 106/106. Asar rebuilt smartUnpack off, only koffi.node
unpacked. Parent installs; live-test Brave close with 3 tabs.

## Cream + bronze premium bar (2026-12-22)
Harshith chose cream + bronze, expensive/premium, no white/gold, no
purple AI look. Design tokens (design/tokens.json -> npm run design):
cream surface, espresso text, bronze accent/primary/mic, warm fills and
lines, light color-scheme, pill bar radius on Windows, soft warm shadow,
semibold status/prompt text, bronze-tinted drag icon, "Ask Rocky…".
All Rocky functions unchanged; same 240x42 bar, no new assets/fonts,
light on 4GB. Contrast pairs updated for light theme, ratios kept.
