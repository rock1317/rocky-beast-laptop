# Rocky — fresh backend

Rocky is Jarvis eyes + hands for the laptop. Brain (Rock or any AI model) connects outside.
Frontend: clean premium cream+bronze luxury top bar + home screen (`src/ui/`), Ask Rocky, brain/RAM/state live, mic placeholder (voice later), 1–2 smooth animations, light for 4GB.

## Included (latest improvements only)
- Light live feed: demand-gated (no capture with no SSE listener/busy), changed frames only, 125ms tick (~8fps max, capture cost may lower it) slowing when unchanged / RAM>=90, feed frame 640px JPEG42 (512px JPEG35 at RAM>=85; post-action kick pulls a verify frame to ~30ms; slim SSE frame events, frame_diff {changed,previous_hash,hash,bytes}), observe frame 1024px JPEG65, verify frame 768px JPEG50, SSE `/events`, receiver in `bin/brain-client.js live` → `live/latest.jpg` + `state.json`
- Safe Loop live-feed-first: brain subscribes SSE feed, acts on latest feed frame_id (20s, same window), verify from next feed frame (`verify:"feed"`); observe screenshot only first frame/fallback/popup detail. Verify modes full/light/windows/feed; batch intermediate steps no screenshot. Element cache 5s same-window, invalidated after mutating action. No blind clicks.
- Speed: parallel observe (elements+screenshot+cursor), capture dedupe+250ms reuse, UIA walk 600ms/800 nodes, keep-alive+TCP_NODELAY+gzip screen JSON, brain-client `act` helper (freshness/popup/sensitive gate, waits next frame)
- Annotation-ready frames: cursor, foreground bounds, popup buttons, element boxes
- Popup watcher: Windows dialogs + in-page browser dialogs; close verify, `popup_pending` with buttons/frame
- Takeover pause when Harshith touches mouse/keyboard; brain resume needs 15s cooldown or `{"action":"resume","reason":"...","confirm":true}`; UI Resume always works
- Ask Rocky: queued in core, SSE `ask` event + replay, `GET /asks`, `POST /asks/ack`, actions `pending_asks`/`ack_ask`; UI honest queued state, asks lost on restart
- Navigation by name: list/focus/minimize/maximize/restore/close window+app, close_all keeps Rocky/Muse/Tailscale, ambiguous refused
- Hands: click/double/right, move, scroll, type, key chords, media keys, paced drag/draw_path, draw_lines (1-50 strokes, one request, one end verify), batch 1–50 (drag/draw intermediates feed-verify, no per-line screenshot/UIA)
- System: volume up/down/mute/set_volume %, play/pause/next/prev/stop, brightness WMI direct (Settings fallback on failure), open_settings allowlist, open_app Start Menu, open_url http(s), open_folder allowlist
- Cloud small brain (optional, off by default): Gemini (`gemini-helium`, configurable) does small tasks via `cloud_task {task,max_steps<=12}` (sync, or `{async:true}` returns `{task_id,status:"running"}` at once; poll `cloud_task_status {task_id}` for running/done/error + progress/result, progress also on SSE; light 768px observe, keep-alive Gemini connection); one strict-JSON action per fresh observe, executed through core so approval/sensitive/Safe Loop/popup gates apply; risky/sensitive/confused/looping escalates to Rock via Ask queue. Key is laptop-UI only (`cloud_set_key` write-only, `cloud_test`, `cloud_on/off`, `cloud_status` has_key only), stored in userData via Electron safeStorage else 0600 file, never returned/logged. Screen + element labels + task go to Google each step (free-tier data may be used by Google to improve products).
- Safety: pair approval on laptop, hashed tokens, Tailscale/loopback bind only, approval delete/send/pay/lock/sleep, sensitive password/banking blocked, action log names only
- Workflows: named saved action sequences (see below), replayed step-by-step through the same safety gates
- Proper Windows app: NSIS installer + zip, Rocky icon, tray menu, optional open-at-login, uninstall entry; notify-only updater (dormant by default)

