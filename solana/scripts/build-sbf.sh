#!/usr/bin/env bash
# Local release build only. Never sign, send, or regenerate the program identity.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/agave-env.sh

program=agent_garden_escrow
version=v1.58
tools="$HOME/.cache/solana/$version/platform-tools"
if [[ ! -x "$tools/rust/bin/rustc" ]]; then
  cargo-build-sbf --install-only --tools-version "$version" --no-rustup-override
fi
test -x "$tools/rust/bin/rustc"
test -x "$tools/llvm/bin/llvm-readelf"
mkdir -p target/{deploy,idl,types}
out=$(mktemp -d "$PWD/target/sbf-build.XXXXXXXX")
trap 'rm -rf "$out"' EXIT

# Isolate the builder's generated scratch keypair from the real target/deploy.
# Explicit compiler paths leave the machine-wide Rust and Solana defaults alone.
"$AGAVE_BIN/solana" --version
"$AGAVE_BIN/cargo-build-sbf" -V | sed -n '1p'
echo "Selected platform-tools $version"
"$tools/rust/bin/rustc" --version
PATH="$tools/rust/bin:$tools/llvm/bin:$PATH" cargo-build-sbf \
  --tools-version "$version" --skip-tools-install --no-rustup-override \
  --arch v3 --optimize-size --manifest-path "programs/$program/Cargo.toml" \
  --sbf-out-dir "$out" -- --locked
header=$("$tools/llvm/bin/llvm-readelf" -h "$out/$program.so")
grep -Eq 'Flags:[[:space:]]+0x3$' <<<"$header" || {
  echo 'Expected sBPFv3. Refusing to publish this build to target/deploy.' >&2
  exit 1
}

# Build the IDL with the host Rust toolchain, never the SBF cross-compiler.
anchor_bin="${ANCHOR_BIN:-$HOME/.avm/bin/anchor-0.32.1}"
if [[ ! -x "$anchor_bin" ]]; then anchor_bin=anchor; fi
[[ "$("$anchor_bin" --version)" == 'anchor-cli 0.32.1' ]] || {
  echo 'Anchor CLI 0.32.1 required.' >&2
  exit 1
}
RUSTUP_TOOLCHAIN="${IDL_TOOLCHAIN:-nightly-2026-06-10}" "$anchor_bin" idl build \
  -o "$out/$program.json" -t "$out/$program.ts" -- --locked
mv "$out/$program.json" target/idl/
mv "$out/$program.ts" target/types/
mv "$out/$program.so" target/deploy/
wc -c "target/deploy/$program.so"
shasum -a 256 "target/deploy/$program.so"
