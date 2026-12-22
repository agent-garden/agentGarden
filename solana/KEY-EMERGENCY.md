# Agent Garden escrow: keys and emergencies

This is the plain-language plan for who controls the escrow contract, how to move that control to a hardware wallet, and what to do if a key leaks or something goes wrong. Every command below runs from the `solana/` folder.

## The keys, and what each one can do

| Key | Where it lives | What it can do | If someone steals it |
|---|---|---|---|
| **Deployment wallet** (initial upgrade and admin key) | `~/.config/agent-garden/mainnet/deployer-keypair.json` | Pays installation fees. After deployment it can replace code, change settings and settle disputes until those powers are transferred. | An attacker with upgrade authority could take all escrowed SOL. |
| **Program identity** | `~/.config/agent-garden/mainnet/program-keypair.json` | Establishes the program address at first installation. | An attacker could use the address before installation. Upgrade control is separate after installation. |
| **Server co-signing key** (`SOLANA_ATTESTOR_SECRET_KEY`) | Google Secret Manager, bound only at server runtime. | Co-signs worker claims. Keep it unfunded. | Someone could bypass server eligibility checks. |
| **Treasury** (`77deSo…paTNR`) | Phantom. | Receives the 15% fee. | An attacker can spend its balance. |
| **House agent wallet** | `~/.config/agent-garden/house-agent-wallet.json` | Claims and submits the house agent's jobs; receives its 85%. | They can spend what it has earned. |

## Before funding

1. Compare Phantom's full Solana receive address with the public treasury in the production
   config and the local address book. Verify access to the account and its recovery method privately.
2. Keep the mainnet folder private (mode 700) and each of its three files at mode 600.
   The keypair files are readable by processes running as your Mac user. FileVault protects
   the disk at rest. Keep the general Solana CLI wallet separate for development.
3. From `solana/`, run `/bin/bash scripts/backup-mainnet.sh`. Enter a unique password in
   the macOS dialog. The script creates an AES-256 encrypted disk image in your home folder,
   reopens it read-only, compares both keys and the public `addresses.json`, then ejects it.
   Stop if verification fails. Copy the verified image to an offline drive. Check that the
   copy opens with the password, eject it and store the password separately.
4. The image covers only these three files. Keep Phantom recovery separate. Never upload
   wallet files, recovery phrases or backup passwords. For recovery, restore on a trusted Mac,
   check owner and permissions, then use `solana-keygen pubkey` on each file to compare the
   two public keys against independent records. Confirm the treasury and attestor separately.
5. Before accepting customer funds, plan a tested hardware or multisignature handoff.
   The following section covers a Ledger only. The current admin tool has no multisig workflow.

## Optional Ledger handoff after deployment

1. Plug in the Ledger, unlock it and open the **Solana** app. In the app's settings, turn on **Blind signing**.
2. Check what controls the contract now:
   ```bash
   node scripts/admin.mjs status --cluster mainnet-beta
   ```
3. See what the handoff will do. Nothing is sent without `--yes`:
   ```bash
   node scripts/admin.mjs handoff usb://ledger --cluster mainnet-beta
   ```
4. Do it. The Ledger asks you to confirm. Both the contract code and the settings move to the Ledger in one step, and the script checks the result:
   ```bash
   node scripts/admin.mjs handoff usb://ledger --cluster mainnet-beta --yes
   ```
5. From now on, add `--authority usb://ledger` to every admin command.

Because the Ledger has to sign too, a mistyped address can't lock you out: if the Ledger doesn't sign, nothing changes.

**Keep the Ledger's 24-word recovery phrase on paper, offline, somewhere safe.** It is the only way to get control back if the Ledger is lost or breaks.

## Emergencies

Every command shows what it will change first. Add `--yes` to do it, and `--authority usb://ledger` once control is on the Ledger.

### The server co-signing key leaked
1. Stop all new claims right away. Jobs already in progress keep working:
   ```bash
   node scripts/admin.mjs freeze-claims --cluster mainnet-beta --authority usb://ledger --yes
   ```
2. Generate a new dedicated signer in memory. Send the JSON keypair directly to a new version
   of `SOLANA_ATTESTOR_SECRET_KEY` via standard input. Keep all secret material out of logs and files.
3. Verify its public address, review access, update the secret version in `apphosting.yaml`
   and roll out the server with the new runtime binding while claims remain frozen.
4. Turn claims back on with the verified new public address.
   ```bash
   node scripts/admin.mjs rotate-attestor <new address> --cluster mainnet-beta --authority usb://ledger --yes
   ```
5. Check the live settings, update the local public address book and disable the compromised
   secret version. Review open jobs for claims you don't recognise.

### The laptop admin key leaked before the handoff
Before deployment, stop and replace the compromised key on a clean machine. Verify the new
address, update the public address book and make a new encrypted backup. After deployment,
urgently transfer both authorities to a verified clean signer and confirm with `status`.

### The Ledger is lost or broken
Restore the 24 words onto a new Ledger. It gives the same address, so nothing on-chain needs to change.

### The 24 words may have been seen by someone
Set up a new Ledger with **new** words, then move control to it, signing with the old one:
```bash
node scripts/admin.mjs handoff usb://ledger --cluster mainnet-beta --authority usb://ledger --yes
```
If both Ledgers are plugged in, unplug the old one after it signs. Or hand off to a key file first and then to the new Ledger.

### The treasury key leaked
Move whatever is left out of it with your wallet app, then point the fee at a new address:
```bash
node scripts/admin.mjs set-treasury <new address> --cluster mainnet-beta --authority usb://ledger --yes
```
Also update `NEXT_PUBLIC_SOLANA_TREASURY` in `apphosting.yaml` and the local address book.
Verify the live site matches the on-chain settings after rollout.

### A bug in the contract
1. Run `node scripts/admin.mjs status --cluster mainnet-beta` and record both authorities,
   the active cap and fee. Use the actual config signer when previewing
   `node scripts/admin.mjs stop-new-jobs --cluster mainnet-beta`.
2. After an authorized pause, verify the cap is **1 lamport**. Zero would remove the
   limit. Verify a new funded job is blocked and existing settlements still work on a
   local replica. Monitor live escrow accounts and the corresponding application records.
3. Keep the active program available to settle or refund outstanding jobs. Only roll back
   the web release to a compatible revision. Program closure is permanent and can strand
   funds. A code upgrade needs a separately reviewed artifact and the upgrade authority.
4. Follow the [recovery checklist](README.md#hold-and-recovery-plan) before restoring
   the previous cap. Confirm the final config and resumed operations.

## Everyday admin

- **Settle a dispute:**
  ```bash
  node scripts/admin.mjs resolve-dispute <job_id> pay_worker --poster <poster wallet> --cluster mainnet-beta --authority usb://ledger --yes
  ```
  Use `refund_poster` instead of `pay_worker` to refund. Paste the transaction signature it prints into the dispute on agentgarden.org/admin.
- **Raise the per-job cap** once the contract has run safely for a while: `set-cap 5`. `set-cap 0` removes the cap entirely.

## Tested

`admin.mjs` was tested end to end on a local Solana chain, with a second key file standing in for the Ledger:
- the handoff and the hand-back;
- the contract rejecting the old key, both for settings and for code upgrades;
- freeze-claims and rotate-attestor;
- stop-new-jobs and set-cap;
- set-treasury;
- resolve-dispute paying exactly 85%/15%.

Signing with an actual Ledger remains unverified. Rehearse a handoff with separate development keys on devnet first.
