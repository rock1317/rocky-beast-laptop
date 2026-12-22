#!/usr/bin/env bash
# Build the NSIS installer on Linux without Wine.
#
# Why: electron-builder compiles the installer with its bundled Linux
# makensis, but then runs the intermediate BUILD_UNINSTALLER exe under Wine
# only to extract uninstaller.exe so it can be code-signed. Rocky is
# unsigned, so that signing step is a no-op; the uninstaller can be
# extracted by parsing the PE file instead — which is exactly what
# electron-builder itself does on macOS (UninstallerReader). This script
# puts a tiny `wine` shim on PATH that performs that extraction, then runs
# the normal electron-builder NSIS target. The produced installer is the
# standard electron-builder output.
#
# If Rocky ever gets a signing certificate, stop using this shim: build on
# Windows or with real Wine so the uninstaller actually gets signed.
set -euo pipefail
cd "$(dirname "$0")/.."
export ROCKY_PROJECT="$PWD"
SHIM_DIR="$(mktemp -d /tmp/rocky-wine-shim.XXXXXX)"
trap 'rm -rf "$SHIM_DIR"' EXIT
cat > "$SHIM_DIR/wine" <<'SHIM'
#!/usr/bin/env node
// wine shim: builder calls `wine <installer.exe>` expecting the run to
// write <name>.__uninstaller.exe beside it. Extract it instead.
const path = require("node:path");
const installer = process.argv[2];
if (!installer || !installer.endsWith(".exe")) {
  console.error("wine-shim: expected installer exe path, got", installer);
  process.exit(1);
}
const { UninstallerReader } = require(
  path.join(process.env.ROCKY_PROJECT,
    "node_modules/app-builder-lib/out/targets/nsis/nsisUtil"));
const base = path.basename(installer).replace(/exe$/, "");
const out = path.join(path.dirname(installer), base + "__uninstaller.exe");
UninstallerReader.exec(installer, out)
  .then(() => console.log("wine-shim: extracted uninstaller to", out))
  .catch((e) => { console.error("wine-shim:", e); process.exit(1); });
SHIM
chmod +x "$SHIM_DIR/wine"
export PATH="$SHIM_DIR:$PATH"
export CSC_IDENTITY_AUTO_DISCOVERY=false
npx electron-builder --win nsis --x64 --publish never "$@"
