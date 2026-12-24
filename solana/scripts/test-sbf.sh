#!/usr/bin/env bash
# Exercise the saved release image at genesis using an isolated, disposable validator.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/agave-env.sh
program=agent_garden_escrow
image="$PWD/target/deploy/$program.so"
program_id=$(node -p "require('./target/idl/$program.json').address")
test -s "$image"
work=$(mktemp -d "$PWD/target/local-sbf.XXXXXXXX")
validator_pid=''
cleanup() {
  if [[ -n "$validator_pid" ]]; then
    kill "$validator_pid" 2>/dev/null || true
    wait "$validator_pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
export ANCHOR_WALLET="$work/test-authority.json"
export ANCHOR_PROVIDER_URL=http://127.0.0.1:19127
solana-keygen new --silent --no-bip39-passphrase --outfile "$ANCHOR_WALLET" >/dev/null
authority=$(solana-keygen pubkey "$ANCHOR_WALLET")
export LOCAL_FIXTURE_POSTER="$work/fixture-poster.json"
solana-keygen new --silent --no-bip39-passphrase --outfile "$LOCAL_FIXTURE_POSTER" >/dev/null
node tests/deadline-fixtures.mjs "$work/accounts" "$(solana-keygen pubkey "$LOCAL_FIXTURE_POSTER")"
# Mainnet is used only to copy the active feature set at startup.
solana-test-validator --quiet --url https://api.mainnet-beta.solana.com --clone-feature-set \
  --bind-address 127.0.0.1 --rpc-port 19127 --faucet-port 19132 \
  --gossip-port 19134 --dynamic-port-range 19140-19170 --ledger "$work/ledger" \
  --mint "$authority" --account-dir "$work/accounts" --upgradeable-program "$program_id" "$image" "$authority" \
  >"$work/validator.log" 2>&1 &
validator_pid=$!
for attempt in {1..90}; do
  if ! kill -0 "$validator_pid" 2>/dev/null; then
    tail -25 "$work/validator.log" >&2
    exit 1
  fi
  if [[ "$(curl -fsS --max-time 2 "$ANCHOR_PROVIDER_URL/health" 2>/dev/null || true)" == ok ]]; then
    # Refuse to use a different process already listening on this port.
    solana balance "$authority" --url "$ANCHOR_PROVIDER_URL" --lamports | grep -E '^[1-9][0-9]* lamport' >/dev/null
    node_modules/.bin/tsc "tests/$program.ts" --module commonjs --target es2020 --esModuleInterop --noCheck --outDir "$work"
    node_modules/.bin/mocha --timeout 30000 "$work/$program.js"
    exit 0
  fi
  sleep 1
done
tail -25 "$work/validator.log" >&2
echo 'Local validator did not become ready.' >&2
exit 1