## Connect a brain
1. Start Rocky on laptop: `npm start` (Electron host) — backend on port 47615, Tailscale IP auto-detected.
2. Brain: `POST /pair {"name":"Rock"}` → Harshith clicks Allow once → token returned once, store privately.
3. Commands: `POST /command` with `Authorization: Bearer <token>`, e.g. `{"action":"observe"}` then `{"action":"click","x":300,"y":200,"frame_id":"..."}`. Short sequences in one round-trip: `POST /commands {"commands":[...1-20],"stop_on_error":true}` → `{ok,results,completed,total}` (same auth; cloud-settings actions get a per-command `ui_only` result entry).
4. Live video: `GET /stream.mjpg` (MJPEG multipart JPEG push, auth header required, slow consumers drop frames) or `node bin/brain-client.js stream` → `live/latest.jpg` + `live/stream-state.json` {fps,frames,bytes}. SSE feed: `GET /events` or `node bin/brain-client.js live`. Serve with `ROCKY_MJPEG=1` runs MJPEG alongside SSE. Honest: this is real pushed MJPEG video, but Rock/Muse cannot ingest continuous video — it reads the latest pushed frame file per turn. WebRTC/H264 would need a native encoder/peer dep not bundled.
5. Persistent client (recommended): `ROCKY_LIVE_DIR=live node bin/brain-client.js serve` — stdin JSON lines `{"id":1,"cmd":{"action":"observe"}}` → stdout `{"id":1,"result":{...}}`, one keep-alive socket, live feed alongside. `cmd` also accepts `{"commands":[...]}`, `{"batch":[steps]}`, `{"cloud_task":"..."}` (async start + status poll to final), `{"act":{...}}`. One-shot helpers: `brain-client.js cloud "<task>"`, `brain-client.js batch '[steps]'`.
Revoke: delete `rocky-authorized.json` in app data + restart Rocky.

## Limits (honest)
- Live verified: pair, observe, open_app/open_url, coordinate click, close_app, volume set 100 then 50. New UIA/brightness/ask/batch/speed changes need live re-test after asar update.
- UIA element labels: provider implemented (bounded walk, password elements dropped, Win32 fallback); needs live Windows verification (Brave popup, DPI bounds, timing).
- Brightness WMI COM implemented; needs live laptop verification, Settings slider fallback on failure.
- MJPEG video ~8fps max changed-only (125ms tick, capture cost/RAM may lower it). Muse/Rock cannot ingest continuous video; it reads latest pushed frame per turn. Fast path is MJPEG/SSE frame push + one-trip batch/draw_lines; brain still outside, tunnel latency remains.

## Workflows
Save a named sequence once, replay it later. Commands (POST /command):
- `{"action":"workflow_save","name":"morning","steps":[{"action":"open_app","text":"notepad"},{"action":"observe"},{"action":"type","text":"hi"}]}`
- `workflow_list` (summaries only), `workflow_get`, `workflow_delete`, `workflow_replay` with `{"name":"..."}`.
Stored in app data `rocky-workflows.json` (max 100 workflows, 50 steps each).
Replay runs every step through the normal command path: takeover pause,
sensitive-window block, popup block, Safe Loop framing, and Harshith approval
for gated steps (delete/send/pay/lock/sleep...). A denied approval or any step
error stops the replay and reports which step. No approval bypass: saved steps
cannot contain workflow/batch/stop/resume/update actions, and input after
opening/closing a window needs an `observe` step before it (no blind typing).
Warning: step text is stored as plain JSON in app data — do not save
passwords or secrets inside a workflow.

## Updates (notify-only, dormant by default)
Rocky never downloads or installs updates by itself — no electron-updater,
no silent install. With no feed configured, `update_check` reports
`configured:false` and makes no network call. This is deliberate: Rocky is
unsigned, so a silent update would trip SmartScreen anyway, and silently
installing an unsigned binary fetched over the network would be unsafe.
Once Rocky is code-signed (below), real auto-update can be switched on.

**Activate (one of these, Harshith only — a brain command cannot set it):**
1. Rocky home screen → Settings → Updates: paste the feed URL, Save.
   (Persisted as `update_url` in `rocky-config.json` in app data;
   empty + Save turns checks off.)
2. Or set env `ROCKY_UPDATE_URL`, or hand-edit `rocky-config.json`:
   `{"update_url":"https://..."}`. Env wins over the file at startup.
The URL must be https (http only on loopback), no credentials.

**Feed formats (auto-detected):**
- **GitHub Releases (recommended):**
  `https://api.github.com/repos/<owner>/<repo>/releases/latest`
  Version comes from the release tag (`v2.1.0`), download from the
  `Rocky-Setup-*.exe` asset (else any `.exe`, else `.zip`, else the release
  page), notes from the release body, `sha256` from the asset digest when
  GitHub provides one. `.../releases` (list) also works: newest stable
  (non-draft, non-prerelease) wins. Note: the repo must be public for the
  unauthenticated API, or use latest.json instead.
- **latest.json anywhere https** (GitHub release asset / raw file, Drive
  direct-download link `https://drive.google.com/uc?export=download&id=<id>`,
  any static host; redirects are followed but must stay https):
  `{"version":"2.1.0","download_url":"https://.../Rocky-Setup-2.1.0-x64.exe","notes":"...","sha256":"<64 hex, optional>"}`
  Including `sha256` lets Harshith/Rock verify the downloaded setup matches
  what was published (integrity check, not a signature).

