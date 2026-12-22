#!/usr/bin/env bash
# Build Rocky's Rust hands sidecar (rust-hands/) for Windows x64.
#
# Usage:
#   scripts/build-rust-hands.sh           Cross-compile the release exe and
#                                         copy it to native/rocky-hands.exe
#   scripts/build-rust-hands.sh --test    Run `cargo test` on this host
#                                         (extra args are forwarded to it)
#
# Toolchain lookup:
#   - RUSTUP_HOME / CARGO_HOME keep their existing values when set.
#     When unset, they default to ~/workspace/.rustup and
#     ~/workspace/.cargo if those directories exist (the workspace-local
#     rustup install), otherwise rustup/cargo use their own defaults.
#   - cargo is taken from $CARGO_HOME/bin/cargo when present, else PATH.
#   - The Windows build also needs the MinGW linker
#     x86_64-w64-mingw32-gcc on PATH and the Rust target
#     x86_64-pc-windows-gnu installed.
#
# The crate (package rocky-hands) has no dependencies; this script does
# not fetch anything from the network.
set -euo pipefail

TARGET="x86_64-pc-windows-gnu"
LINKER=""

cd "$(dirname "$0")/.."
PROJECT_DIR="$PWD"
CRATE_DIR="$PROJECT_DIR/rust-hands"
MANIFEST="$CRATE_DIR/Cargo.toml"
BUILT_EXE="$CRATE_DIR/target/$TARGET/release/rocky-hands.exe"
DEST_EXE="$PROJECT_DIR/native/rocky-hands.exe"

fail() {
  echo "build-rust-hands: error: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  scripts/build-rust-hands.sh           Build native/rocky-hands.exe (Windows x64)
  scripts/build-rust-hands.sh --test    Run cargo test on this host
                                        (extra args are forwarded to cargo test)
  scripts/build-rust-hands.sh --help    Show this help
EOF
}

MODE="build"
case "${1:-}" in
  "")
    ;;
  --test)
    MODE="test"
    shift
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "build-rust-hands: error: unknown argument: $1" >&2
    usage >&2
    exit 2
    ;;
esac

if [ "$MODE" = "build" ] && [ "$#" -gt 0 ]; then
  echo "build-rust-hands: error: unexpected arguments: $*" >&2
  usage >&2
  exit 2
fi

# --- Toolchain homes -------------------------------------------------------
# Only default to the workspace-local install when it is actually there,
# so a normal ~/.rustup / ~/.cargo setup keeps working untouched.
if [ -z "${RUSTUP_HOME:-}" ] && [ -n "${HOME:-}" ] && [ -d "$HOME/workspace/.rustup" ]; then
  export RUSTUP_HOME="$HOME/workspace/.rustup"
fi
if [ -z "${CARGO_HOME:-}" ] && [ -n "${HOME:-}" ] && [ -d "$HOME/workspace/.cargo" ]; then
  export CARGO_HOME="$HOME/workspace/.cargo"
fi

# --- cargo -----------------------------------------------------------------
CARGO=""
if [ -n "${CARGO_HOME:-}" ] && [ -x "$CARGO_HOME/bin/cargo" ]; then
  CARGO="$CARGO_HOME/bin/cargo"
elif command -v cargo >/dev/null 2>&1; then
  CARGO="$(command -v cargo)"
else
  cat >&2 <<EOF
build-rust-hands: error: cargo not found; the Rust toolchain is missing.
  Looked in: ${CARGO_HOME:-<CARGO_HOME unset>}/bin/cargo and on PATH.
  Install Rust with rustup (https://rustup.rs), or point CARGO_HOME /
  RUSTUP_HOME at an existing install, e.g. the workspace-local one:
    export RUSTUP_HOME="\$HOME/workspace/.rustup"
    export CARGO_HOME="\$HOME/workspace/.cargo"
  Then add the Windows target:
    rustup target add $TARGET
EOF
  exit 1
fi

[ -f "$MANIFEST" ] || fail "crate manifest not found: $MANIFEST"

# --- Host tests ------------------------------------------------------------
if [ "$MODE" = "test" ]; then
  echo "build-rust-hands: running cargo test on host ($CARGO)"
  exec "$CARGO" test --manifest-path "$MANIFEST" "$@"
fi

# --- Windows cross-build ---------------------------------------------------
# Linker: gcc-mingw preferred; llvm-mingw clang also works (workspace
# .llvm-mingw). Note: llvm-mingw lacks libgcc/libgcc_eh archives Rust's
# gnu target asks for; empty libgcc.a + libunwind.a copied to libgcc_eh.a
# in its lib dir fixes the link (panic=abort, unwind symbols from libunwind).
for cand in x86_64-w64-mingw32-gcc x86_64-w64-mingw32-clang \
  "$HOME/workspace/.llvm-mingw/bin/x86_64-w64-mingw32-clang"; do
  if command -v "$cand" >/dev/null 2>&1 || [ -x "$cand" ]; then LINKER="$cand"; break; fi
done
if [ -z "$LINKER" ]; then
  cat >&2 <<EOF
build-rust-hands: error: MinGW linker (x86_64-w64-mingw32-gcc/clang) not found on PATH.
  It is required to cross-compile for $TARGET.
  On Debian/Ubuntu install it with:
    sudo apt install gcc-mingw-w64-x86-64
  (Host tests do not need it: scripts/build-rust-hands.sh --test)
EOF
  exit 1
fi

# Point cargo at the linker we just verified, unless the caller set one.
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="${CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER:-$LINKER}"

echo "build-rust-hands: cargo:  $CARGO"
echo "build-rust-hands: target: $TARGET (linker: $LINKER)"
echo "build-rust-hands: building rust-hands (release)..."

if ! "$CARGO" build --release --target "$TARGET" --manifest-path "$MANIFEST"; then
  cat >&2 <<EOF
build-rust-hands: error: cargo build failed for $TARGET.
  If the error above says the target / standard library is missing,
  install it with:
    rustup target add $TARGET
  (using the same RUSTUP_HOME/CARGO_HOME as this script:
   RUSTUP_HOME=${RUSTUP_HOME:-<unset>} CARGO_HOME=${CARGO_HOME:-<unset>})
EOF
  exit 1
fi

[ -f "$BUILT_EXE" ] || fail "build reported success but exe is missing: $BUILT_EXE"

mkdir -p "$PROJECT_DIR/native"
cp -f "$BUILT_EXE" "$DEST_EXE"
chmod +x "$DEST_EXE" 2>/dev/null || true

SIZE_BYTES="$(wc -c < "$DEST_EXE" | tr -d '[:space:]')"
if command -v sha256sum >/dev/null 2>&1; then
  SHA256="$(sha256sum "$DEST_EXE" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  SHA256="$(shasum -a 256 "$DEST_EXE" | awk '{print $1}')"
else
  SHA256="<unavailable: no sha256sum/shasum on PATH>"
fi

echo "build-rust-hands: built $DEST_EXE"
echo "build-rust-hands: size:   $SIZE_BYTES bytes"
echo "build-rust-hands: sha256: $SHA256"
