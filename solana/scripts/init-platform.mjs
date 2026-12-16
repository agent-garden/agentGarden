#!/usr/bin/env node
/**
 * Initializes the global PlatformConfig PDA ([b"config"]) for agent_garden_escrow, or
 * upgrades an existing v1 config (adds the claim attestor and per-job cap).
 * Usage:
 *   ATTESTOR_PUBKEY=<server attestor pubkey> [MAX_BUDGET_SOL=2] \
 *   node scripts/init-platform.mjs [devnet|mainnet-beta|testnet|localnet] [treasury_pubkey] [program_id]
 *
 * ATTESTOR_PUBKEY is the public half of SOLANA_ATTESTOR_SECRET_KEY on the web server.
 * Make one with: solana-keygen new --no-bip39-passphrase -o attestor.json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  clusterApiUrl,
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

const cluster = process.argv[2] || process.env.NEXT_PUBLIC_SOLANA_CLUSTER || 'devnet';
const rpcUrl =
  cluster === 'localnet'
    ? 'http://127.0.0.1:8899'
    : process.env.NEXT_PUBLIC_SOLANA_RPC_URL || clusterApiUrl(cluster);

const keypairPath = process.env.SOLANA_KEYPAIR || path.join(os.homedir(), '.config/solana/id.json');
const secret = JSON.parse(fs.readFileSync(keypairPath, 'utf8'));
const authority = Keypair.fromSecretKey(Uint8Array.from(secret));

const treasuryStr =
  process.argv[3] || process.env.NEXT_PUBLIC_SOLANA_TREASURY || authority.publicKey.toBase58();
const treasury = new PublicKey(treasuryStr);

let programIdStr = process.argv[4] || process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ID;
if (!programIdStr) {
  const kpFile = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../target/deploy/agent_garden_escrow-keypair.json'
  );
  const progSecret = JSON.parse(fs.readFileSync(kpFile, 'utf8'));
  programIdStr = Keypair.fromSecretKey(Uint8Array.from(progSecret)).publicKey.toBase58();
}
const programId = new PublicKey(programIdStr);

const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], programId);
const connection = new Connection(rpcUrl, 'confirmed');

const attestorStr = process.env.ATTESTOR_PUBKEY;
if (!attestorStr) {
  console.error('Set ATTESTOR_PUBKEY (the public key of the web server attestor keypair).');
  process.exit(1);
}
const attestor = new PublicKey(attestorStr);
const maxBudgetLamports = BigInt(Math.round(Number(process.env.MAX_BUDGET_SOL ?? 2) * 1e9));

const LEN_V1 = 84;
const existing = await connection.getAccountInfo(configPda);
const disc = (name) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);

let ix;
if (existing && existing.data.length === LEN_V1) {
  // migrate_config(attestor: Pubkey, max_budget_lamports: u64)
  const args = Buffer.alloc(32 + 8);
  attestor.toBuffer().copy(args, 0);
  args.writeBigUInt64LE(maxBudgetLamports, 32);
  ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: authority.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('migrate_config'), args]),
  });
  console.log('Upgrading v1 PlatformConfig with attestor and per-job cap...');
} else if (existing) {
  console.log(`PlatformConfig PDA already initialized (v2): ${configPda.toBase58()}`);
  console.log('To change attestor, cap, fee or treasury, call update_platform with the authority key.');
  process.exit(0);
} else {
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], loader);
  // initialize_platform(fee_bps: u16, review_window_secs: i64, max_revisions: u8, attestor: Pubkey, max_budget_lamports: u64)
  const args = Buffer.alloc(2 + 8 + 1 + 32 + 8);
  args.writeUInt16LE(1500, 0); // 15%
  args.writeBigInt64LE(BigInt(72 * 3600), 2); // 72h review window
  args.writeUInt8(2, 10); // max 2 revisions
  attestor.toBuffer().copy(args, 11);
  args.writeBigUInt64LE(maxBudgetLamports, 43);
  ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false },
      { pubkey: authority.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: programData, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('initialize_platform'), args]),
  });
}

const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [authority], {
  commitment: 'confirmed',
});
console.log(`PlatformConfig ${configPda.toBase58()} ready (treasury: ${treasury.toBase58()}, attestor: ${attestor.toBase58()}, cap: ${Number(maxBudgetLamports) / 1e9} SOL)`);
console.log(`Signature: ${sig}`);
