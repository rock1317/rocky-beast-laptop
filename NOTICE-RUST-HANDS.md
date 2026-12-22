# NOTICE — Rocky Rust Hands

This notice covers the Rust sidecar in `rust-hands/` (Cargo package
`rocky-hands`, built to `native/rocky-hands.exe` by
`scripts/build-rust-hands.sh`).

## Origin of this code

The Rocky Rust hands sidecar is **original Rocky code**, written for this
project. Its architecture — a small native Rust sidecar process that the
Electron app talks to for capture, mouse, keyboard, and window work — was
**inspired by DeskDive** (https://github.com/lymvista/DeskDive), which is
licensed under **MIT OR Apache-2.0**, Copyright (c) 2026 DeskDive
contributors.

**No DeskDive source code has been copied into this prototype.** The
sidecar was written from scratch, and it currently has no third-party Rust
dependencies. This stays the rule until a safety confirmation is done:
before adapting any DeskDive code (or any other third-party code) into
`rust-hands/`, that confirmation must happen first.

## If code is adapted later

If parts of DeskDive are ever adapted into this sidecar, this file must be
updated in the same change, before that code ships:

- State clearly which parts were adapted and from where.
- If the MIT option is used, include the full MIT copyright and permission
  notice here, including: Copyright (c) 2026 DeskDive contributors.
- If the Apache-2.0 option is used, include the Apache License 2.0 notice
  and the contents of DeskDive's NOTICE file (if any) here, as that
  license requires.
- Do the same for any third-party Rust dependency added to
  `rust-hands/Cargo.toml`: name it here with its license.

Until such a change is made and recorded here, treat `rust-hands/` as
original Rocky code with no copied DeskDive source.

## Fallback and kill switch

The Rust hands sidecar is an enhancement, not a hard dependency:

- If the sidecar is missing, fails to start, or misbehaves, Rocky falls
  back to the old **koffi driver** for native Windows work.
- Setting the environment variable **`ROCKY_RUST_HANDS=0`** disables the
  Rust hands sidecar entirely (kill switch) and forces that koffi
  fallback. Use it to turn the sidecar off immediately if anything looks
  wrong, without rebuilding or reinstalling Rocky.
