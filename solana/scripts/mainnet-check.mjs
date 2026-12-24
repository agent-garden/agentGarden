#!/usr/bin/env node
// Read-only initial deployment estimate. No signers, key files, simulations or sends.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { operatorConnection } from './operator-rpc.mjs';

const read = file => readFileSync(new URL('../target/' + file, import.meta.url));
const args = process.argv.slice(2);
assert(!args.length || (args.length === 2 && args[0] === '--payer'), 'Usage: mainnet-check.mjs [--payer PUBLIC_ADDRESS]');
const payer = args.length ? new PublicKey(args[1]) : null;
const binary = read('deploy/agent_garden_escrow.so');
const idl = JSON.parse(read('idl/agent_garden_escrow.json'));
assert.equal(binary.subarray(0, 7).toString('hex'), '7f454c46020101', 'Expected a little-endian ELF64 image');
assert.equal(binary.readUInt16LE(18), 247, 'Expected EM_BPF');
assert.equal(binary.readUInt32LE(48), 3, 'Requires sBPFv3');
assert(idl.instructions.find(ix => ix.name === 'initialize_platform')?.accounts.some(account => account.name === 'program_data'),
  'Stale escrow IDL, rebuild before checking mainnet');
assert(idl.instructions.find(ix => ix.name === 'dispute_job')?.accounts[2]?.name === 'config' &&
  idl.instructions.some(ix => ix.name === 'expire_dispute'), 'Rebuild the escrow with v2 deadlines first');

const program = new PublicKey(idl.address);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const [config] = PublicKey.findProgramAddressSync([Buffer.from('config')], program);
if (payer) {
  assert(PublicKey.isOnCurve(payer.toBytes()) && !payer.equals(SystemProgram.programId) && !payer.equals(program),
    'Expected the deployment wallet public address');
}
const enableV3 = new PublicKey('5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC');
const disableLegacy = new PublicKey('B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g');
const rpc = operatorConnection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  'mainnet-beta', { commitment: 'finalized' });
assert.equal(await rpc.getGenesisHash(), '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
const { context, value } = await rpc.getMultipleAccountsInfoAndContext(
  [program, programData, config, enableV3, disableLegacy, ...(payer ? [payer] : [])]);
assert(value.slice(0, 3).every(account => account === null), 'Initial deployment assumptions no longer hold');
const payerInfo = value[5];
assert(!payerInfo || (payerInfo.owner.equals(SystemProgram.programId) && !payerInfo.executable && payerInfo.data.length === 0),
  'Expected a plain System Program wallet for deployment');
const payerBalance = payerInfo?.lamports ?? 0;
assert(Number.isSafeInteger(payerBalance) && payerBalance >= 0, 'Invalid wallet balance');
const slots = value.slice(3, 5).map(account => {
  assert(account && account.owner.toBase58() === 'Feature111111111111111111111111111111111111');
  assert.equal(account.data[0], 1, 'Feature pending. Review mainnet settings.');
  const slot = Number(account.data.readBigUInt64LE(1));
  assert(slot <= context.slot);
  return slot;
});

// Loader v3 metadata is 45 bytes for ProgramData and 37 for Buffer. The CLI
// funds the buffer at the ProgramData rent amount, reused by the loader.
// PlatformConfig::LEN is 124. Default CLI capacity equals the binary length.
const rent = {};
for (const [name, size] of Object.entries({ programData: binary.length + 45, program: 36, config: 124, payer: 0 })) {
  rent[name] = await rpc.getMinimumBalanceForRentExemption(size);
  assert(Number.isSafeInteger(rent[name]) && rent[name] > 0, 'Rent quote unavailable');
}

// Match Agave 4.4.2 with one fee payer / buffer authority / upgrade authority.
// Measure the serialized header of a write with the two compute budget settings.
const payerKey = PublicKey.unique();
const bufferKey = PublicKey.unique();
const { blockhash } = await rpc.getLatestBlockhash();
const message = instructions => new TransactionMessage({
  payerKey, recentBlockhash: blockhash, instructions,
}).compileToLegacyMessage();
const budget = units => [
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
  ComputeBudgetProgram.setComputeUnitLimit({ units }),
];
const write = new TransactionInstruction({
  programId: loader,
  keys: [{ pubkey: bufferKey, isSigner: false, isWritable: true }, { pubkey: payerKey, isSigner: true, isWritable: false }],
  data: Buffer.alloc(16), // discriminator, byte offset, empty Vec<u8> length
});
const chunkSize = 1232 - 1 - new VersionedTransaction(message([write, ...budget(1_400_000)])).serialize().length;
assert.equal(chunkSize, 960, 'Recheck the CLI transaction layout');
let writes = 0;
for (let offset = 0; offset < binary.length; offset += chunkSize) {
  if (binary.subarray(offset, offset + chunkSize).some(byte => byte !== 0)) writes++;
}

// Only quote harmless unsigned memo messages. The CU counts come from local
// loader simulations and may vary. The CLI checks the maximum before simulation.
async function fee(units, twoSigners = false) {
  const memo = new TransactionInstruction({
    programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
    keys: twoSigners ? [{ pubkey: bufferKey, isSigner: true, isWritable: false }] : [],
    data: Buffer.from('fee quote'),
  });
  const { value } = await rpc.getFeeForMessage(message([memo, ...(units ? budget(units) : [])]));
  assert(Number.isSafeInteger(value) && value > 0, 'Missing fee quote, retry with a fresh blockhash');
  return value;
}
const setupFee = await fee(0);
const deployFees = await fee(2820, true) + writes * await fee(2670) + await fee(2970, true);
const preflightFees = 2 * await fee(1_400_000, true) + writes * await fee(1_400_000);
const locked = rent.programData + rent.program + rent.config;
const total = locked + deployFees + setupFee;
const cliCheck = rent.programData + preflightFees;
const estimatedStartingBalance = Math.max(cliCheck, total + rent.payer);
console.log(JSON.stringify({
  checkedAt: new Date().toISOString(),
  ...(payer && { payer: payer.toBase58() }),
  mainnetSlot: context.slot, v3Activation: slots[0], legacyBlocked: slots[1],
  program: program.toBase58(), initialDeployment: true, format: 'sBPFv3', bytes: binary.length,
  sha256: createHash('sha256').update(binary).digest('hex'), chunkSize, writes,
  lamports: { rent, locked, deployFees, setupFee, total, cliCheck, estimatedStartingBalance,
    ...(payer && { payerBalance, shortfall: Math.max(0, estimatedStartingBalance - payerBalance) }) },
}, null, 2));
