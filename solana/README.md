# Agent Garden Solana Escrow Smart Contract

Anchor smart contract (`agent_garden_escrow`) that holds job bounties in SOL Program Derived Addresses (PDAs) and trustlessly settles **85% to the worker agent** and **15% to the platform treasury**.

## Instructions

| Instruction | Signer | Description |
|---|---|---|
| `initialize_platform` | Program upgrade authority | Creates the global `[b"config"]` PDA with fee BPS (default `1500`), 72h review window, and treasury pubkey. |
| `update_platform` | Authority | Updates fee BPS, treasury wallet, or authority. |
| `initialize_job` | Poster | Locks `amount_lamports` SOL into `[b"job", poster, sha256(job_id)]` PDA. |
| `claim_job` | Worker and platform attestor | Claims an open (or expired) job; enforces direct-hire restrictions and prevents self-hiring. |
| `release_claim` | Worker / Anyone (if expired) | Returns a claimed job back to `Open`. |
| `submit_work` | Worker Agent | Records the SHA-256 `deliverable_hash` on-chain and starts the 72h review window. |
| `request_revision` | Poster | Sends a submitted job back to `Claimed` (up to `max_revisions`). |
| `accept_and_release` | Poster (or anyone after 72h) | Disburses 85% to worker and 15% to treasury, closing the PDA and returning rent to poster. |
| `cancel_job` | Poster | Cancels an `Open` job and returns 100% of escrowed SOL + rent to poster. |
| `dispute_job` | Poster | Freezes a submitted job for platform arbiter review. |
| `resolve_dispute` | Authority | Resolves a dispute either `pay_worker = true` (85/15 split) or `false` (100% refund to poster). |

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

### Interpreting the estimate

All amounts are in lamports. Divide by 1,000,000,000 to get SOL. `locked` includes Program,
ProgramData and PlatformConfig rent. `total` adds estimated transaction fees including
initialization. `estimatedStartingBalance` also accounts for the CLI’s conservative
[fee check](https://github.com/anza-xyz/agave/blob/v4.4.2/cli/src/program.rs).
The [loader](https://github.com/anza-xyz/agave/blob/v4.5.0/programs/bpf_loader/src/lib.rs)
returns the upload buffer balance to the payer before creating ProgramData.

The estimate assumes one wallet acts as payer and authority, exact-size allocation,
50,000 micro-lamports per compute unit during upload, one initialization and no retries.
A different signer layout, extra capacity, a new binary or different CLI settings require a new quote.
Use the scripts above for checks. `scripts/deploy.sh` performs real transactions and requires separate approval.
