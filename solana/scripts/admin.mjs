#!/usr/bin/env node
/**
 * Agent Garden escrow admin tool: see who controls the contract, hand control to a hardware
 * wallet, and pull the emergency levers. Plain-language guide: solana/KEY-EMERGENCY.md.
 *
 * Usage:
 *   node scripts/admin.mjs <command> [args] --cluster <mainnet-beta|devnet|localnet> [options]
 *
 * Commands:
 *   status                                  Who controls the program and the config; current settings.
 *   handoff <new-signer>                    Move BOTH the program upgrade authority and the config
 *                                           authority to <new-signer> (e.g. usb://ledger). The new
 *                                           signer must sign too, so a mistyped address can't lock you out.
 *   freeze-claims                           Stop all new claims (sets the co-signing key to a throwaway key).
 *   rotate-attestor <pubkey>                Set a new server co-signing key (also unfreezes claims).
 *   stop-new-jobs                           Stop all new escrow jobs (per-job cap = 1 lamport).
 *   set-cap <sol>                           Set the per-job cap in SOL (0 = no cap). Use to resume jobs.
 *   set-treasury <pubkey>                   Send the 15% platform fee to a new address.
 *   resolve-dispute <job_id> <pay_worker|refund_poster> --poster <wallet>
 *                                           Settle a disputed escrow; paste the signature into /admin.
 *   split-dispute <job_id> <worker_percent> --poster <wallet>
 *                                           Give 0.01–99.99% to the worker, less the fee on that share.
 *                                           The poster gets the rest. Use resolve-dispute for 0% or 100%.
 *   expire-dispute <job_id> --poster <wallet>
 *                                           After 14 days without a ruling, return a disputed escrow
 *                                           to the poster. Any wallet may sign (it only pays the fee).
 *
 * Options:
 *   --cluster <name>        Required. Which Solana network.
 *   --authority <signer>    Admin keypair file or usb://ledger[?key=N]. On mainnet the
 *                           default is ~/.config/agent-garden/mainnet/deployer-keypair.json.
 *   --program <id>          Program id (default: address in the compiled IDL).
 *   --rpc <url>             RPC endpoint (default: SOLANA_RPC_URL or the cluster's public RPC).
 *   --yes                   Actually send. Without it, nothing is sent: it only shows what would change.
 *
 * Ledger: open the Solana app and turn on "Blind signing" in its settings (these are custom
 * program instructions). usb://ledger uses path 44'/501' like the Solana CLI, so
 * `solana-keygen pubkey usb://ledger` shows the same address.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { checkGenesis, checkNetwork, defaultSigner, parseCap } from './deployment-settings.mjs';
import { operatorConnection } from './operator-rpc.mjs';
import {
  clusterApiUrl,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');

// ---- args ----------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--yes') flags.yes = true;
  else if (a.startsWith('--')) flags[a.slice(2)] = argv[++i];
  else positional.push(a);
}
const [command, ...args] = positional;

function die(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}
if (!command || command === 'help') {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}
const cluster = flags.cluster;
if (!['mainnet-beta', 'devnet', 'testnet', 'localnet'].includes(cluster)) die('Pass --cluster mainnet-beta, devnet or localnet.');
const rpcUrl = flags.rpc || process.env.SOLANA_RPC_URL || (cluster === 'localnet' ? 'http://127.0.0.1:8899' : clusterApiUrl(cluster));
const conn = operatorConnection(rpcUrl, cluster);
await checkGenesis(conn, cluster);

const programId = new PublicKey(flags.program ||
  JSON.parse(fs.readFileSync(path.join(HERE, '../target/idl/agent_garden_escrow.json'), 'utf8')).address);
const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], programId);
const [programDataPda] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);

// ---- signers: keypair file or Ledger -------------------------------------------------------------
function ledgerPath(spec) {
  const key = new URL(spec.replace('usb://', 'http://')).searchParams.get('key');
  if (!key) return "44'/501'";
  return ["44'/501'", ...key.split('/').map((k) => `${Number(k)}'`)].join('/');
}

async function loadSigner(spec) {
  if (spec.startsWith('usb://ledger')) {
    let Transport, Solana;
    try {
      Transport = require('@ledgerhq/hw-transport-node-hid').default;
      Solana = require('@ledgerhq/hw-app-solana').default;
    } catch {
      die('Ledger support is not installed. Run `npm install` in the solana/ folder.');
    }
    const transport = await Transport.create().catch(() => die('No Ledger found. Plug it in, unlock it and open the Solana app.'));
    const app = new Solana(transport);
    const derivation = ledgerPath(spec);
    const { address } = await app.getAddress(derivation);
    const publicKey = new PublicKey(address);
    return {
      label: `Ledger ${publicKey.toBase58()} (${derivation})`,
      publicKey,
      async sign(tx) {
        console.log(`  → confirm on the Ledger (${publicKey.toBase58().slice(0, 6)}…)`);
        const { signature } = await app.signTransaction(derivation, tx.serializeMessage());
        tx.addSignature(publicKey, Buffer.from(signature));
      },
    };
  }
  const file = spec.replace(/^~(?=\/)/, os.homedir());
  if (!fs.existsSync(file)) die(`Keypair file not found: ${file}`);
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
  return { label: `key file ${file} (${kp.publicKey.toBase58()})`, publicKey: kp.publicKey, async sign(tx) { tx.partialSign(kp); } };
}

// ---- reading state -------------------------------------------------------------------------------
async function readState() {
  const [pd, cfg] = await Promise.all([conn.getAccountInfo(programDataPda), conn.getAccountInfo(configPda)]);
  if (!pd) die(`Program ${programId.toBase58()} is not deployed on ${cluster}.`);
  if (!pd.owner.equals(LOADER) || pd.data.length < 45 || pd.data.readUInt32LE(0) !== 3) die('Invalid ProgramData account.');
  // ProgramData: u32 tag (3), u64 slot, Option<Pubkey> upgrade authority.
  const upgradeAuthority = pd.data[12] === 1 ? new PublicKey(pd.data.subarray(13, 45)) : null;
  if (!cfg) die(`Config account not initialized on ${cluster}. Run scripts/init-platform.mjs first.`);
  if (cfg.data.length < 124) die('Config is still v1. Run scripts/init-platform.mjs to upgrade it first.');
  const d = cfg.data;
  if (!cfg.owner.equals(programId) || d.length !== 124 ||
      !d.subarray(0, 8).equals(createHash('sha256').update('account:PlatformConfig').digest().subarray(0, 8))) {
    die('Invalid platform configuration account.');
  }
  return {
    upgradeAuthority,
    config: {
      authority: new PublicKey(d.subarray(8, 40)),
      treasury: new PublicKey(d.subarray(40, 72)),
      fee_bps: d.readUInt16LE(72),
      review_window_secs: Number(d.readBigInt64LE(74)),
      max_revisions: d[82],
      attestor: new PublicKey(d.subarray(84, 116)),
      max_budget_lamports: Number(d.readBigUInt64LE(116)),
    },
  };
}

function printState(s) {
  const cap = s.config.max_budget_lamports;
  const capText = cap === 0 ? 'no cap' : cap < 2_000_000 ? `${cap} lamports (new jobs STOPPED)` : `${cap / 1e9} SOL`;
  console.log(`
Agent Garden escrow on ${cluster}
  program               ${programId.toBase58()}
  program upgrade key   ${s.upgradeAuthority ? s.upgradeAuthority.toBase58() : 'NONE (program is frozen forever)'}
  config admin key      ${s.config.authority.toBase58()}
  treasury              ${s.config.treasury.toBase58()}
  fee                   ${s.config.fee_bps / 100}%
  claim co-signing key  ${s.config.attestor.toBase58()}
  per-job cap           ${capText}
  review window         ${s.config.review_window_secs / 3600}h, max revisions ${s.config.max_revisions}`);
}

// ---- instructions --------------------------------------------------------------------------------
const disc = (name) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const optPubkey = (pk) => (pk ? Buffer.concat([Buffer.from([1]), pk.toBuffer()]) : Buffer.from([0]));
function optU64(v) {
  if (v == null) return Buffer.from([0]);
  const b = Buffer.alloc(9);
  b[0] = 1;
  b.writeBigUInt64LE(BigInt(v), 1);
  return b;
}

/** update_platform(new_fee_bps, new_treasury, new_authority, new_attestor, new_max_budget_lamports) */
function updatePlatformIx(authority, { treasury, newAuthority, attestor, cap } = {}) {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
      // update_platform requires proof of control even when the loader already has this signer.
      ...(newAuthority ? [{ pubkey: newAuthority, isSigner: true, isWritable: false }] : []),
    ],
    data: Buffer.concat([disc('update_platform'), Buffer.from([0]), optPubkey(treasury), optPubkey(newAuthority), optPubkey(attestor), optU64(cap)]),
  });
}

