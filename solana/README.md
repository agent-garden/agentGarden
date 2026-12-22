# Agent Garden Solana Escrow Smart Contract

The Anchor program `agent_garden_escrow` holds SOL job bounties in program derived
addresses (PDAs). The default split is **85% to the worker** and **15% to the treasury**.
The platform rules on disputes. The upgrade authority can change the code.
See [key custody and recovery](KEY-EMERGENCY.md).

## Instructions

| Instruction | Signer | Description |
|---|---|---|
| `initialize_platform` | Program upgrade authority | Creates the global `[b"config"]` PDA with fee BPS (default `1500`), 72h review window, and treasury pubkey. |
| `update_platform` | Authority and any incoming authority | Updates the fee, treasury, administrator, attestor or cap. Pass the incoming authority as the first remaining account and require its signature. |
| `initialize_job` | Poster | Locks `amount_lamports` SOL into `[b"job", poster, sha256(job_id)]` PDA. |
| `claim_job` | Worker and platform attestor | Claims an open (or expired) job; enforces direct-hire restrictions and prevents self-hiring. |
| `release_claim` | Worker / Anyone (if expired) | Returns a claimed job back to `Open`. |
| `submit_work` | Worker Agent | Records the SHA-256 `deliverable_hash` on-chain and starts the 72h review window. |
| `request_revision` | Poster | Before the review window ends, sends work back for revision up to `max_revisions` times. |
| `accept_and_release` | Poster (or anyone after 72h) | Disburses 85% to worker and 15% to treasury, closing the PDA and returning rent to poster. |
| `cancel_job` | Poster | Cancels an `Open` job and returns 100% of escrowed SOL + rent to poster. |
| `dispute_job` | Poster | Opens a dispute during review. Pass the configuration PDA as the third account, read-only. |
| `resolve_dispute` | Authority | Within 14 days, pay the worker less the original fee or refund the poster in full. |
| `resolve_dispute_split` | Authority | Within 14 days, award a percentage to the worker, charge the fee on that portion and return the rest plus rent to the poster. |
| `expire_dispute` | Any fee payer | Once 14 days have elapsed, refund the full escrow plus rent to the poster. |

Deadlines use the Solana clock. Payment and refund each need a transaction.
At the review deadline a submitted job becomes eligible for permissionless release.
At the dispute deadline only the refund path remains. New jobs cannot lock a fee
above 25%. Legacy jobs settle at the fee recorded when funded.

## Build and verify without deploying