**Behaviour when on:** check at startup, every 6 hours, on Save, and via
Settings/tray "Check now". A newer version → one Windows notification per
version per session + tray/Settings "Download update" (opens the feed's
https link in the browser) + SSE `update_available` event.
`update_check` / `update_status` / `status.update` report
`configured, source (env|config|settings), current_version, latest_version,
update_available, download_url, sha256, checked_at` (feed URL itself is
never sent to the brain). Downloading and installing is always manual.

## Install on Windows laptop (proper app)
Close old Rocky first (same port 47615). Two ways:
1. **Installer (preferred):** run `Rocky-Setup-2.0.0-x64.exe` (NSIS, assisted,
   per-user, no admin). It installs to `%LOCALAPPDATA%\Programs\Rocky`,
   creates Desktop + Start Menu shortcuts, and adds an uninstall entry in
   Windows Settings > Apps > Rocky.
2. **Zip fallback:** extract `Rocky-2.0.0-win-x64.zip`, then double-click
   `install.bat` inside it (or beside the zip). It does the same per-user
   install: shortcuts, Settings > Apps uninstall entry, optional
   open-at-login prompt. `install.bat -OpenAtLogin` skips the prompt.
   Uninstall from Settings > Apps, or run `uninstall.bat` in the install
   folder (app data — pairing + workflows — is kept unless `-RemoveData`).
After install: Rocky icon on desktop/Start Menu/taskbar, tray icon (Open /
Pause / Open at login / Quit), home screen + top bar. Open-at-login is OFF
until Harshith turns it on (tray checkbox or installer prompt); a login
launch starts with bar + tray only. Brain pairs: `POST /pair` -> Allow once.
Build: `npm run pack:win` (NSIS + zip), `npm run pack:nsis`, `npm run pack`
(zip only). On Linux without Wine use `npm run pack:nsis:linux`:
electron-builder's bundled makensis compiles the installer, and
`scripts/build-nsis-linux.sh` extracts the uninstaller by parsing the PE
file (electron-builder's own macOS method) instead of running it under Wine
just to sign it — Rocky is unsigned, so there is nothing to sign. If Rocky
gets a signing certificate later, build on Windows or with real Wine.

### SmartScreen (honest, unsigned)
Rocky is **not code-signed** (no signing certificate). Windows SmartScreen
will likely show "Windows protected your PC" for the setup exe and possibly
`Rocky.exe` on first run, and the publisher will show as unknown. That is
expected for an unsigned app, not proof of malware — but only click
**More info -> Run anyway** for a copy that came from Harshith/Rock directly.
Each new unsigned version can warn again.

**There is no free way to make SmartScreen trust Rocky.** A self-signed
certificate is *not* trusted by SmartScreen/other PCs — it only helps if the
cert is manually installed into that one PC's Trusted Publishers store,
which is friction + a security footgun, so Rocky does not ship one and does
not fake signing. Real options, cheapest first (prices approximate, verify
before buying; none bought for this build):
1. **SignPath Foundation — free, but only for public open-source projects**
   (repo + releases public, OSI licence, manual approval). Rocky is private
   today, so not eligible unless Harshith open-sources it.
2. **Azure Trusted Signing — ~US$10/month**, Microsoft's cloud signing,
   electron-builder supports it (`win.azureSignOptions`). Catch: individual
   (non-business) eligibility has been limited to US/Canada with ID checks,
   so likely not available to Harshith in India; a registered business
   entity changes that.
3. **OV code-signing certificate — roughly US$200–400/year** via resellers
   (Sectigo/DigiCert etc.). Since 2023 keys must live on a hardware token or
   cloud HSM, so setup is more than a file. Publisher name shows correctly;
   SmartScreen reputation still has to build up over downloads/time, so
   warnings fade rather than vanish on day one.
4. **EV certificate — roughly US$300–600/year**, stricter vetting, historically
   faster SmartScreen reputation. Usually overkill for a personal app.
5. **Microsoft Store (MSIX) — one-time ~US$19 developer account**, Microsoft
   signs the package. But distribution becomes Store-only and the app must
   fit MSIX rules; a bigger change than signing the NSIS installer.

**Signing-ready, not signed:** `win.signAndEditExecutable` is on (the
electron-builder default) and no certificate is configured. When a cert
exists, build on Windows (or real Wine) with electron-builder's standard
env — `CSC_LINK` (path/URL/base64 of the .pfx) + `CSC_KEY_PASSWORD` — or
Azure Trusted Signing via `win.azureSignOptions`; no code change needed,
and only then should silent auto-update (electron-updater) be reconsidered.
