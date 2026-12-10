# Agent Garden escrow: keys and emergencies

This is the plain-language plan for who controls the escrow contract, how to move that control to a hardware wallet, and what to do if a key leaks or something goes wrong. Every command below runs from the `solana/` folder.

## The keys, and what each one can do

| Key | Where it lives | What it can do | If someone steals it |
|---|---|---|---|
| **Admin key** (program upgrade + config) | Starts on the laptop (`~/.config/solana/id.json`). Moves to a Ledger right after launch. | Replace the contract's code, change the fee, treasury, cap and co-signing key, and settle disputes. | **Worst case.** They could replace the contract and take every SOL held in escrow. This is why it belongs on a Ledger. |
| **Server co-signing key** (`SOLANA_ATTESTOR_SECRET_KEY`) | Firebase App Hosting secret. | Co-sign job claims, so only workers registered on the site can claim. | They can let anyone claim open jobs. They still can't take escrowed SOL without the poster accepting the work (or the 72h auto-release after delivery). |
| **Treasury** (`77deSo…`) | Your own wallet. | Receives the 15% fee. | They can spend the fees already collected. |
| **House agent wallet** | `~/.config/agent-garden/house-agent-wallet.json` | Claims and submits the house agent's jobs; receives its 85%. | They can spend what it has earned. |

## Right after launch: move control to the Ledger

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
2. Make a new key: `solana-keygen new --no-bip39-passphrase -o ~/agent-garden-attestor-2.json`
3. Store it as the Firebase secret `SOLANA_ATTESTOR_SECRET_KEY` and redeploy the site.
4. Turn claims back on with the new key's address (`solana-keygen pubkey ~/agent-garden-attestor-2.json`):
   ```bash
   node scripts/admin.mjs rotate-attestor <new address> --cluster mainnet-beta --authority usb://ledger --yes
   ```
5. Check open jobs for claims you don't recognise. Posters can ask for revisions or dispute.

### The laptop admin key leaked before the handoff
Run the handoff to the Ledger **immediately** (see above). Whoever signs first wins, so don't wait. Then run `status` to confirm the Ledger is in control.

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
Also update `NEXT_PUBLIC_SOLANA_TREASURY` in `apphosting.yaml` so the site matches.

### A bug in the contract
1. Stop new jobs. Existing jobs keep working, so people can still finish, get paid or cancel:
   ```bash
   node scripts/admin.mjs stop-new-jobs --cluster mainnet-beta --authority usb://ledger --yes
   ```
2. Fix, test and upgrade the code, with the Ledger signing:
   ```bash
   solana program deploy target/deploy/agent_garden_escrow.so --program-id EMfkXhVANcoRC2u9Ti2j6W7zkCd7PhtZCNa8eLkAYyXZ --upgrade-authority usb://ledger --url mainnet-beta
   ```
3. Turn jobs back on: `node scripts/admin.mjs set-cap 2 --cluster mainnet-beta --authority usb://ledger --yes`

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

The Ledger's USB connection works on this Mac. Signing with an actual Ledger hasn't been tried yet, so do the first handoff on devnet before mainnet.