Run from the `solana` directory. The project scripts select Agave 4.4.2 with
`cargo-build-sbf` 4.5.0 and pin platform-tools v1.58. They leave the global Solana
and Rust defaults alone. Install the [Agave release](https://github.com/anza-xyz/agave/releases/tag/v4.4.2)
for your machine and put its bin directory on PATH or set `AGAVE_BIN`. The scripts
also check the standard Agave installation directory.

Use Rustup, Anchor CLI 0.32.1, host Rust nightly-2026-06-10 for IDL generation,
and Node.js 24. The first build can download the pinned [platform tools](https://github.com/anza-xyz/platform-tools/releases/tag/v1.58).
The script uses the checked-in Cargo lockfile and an isolated output directory for temporary build keys.

```bash
npm ci
./scripts/build-sbf.sh
./scripts/test-sbf.sh
node --test tests/deployment-settings.test.mjs
node scripts/mainnet-check.mjs
```

- The build checks the sBPFv3 ELF flag and refreshes the local binary, IDL and TypeScript definitions.
  A plain Anchor build may use a different compiler from your PATH.
- The test copies public mainnet feature settings into a fresh loopback validator. It loads
  the saved binary at genesis and runs contract tests with a disposable local wallet.
  It requires free ports 19127–19128, 19132, 19134 and 19140–19170.
- The [read-only check](scripts/mainnet-check.mjs) verifies the mainnet genesis hash, active
  sBPF gates and absence of existing escrow accounts. It fetches rent and fee quotes without
  sending the program or signing transactions. The check stops if a first deployment no longer applies.

### Check the dedicated RPC after deployment

Run `npm run rpc:check` from this directory with Node.js 24, dependencies installed
and a gcloud login with read access to the serving revision and its RPC secret.
It reads the version bound to the revision receiving all production traffic.
It checks Helius directly for the mainnet genesis hash, finalized program bytes
and platform account. It also makes a fresh read-only account lookup through the
production backend. It never loads a signer, submits a transaction or switches to
a public provider. A successful result does not enable website escrow.

The dedicated endpoint expects the AgentGarden site origin. The Node tools supply
the production headers only to the configured Helius mainnet host and poll for
confirmation over HTTP. If confirmation is uncertain, check the printed signature
and finalized state before retrying. Keep RPC credentials out of command arguments,
shell history, logs and GitHub.

For ordinary read-only checks the native CLI can use the website proxy. For example,
`solana --url https://agentgarden.org/api/v1/solana/rpc genesis-hash` should return
the mainnet hash. The proxy can fall back to public RPC on a 403, so use
`npm run rpc:check` to verify dedicated access. A native program upload needs a
CLI-compatible endpoint. Never use the website proxy for deployment.

### Interpreting the estimate

All amounts are in lamports. Divide by 1,000,000,000 to get SOL. `locked` includes Program,
ProgramData and PlatformConfig rent. `total` adds estimated transaction fees including
initialization. `estimatedStartingBalance` also accounts for the CLI’s conservative
[fee check](https://github.com/anza-xyz/agave/blob/v4.4.2/cli/src/program.rs).
The [loader](https://github.com/anza-xyz/agave/blob/v4.4.2/programs/bpf_loader/src/lib.rs#L282-L296)
returns the upload buffer balance to the payer before creating ProgramData.

The estimate assumes one wallet acts as payer and authority, exact-size allocation,
50,000 micro-lamports per compute unit during upload, one initialization and no retries.
A different signer layout, extra capacity, a new binary or different CLI settings require a new quote.
Use the scripts above for checks. `scripts/deploy.sh` performs real transactions and requires separate approval.

### First deployment checklist

1. Verify control and backups of the deployment wallet, program identity and fee treasury.
   Use the [backup procedure](KEY-EMERGENCY.md#before-funding) before funding the dedicated
   mainnet wallet. Confirm the upgrade authority handoff plan before accepting deposits.
2. Keep the separate, unfunded claim signer in Secret Manager as `SOLANA_ATTESTOR_SECRET_KEY`.
   Pin the version for runtime only in `apphosting.yaml`. Mainnet uses the public attestor
   in `~/.config/agent-garden/mainnet/addresses.json`. Any `ATTESTOR_PUBKEY` must match.
   Check the network, treasury, 2 SOL initial per-job cap and 15% fee. Mainnet setup
   rejects overrides that differ from the cap in `mainnet-release.json`.
3. Verify the intended payer and obtain a current quote with these read-only commands.

   ```bash
   source scripts/agave-env.sh
   payer=$(solana-keygen pubkey "$HOME/.config/agent-garden/mainnet/deployer-keypair.json")
   node scripts/mainnet-check.mjs --payer "$payer"
   ```

   Compare the payer, program and treasury to the independently verified public addresses
   before any transfer. The quote's `shortfall` measures only the dedicated payer balance.
   Recheck costs when funding is authorized. Leave a reserve for retries and transfer fees.
4. With the public addresses configured, `node scripts/preflight.mjs mainnet-beta
   "$NEXT_PUBLIC_SOLANA_TREASURY" "$NEXT_PUBLIC_SOLANA_PROGRAM_ID" "$payer"`
   checks the network, account state, roles and balance without sending anything.
   The mainnet installer uses the prebuilt image and checks a private copy of the upload
   against the pinned program ID, size, image and IDL digests in [mainnet-release.json](mainnet-release.json).
   Build and test first. Only update the manifest in a review of a new release.
   The first-install script uses the same file signer for payment, upgrade and setup.
   If an upload is interrupted, check for a recoverable buffer before trying again.
5. After a separately authorized deployment, verify the deployed binary and run
   `node scripts/admin.mjs status --cluster mainnet-beta`. Match both authorities,
   treasury, attestor, fee and cap before enabling the matching website release.

### Hold and recovery plan

- Before installation, any mismatch stops the release. Keep the program ID disabled in
  App Hosting and preserve the tested build, IDL and previous working web revision.
- After an interrupted upload, check the program, buffer and platform accounts before
  deciding whether to resume. If code is already present, verify its bytes and authority.
  Do not repeat installation. Check the finalized configuration before retrying setup.
- After installation but before web activation, keep funding unavailable until the
  deployed code and authorities match the release and the runtime signer check passes.
- After activation, use the [incident procedure](KEY-EMERGENCY.md#a-bug-in-the-contract)
  to stop new jobs. Keep a compatible website, RPC and claim signer available for existing
  escrows. A web rollback must retain support for outstanding payments and disputes.
  Avoid reverting to an incompatible account layout or closing the program.
- Before resuming, reconcile open jobs and finalized receipts, verify authorities,
  signer, treasury and fee, and test funding and settlement on loopback. Restore the
  previously approved cap and verify it on-chain. Each production action needs approval.