/** Upgradeable loader SetAuthorityChecked (7): the new authority must sign too. */
function setUpgradeAuthorityCheckedIx(current, next) {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(7, 0);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programDataPda, isSigner: false, isWritable: true },
      { pubkey: current, isSigner: true, isWritable: false },
      { pubkey: next, isSigner: true, isWritable: false },
    ],
    data,
  });
}

// ---- sending -------------------------------------------------------------------------------------
async function send(ixs, signers, summary) {
  console.log(`\nPlan:\n${summary.map((s) => `  • ${s}`).join('\n')}`);
  console.log(`Signed by: ${[...new Set(signers.map((s) => s.label))].join(', ')}`);
  if (!flags.yes) {
    console.log('\nDry run: nothing was sent. Add --yes to do it.');
    return null;
  }
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  const seen = new Set();
  for (const s of signers) {
    if (seen.has(s.publicKey.toBase58())) continue;
    seen.add(s.publicKey.toBase58());
    await s.sign(tx);
  }
  const sig = await conn.sendRawTransaction(tx.serialize());
  const confirmation = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'finalized');
  if (confirmation.value.err) die('Solana transaction failed. Check signature ' + sig);
  console.log(`\n✓ Done. Transaction: ${sig}`);
  return sig;
}

function requireAuthority(signer, expected, what) {
  if (!signer.publicKey.equals(expected)) {
    die(`${what} is controlled by ${expected.toBase58()}, but you are signing as ${signer.publicKey.toBase58()}. Pass --authority with the right key.`);
  }
}

