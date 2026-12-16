#!/usr/bin/env bash
# Source only in a project script. Never switch the global Solana installation.
agave_bin() {
  local dir
  for dir in "${AGAVE_BIN:-}" "$(dirname "$(command -v solana || echo /missing/solana)")" \
    "$HOME"/.local/share/solana/install/releases/*/solana-release/bin; do
    [[ -x "$dir/solana" && -x "$dir/cargo-build-sbf" ]] || continue
    [[ "$("$dir/solana" --version)" == "solana-cli 4.4.2 "* ]] || continue
    [[ "$("$dir/cargo-build-sbf" --version)" == "cargo-build-sbf 4.5.0"$'\n'* ]] || continue
    printf '%s\n' "$dir"
    return 0
  done
  echo 'Agave 4.4.2 with cargo-build-sbf 4.5.0 required. Set AGAVE_BIN to its bin directory.' >&2
  return 1
}
AGAVE_BIN=$(agave_bin)
export AGAVE_BIN
export PATH="$AGAVE_BIN:$PATH"
