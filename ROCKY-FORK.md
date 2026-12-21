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
