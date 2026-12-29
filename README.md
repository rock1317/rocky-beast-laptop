# Rocky Personal Assistant

Rocky Personal Assistant is Harshith's personal employee on the laptop —
eyes + hands for the computer. Brain (Rock or any AI model) connects
outside. Windows x64.

## Install Rocky (easy way)

[![Download Rocky](https://img.shields.io/badge/Download-Rocky%20Setup-blue?style=for-the-badge)](https://github.com/rock1317/rocky-beast-laptop/releases/latest)

1. Click **Download Rocky Setup** above — it opens the latest GitHub Release.
2. Download `Rocky-Setup-<version>-x64.exe` from the release assets.
3. Double-click it and install.
4. If Windows shows a warning (Rocky is unsigned): **More info → Run anyway**.
   Only do this for a copy you downloaded from this repo.
5. Open Rocky, then pair your brain: Rocky asks once, click **Allow**.

Old versions stay in [Releases](https://github.com/rock1317/rocky-beast-laptop/releases)
— pick any version there. Backup download (older build):
[Rocky Setup on Google Drive](https://drive.google.com/file/d/1yZUlrYoQUtNatefj5wlV1mflzrhJaadM/view?usp=drivesdk)

## Update Rocky

Inside Rocky: **Settings → Updates**. Set the feed URL once to:

```
https://api.github.com/repos/rock1317/rocky-beast-laptop/releases/latest
```

Rocky then tells you when a new release is out and what is inside it.
Rocky never installs updates silently — you click, you approve.

## Install from source (developers)

Needs Windows x64, Node.js 20+, Rust (stable).

```powershell
git clone https://github.com/rock1317/rocky-beast-laptop.git
cd rocky-beast-laptop
npm ci
cargo build --release --manifest-path rust-hands/Cargo.toml
New-Item -ItemType Directory -Force native | Out-Null
Copy-Item rust-hands/target/release/rocky-hands.exe native/
New-Item -ItemType Directory -Force build | Out-Null
[IO.File]::WriteAllBytes("build/icon.png", [Convert]::FromBase64String((Get-Content assets/icon.png.b64 -Raw)))
[IO.File]::WriteAllBytes("build/icon.ico", [Convert]::FromBase64String((Get-Content assets/icon.ico.b64 -Raw)))
Copy-Item build/icon.png src/icon.png
npm start          # run Rocky
npm run pack:win   # build Rocky-Setup-<version>-x64.exe + zip into dist/
```

Fallback installer (no NSIS): put `scripts/install.bat` beside the
`Rocky-<version>-win-x64.zip` and double-click it. Per-user install to
`%LOCALAPPDATA%\Programs\Rocky`, Desktop/Start Menu shortcuts, Settings →
Apps uninstall entry. No admin needed.

## Make a new release (Harshith / Rock)

GitHub → **Actions → Release Rocky → Run workflow**, or push a tag
`v<version>` matching `package.json`. GitHub builds the Windows installer +
zip and publishes them to **Releases**. Old releases are kept, never deleted.
Repo code stays clean/new only — `dist/` and `node_modules/` are not in git.

## What is inside

- `src/` — Electron app: core, server, UI bar/home, updater, cloud brain
- `rust-hands/` — Rust native hands: screen, mouse, keyboard, windows
- `bin/brain-client.js` — brain client: pair, observe, act, live feed
- `scripts/` — install/uninstall, Rust build, benchmarks
- `voice/`, `updates/` — voice plan, update notes
- `docs/DEV-README.md` — full developer notes, limits, safety rules

Safety: pair approval on the laptop, hashed tokens, approval before
delete/send/pay/lock/sleep, sensitive password/banking windows blocked.
API keys live in Rocky settings only — never in this repo.
