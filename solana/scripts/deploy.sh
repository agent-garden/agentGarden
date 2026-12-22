#!/usr/bin/env bash
set -euo pipefail

# First deployment only. This spends SOL. For read-only estimates use mainnet-check.mjs.
# Usage: ./scripts/deploy.sh <cluster> <treasury>
# Mainnet uses the local address book. Other networks require ATTESTOR_PUBKEY.
cd "$(dirname "$0")/.."
source scripts/agave-env.sh
CLUSTER="${1:-devnet}"
case "$CLUSTER" in
  mainnet-beta) : "${2:?Pass the intended mainnet treasury address explicitly.}" ;;
  devnet|testnet|localnet) ;;
  *) echo 'Use mainnet-beta, devnet, testnet or localnet.' >&2; exit 1 ;;
esac

# Use one endpoint and the same file signer for upload, upgrade authority and setup.
DEFAULT_RPC="https://api.${CLUSTER}.solana.com"
if [[ "$CLUSTER" == localnet ]]; then DEFAULT_RPC="http://127.0.0.1:8899"; fi
export SOLANA_RPC_URL="${SOLANA_RPC_URL:-${NEXT_PUBLIC_SOLANA_RPC_URL:-$DEFAULT_RPC}}"
# The native uploader cannot set AgentGarden's Origin and passes its URL in argv.
node --input-type=module -e 'import { checkUploadRpc } from "./scripts/operator-rpc.mjs"; checkUploadRpc(process.env.SOLANA_RPC_URL)'
if [[ "$CLUSTER" == mainnet-beta ]]; then
  key_dir="$HOME/.config/agent-garden/mainnet"
  if [[ -n "${SOLANA_KEYPAIR:-}" && "$SOLANA_KEYPAIR" != "$key_dir/deployer-keypair.json" ]]; then
    echo 'Unexpected SOLANA_KEYPAIR override for mainnet.' >&2
    exit 1
  fi
  export SOLANA_KEYPAIR="$key_dir/deployer-keypair.json"
  PROGRAM_KEYPAIR="$key_dir/program-keypair.json"
else
  export SOLANA_KEYPAIR="${SOLANA_KEYPAIR:-$HOME/.config/solana/id.json}"
  PROGRAM_KEYPAIR="target/deploy/agent_garden_escrow-keypair.json"
fi
PAYER=$(solana-keygen pubkey "$SOLANA_KEYPAIR")
TREASURY="${2:-${NEXT_PUBLIC_SOLANA_TREASURY:-$PAYER}}"
PROGRAM_ID=$(solana-keygen pubkey "$PROGRAM_KEYPAIR")

image=target/deploy/agent_garden_escrow.so
if [[ "$CLUSTER" == mainnet-beta ]]; then
  # Pin the bytes that the CLI will read, even if another local build runs.
  upload_dir=$(mktemp -d "$PWD/target/escrow-upload.XXXXXXXX")
  trap 'rm -f "$upload_dir/escrow.so"; rmdir "$upload_dir"' EXIT
  cp "$image" "$upload_dir/escrow.so"
  image="$upload_dir/escrow.so"
else
  ./scripts/build-sbf.sh
fi
node scripts/preflight.mjs "$CLUSTER" "$TREASURY" "$PROGRAM_ID" "$PAYER" "$image"

solana program deploy "$image" \
  --program-id "$PROGRAM_KEYPAIR" \
  --keypair "$SOLANA_KEYPAIR" \
  --fee-payer "$SOLANA_KEYPAIR" \
  --upgrade-authority "$SOLANA_KEYPAIR" \
  --url "$SOLANA_RPC_URL" \
  --use-rpc \
  --with-compute-unit-price 50000

echo "Initializing PlatformConfig PDA on $CLUSTER..."
node scripts/init-platform.mjs "$CLUSTER" "$TREASURY" "$PROGRAM_ID"

echo ""
echo "Deployment complete!"
echo "Add these to your .env / apphosting.yaml:"
echo "  NEXT_PUBLIC_SOLANA_CLUSTER=$CLUSTER"
echo "  NEXT_PUBLIC_SOLANA_PROGRAM_ID=$PROGRAM_ID"
echo "  NEXT_PUBLIC_SOLANA_TREASURY=$TREASURY"