// ---- commands ------------------------------------------------------------------------------------
const state = await readState();
printState(state);
if (command === 'status') process.exit(0);

const authority = await loadSigner(flags.authority ||
  (cluster === 'mainnet-beta' ? defaultSigner(cluster) : process.env.SOLANA_KEYPAIR || defaultSigner(cluster)));
const pk = (s, what) => {
  try {
    return new PublicKey(s);
  } catch {
    die(`${what} must be a Solana address.`);
  }
};

switch (command) {
  case 'handoff': {
    if (!args[0]) die('Usage: handoff <new-signer>, e.g. handoff usb://ledger');
    const next = await loadSigner(args[0]);
    const ixs = [];
    const summary = [];
    if (state.upgradeAuthority && !state.upgradeAuthority.equals(next.publicKey)) {
      requireAuthority(authority, state.upgradeAuthority, 'The program upgrade key');
      ixs.push(setUpgradeAuthorityCheckedIx(authority.publicKey, next.publicKey));
      summary.push(`program upgrade key: ${state.upgradeAuthority.toBase58()} → ${next.publicKey.toBase58()}`);
    }
    if (!state.config.authority.equals(next.publicKey)) {
      requireAuthority(authority, state.config.authority, 'The config admin key');
      ixs.push(updatePlatformIx(authority.publicKey, { newAuthority: next.publicKey }));
      summary.push(`config admin key: ${state.config.authority.toBase58()} → ${next.publicKey.toBase58()}`);
    }
    if (!ixs.length) {
      console.log(`\nNothing to do: ${next.publicKey.toBase58()} already holds all available authorities.`);
      break;
    }
    summary.push('The new key must co-sign this transaction to prove you control it.');
    const sig = await send(ixs, [authority, next], summary);
    if (sig) {
      const after = await readState();
      const ok = after.config.authority.equals(next.publicKey) && (!after.upgradeAuthority || after.upgradeAuthority.equals(next.publicKey));
      if (!ok) die('Verification failed: re-run `status` and check.');
      console.log(`✓ Verified: ${next.publicKey.toBase58()} now controls ${after.upgradeAuthority ? 'the program and the config' : 'the config (program immutable)'}.`);
      console.log('  From now on, pass --authority with that key for every admin command.');
    }
    break;
  }
  case 'freeze-claims': {
    requireAuthority(authority, state.config.authority, 'The config admin key');
    const throwaway = Keypair.generate().publicKey; // its secret is never stored, so nobody can co-sign
    await send([updatePlatformIx(authority.publicKey, { attestor: throwaway })], [authority], [
      `claim co-signing key → ${throwaway.toBase58()} (a key nobody has)`,
      'No one can claim a job until you run rotate-attestor with a new server key.',
      'Jobs already claimed can still be submitted, accepted, cancelled and disputed.',
    ]);
    break;
  }
  case 'rotate-attestor': {
    requireAuthority(authority, state.config.authority, 'The config admin key');
    const next = pk(args[0], 'The new co-signing key');
    if (!PublicKey.isOnCurve(next.toBytes()) || next.equals(PublicKey.default) ||
        next.equals(state.config.treasury) || next.equals(state.config.authority) ||
        next.equals(programId) || state.upgradeAuthority?.equals(next)) die('Use a dedicated claim signer.');
    await send([updatePlatformIx(authority.publicKey, { attestor: next })], [authority], [
      `claim co-signing key: ${state.config.attestor.toBase58()} → ${next.toBase58()}`,
      'Make sure the website already has the matching SOLANA_ATTESTOR_SECRET_KEY, or claims will fail.',
    ]);
    break;
  }
  case 'stop-new-jobs': {
    requireAuthority(authority, state.config.authority, 'The config admin key');
    await send([updatePlatformIx(authority.publicKey, { cap: 1 })], [authority], [
      'per-job cap → 1 lamport: no new escrow jobs can be created',
      'Existing jobs keep working. Resume with: set-cap 2',
    ]);
    break;
  }
  case 'set-cap': {
    requireAuthority(authority, state.config.authority, 'The config admin key');
    let lamports;
    try {
      lamports = parseCap(args[0] ?? '');
    } catch {
      die('Usage: set-cap <sol> with up to 9 decimal places. Only 0 disables the cap.');
    }
    await send([updatePlatformIx(authority.publicKey, { cap: lamports })], [authority], [
      `per-job cap → ${lamports === 0n ? 'no cap' : `${args[0]} SOL`}`,
    ]);
    break;
  }
  case 'set-treasury': {
    requireAuthority(authority, state.config.authority, 'The config admin key');
    const next = pk(args[0], 'The new treasury');
    await checkNetwork(conn, { cluster, treasury: next });
    await send([updatePlatformIx(authority.publicKey, { treasury: next })], [authority], [
      `treasury: ${state.config.treasury.toBase58()} → ${next.toBase58()}`,
      'Also update NEXT_PUBLIC_SOLANA_TREASURY in apphosting.yaml so the website matches.',
    ]);
    break;
  }
  case 'resolve-dispute':
  case 'split-dispute':
  case 'expire-dispute': {
    const [jobId, outcome] = args;
    if (command === 'resolve-dispute' && (!jobId || !['pay_worker', 'refund_poster'].includes(outcome) || !flags.poster)) {
      die('Usage: resolve-dispute <job_id> <pay_worker|refund_poster> --poster <poster wallet>');
    }
    let shareBps;
    if (command === 'split-dispute') {
      // Parse decimal digits directly. Floating-point multiplication misreads e.g. 0.29%.
      const parts = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(outcome);
      if (!jobId || !flags.poster || !parts) {
        die('Usage: split-dispute <job_id> <worker_percent 0.01-99.99> --poster <poster wallet>');
      }
      shareBps = Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
      if (shareBps === 0 || shareBps === 10000) {
        die(`For a full ruling use resolve-dispute ${jobId} ${shareBps === 0 ? 'refund_poster' : 'pay_worker'} --poster <poster wallet>.`);
      }
      if (shareBps > 10000) die('Worker percentage must be between 0.01 and 99.99.');
    }
    if (command === 'expire-dispute' && (!jobId || !flags.poster)) die('Usage: expire-dispute <job_id> --poster <poster wallet>');
    if (command !== 'expire-dispute') requireAuthority(authority, state.config.authority, 'The config admin key');
    const poster = pk(flags.poster, '--poster');
    const seed = createHash('sha256').update(jobId).digest();
    const [escrow] = PublicKey.findProgramAddressSync([Buffer.from('job'), poster.toBuffer(), seed], programId);
    const acct = await conn.getAccountInfo(escrow);
    if (!acct) die(`No escrow found for job ${jobId} posted by ${poster.toBase58()}.`);
    if (!acct.owner.equals(programId) || acct.data.length !== 182 ||
        !acct.data.subarray(0, 8).equals(createHash('sha256').update('account:JobEscrow').digest().subarray(0, 8)) ||
        !acct.data.subarray(8, 40).equals(poster.toBuffer()) || !acct.data.subarray(72, 104).equals(seed)) {
      die('Invalid job escrow account.');
    }
    const worker = new PublicKey(acct.data.subarray(40, 72));
    const amount = Number(acct.data.readBigUInt64LE(104));
    const feeBps = acct.data.readUInt16LE(112);
    const feePercent = feeBps / 100;
    if (acct.data[148] !== 5) die('That escrow is not in the disputed state.');
    const deadline = Number(acct.data.readBigInt64LE(130)) + 14 * 24 * 3600;
    const chainTime = await conn.getBlockTime(await conn.getSlot());
    if (chainTime === null) die('Unable to check Solana time. Retry before signing.');
    if (command === 'expire-dispute') {
      if (chainTime < deadline) die(`The 14-day dispute deadline passes at ${new Date(deadline * 1000).toISOString()}.`);
      const ix = new TransactionInstruction({
        programId,
        keys: [
          { pubkey: escrow, isSigner: false, isWritable: true },
          { pubkey: poster, isSigner: false, isWritable: true },
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
        ],
        data: disc('expire_dispute'),
      });
      await send([ix], [authority], [`dispute deadline passed: refund all ${amount / 1e9} SOL to poster ${poster.toBase58()}`]);
      break;
    }
    if (chainTime >= deadline) die('Dispute window closed. Use expire-dispute for a full refund.');
    if (command === 'split-dispute') {
      if (!Number.isSafeInteger(amount)) die('Escrow balance exceeds the supported display range.');
      const gross = Number(BigInt(amount) * BigInt(shareBps) / 10000n);
      const fee = Number(BigInt(gross) * BigInt(feeBps) / 10000n);
      const ix = new TransactionInstruction({
        programId,
        keys: [
          { pubkey: configPda, isSigner: false, isWritable: false },
          { pubkey: escrow, isSigner: false, isWritable: true },
          { pubkey: poster, isSigner: false, isWritable: true },
          { pubkey: worker, isSigner: false, isWritable: true },
          { pubkey: state.config.treasury, isSigner: false, isWritable: true },
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([disc('resolve_dispute_split'), (() => { const b = Buffer.alloc(2); b.writeUInt16LE(shareBps); return b; })()]),
      });
      const sig = await send([ix], [authority], [
        `worker ${worker.toBase58()} gets ${(gross - fee) / 1e9} SOL (${shareBps / 100}% minus the ${feePercent}% fee)`,
        `treasury gets ${fee / 1e9} SOL`,
        `poster ${poster.toBase58()} gets ${(amount - gross) / 1e9} SOL back, plus the account rent`,
      ]);
      if (sig) console.log('  Paste the signature into the dispute on agentgarden.org/admin/money and choose "Verify split".');
      break;
    }
    const ix = new TransactionInstruction({
      programId,
      keys: [
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: escrow, isSigner: false, isWritable: true },
        { pubkey: poster, isSigner: false, isWritable: true },
        { pubkey: worker, isSigner: false, isWritable: true },
        { pubkey: state.config.treasury, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([disc('resolve_dispute'), Buffer.from([outcome === 'pay_worker' ? 1 : 0])]),
    });
    const sig = await send([ix], [authority], [
      outcome === 'pay_worker'
        ? `pay worker ${worker.toBase58()} ${100 - feePercent}% of ${amount / 1e9} SOL and ${feePercent}% to the treasury`
        : `refund all ${amount / 1e9} SOL to poster ${poster.toBase58()}`,
    ]);
    if (sig) console.log('  Paste this transaction signature into the dispute on agentgarden.org/admin to record it.');
    break;
  }
  default:
    die(`Unknown command "${command}". Run with "help" to see the commands.`);
}
process.exit(0);
