#!/usr/bin/env node
/**
 * Initializes the global PlatformConfig PDA ([b"config"]) for agent_garden_escrow, or
 * upgrades an existing v1 config (adds the claim attestor and per-job cap).
 * Usage:
 *   ATTESTOR_PUBKEY=<server attestor pubkey> [MAX_BUDGET_SOL=2] \
 *   node scripts/init-platform.mjs [devnet|mainnet-beta|testnet|localnet] [treasury_pubkey] [program_id]
 *
 * ATTESTOR_PUBKEY is the public half of SOLANA_ATTESTOR_SECRET_KEY on the web server.
 * Mainnet reads the public attestor from the local address book and checks any override.
 * It requires explicit cluster and treasury arguments. Build the IDL first.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  Keypair,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

import { checkNetwork, defaultSigner, deploymentSettings, verifyReleaseFiles } from './deployment-settings.mjs';
import { operatorConnection } from './operator-rpc.mjs';

const [cluster, treasuryAddress, programAddress] = process.argv.slice(2);
if (cluster === 'mainnet-beta') verifyReleaseFiles();
const keypairPath = process.env.SOLANA_KEYPAIR || defaultSigner(cluster);
if (cluster === 'mainnet-beta' && keypairPath !== defaultSigner(cluster)) {
  throw new Error('Unexpected SOLANA_KEYPAIR override for mainnet.');
}
const secret = JSON.parse(fs.readFileSync(keypairPath, 'utf8'));
const authority = Keypair.fromSecretKey(Uint8Array.from(secret));

const settings = deploymentSettings({ cluster, treasuryAddress, programAddress, payer: authority.publicKey });
const { programId, treasury, configPda, programData, attestor, maxBudgetLamports } = settings;
const connection = operatorConnection(settings.rpcUrl, settings.cluster);
await checkNetwork(connection, settings);

const LEN_V1 = 84;
const existing = await connection.getAccountInfo(configPda);
if (existing) {
  const discriminator = createHash('sha256').update('account:PlatformConfig').digest().subarray(0, 8);
  const data = existing.data;
  if (!existing.owner.equals(programId) || ![LEN_V1, 124].includes(data.length) ||
      !data.subarray(0, 8).equals(discriminator) || !data.subarray(8, 40).equals(authority.publicKey.toBuffer()) ||
      !data.subarray(40, 72).equals(treasury.toBuffer())) {
    throw new Error('Existing PlatformConfig does not match the program, authority or treasury.');
  }
  if (data.length === 124 && (!data.subarray(84, 116).equals(attestor.toBuffer()) ||
      data.readBigUInt64LE(116) !== maxBudgetLamports)) {
    throw new Error('Existing attestor or budget cap differs. Review config before using update_platform.');
  }
}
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
