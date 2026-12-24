import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import {
  checkFunding, checkInitialDeployment, checkNetwork, checkRelease, defaultSigner, deploymentSettings, mainnetAddresses, parseCap,
} from '../scripts/deployment-settings.mjs';

// Public test values only. No wallet, network or build output is used.
const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const devnet = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const testnet = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
function address() {
  let key;
  do { key = PublicKey.unique(); } while (!PublicKey.isOnCurve(key.toBytes()));
  return key.toBase58();
}
const idl = { address: address() };
const payer = new PublicKey(address());
const treasuryAddress = address();
const attestor = address();
const args = { cluster: 'mainnet-beta', payer, treasuryAddress, programAddress: idl.address };
const pinned = { payer: payer.toBase58(), program: idl.address, treasury: treasuryAddress, attestor };
function settings(overrides = {}, env = {}) {
  return deploymentSettings({ ...args, ...overrides }, { ATTESTOR_PUBKEY: attestor, ...env }, idl, () => pinned);
}
function mockRpc(overrides = {}) {
  return {
    getGenesisHash: async () => mainnet,
    getAccountInfo: async () => ({ owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 500_000 }),
    getMinimumBalanceForRentExemption: async () => 300_000,
    getMultipleAccountsInfo: async () => [null, null, null],
    ...overrides,
  };
}

test('parses the per-job limit exactly and never rounds into unlimited', () => {
  assert.equal(parseCap(), 2_000_000_000n);
  assert.equal(parseCap('0.000000001'), 1n);
  assert.equal(parseCap('0'), 0n);
  assert.equal(parseCap('2.1'), 2_100_000_000n);
  assert.equal(parseCap('9007199.254740991'), BigInt(Number.MAX_SAFE_INTEGER));
  for (const value of ['', ' ', '-1', '1e-10', '0.0000000001', 'NaN', '9007199.254740992']) {
    assert.throws(() => parseCap(value), /MAX_BUDGET_SOL/);
  }
});

test('mainnet requires an explicit network and treasury with a matching program ID', () => {
  assert.throws(() => settings({ cluster: undefined }, { NEXT_PUBLIC_SOLANA_CLUSTER: 'mainnet-beta' }), /explicitly/);
  assert.throws(() => settings({ cluster: 'm' }), /Unsupported/);
  assert.throws(() => settings({ treasuryAddress: undefined }), /explicitly/);
  assert.throws(() => settings({}, { NEXT_PUBLIC_SOLANA_TREASURY: address() }), /treasury differs/);
  assert.throws(() => settings({ programAddress: address() }), /IDL/);
  assert.throws(() => settings({}, { NEXT_PUBLIC_SOLANA_PROGRAM_ID: address() }), /IDL/);
  assert.throws(() => settings({ treasuryAddress: settings().configPda.toBase58() }), /treasury/);
  assert.throws(() => settings({}, { SOLANA_RPC_URL: 'http://example.invalid' }), /HTTPS/);
});

test('mainnet uses its own wallet and pins every public role', () => {
  assert.notEqual(defaultSigner('devnet'), defaultSigner('mainnet-beta'));
  assert.equal(deploymentSettings(args, {}, idl, () => pinned).attestor.toBase58(), attestor);
  assert.throws(() => settings({ treasuryAddress: payer.toBase58() }), /separate/);
  for (const role of Object.keys(pinned)) {
    assert.throws(() => deploymentSettings(args, { ATTESTOR_PUBKEY: attestor }, idl,
      () => ({ ...pinned, [role]: address() })), /Mainnet addresses differ/);
  }
});

test('mainnet setup rejects readable key files and shared directories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-wallet-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const name of ['addresses.json', 'deployer-keypair.json', 'program-keypair.json']) {
    writeFileSync(join(dir, name), JSON.stringify(pinned), { mode: 0o600 });
  }
  assert.deepEqual(mainnetAddresses(dir), pinned);
  chmodSync(join(dir, 'deployer-keypair.json'), 0o644);
  assert.throws(() => mainnetAddresses(dir), /permissions/);
  chmodSync(dir, 0o755);
  assert.throws(() => mainnetAddresses(dir), /private directory/);
});

test('requires a separate attestor and rejects default, off-curve or role addresses', () => {
  const offCurve = PublicKey.findProgramAddressSync([Buffer.from('test')], payer)[0].toBase58();
  for (const key of ['', offCurve, idl.address, payer.toBase58(), treasuryAddress, PublicKey.default.toBase58()]) {
    assert.throws(() => settings({}, { ATTESTOR_PUBKEY: key }), /ATTESTOR_PUBKEY/);
  }
  assert.equal(settings().attestor.toBase58(), attestor);
});

test('verifies cluster identity even when the endpoint has been overridden', async () => {
  const url = 'https://example.invalid';
  for (const [cluster, hash] of [['devnet', devnet], ['testnet', testnet], ['localnet', 'local']]) {
    const values = settings({ cluster, treasuryAddress: undefined }, cluster === 'localnet' ? {} : { NEXT_PUBLIC_SOLANA_RPC_URL: url });
    assert.ok(values.treasury.equals(payer));
    assert.equal(values.rpcUrl, cluster === 'localnet' ? 'http://127.0.0.1:8899' : url);
    await checkNetwork(mockRpc({ getGenesisHash: async () => hash }), values);
    await assert.rejects(checkNetwork(mockRpc(), values), /genesis/);
  }
  assert.throws(() => settings({ cluster: 'localnet' }, { SOLANA_RPC_URL: url }), /loopback/);
  await assert.rejects(checkNetwork(mockRpc({ getGenesisHash: async () => devnet }), settings()), /genesis/);
});

test('permits first deployment only, with a funded mainnet fee wallet', async () => {
  await checkInitialDeployment(mockRpc(), settings());
  for (const account of [null, { owner: payer }, { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 1 }]) {
    const rpc = mockRpc({ getAccountInfo: async () => account });
    await assert.rejects(checkInitialDeployment(rpc, settings()), /funded/);
  }
  for (const i of [0, 1, 2]) {
    const accounts = [null, null, null];
    accounts[i] = {};
    const rpc = mockRpc({ getMultipleAccountsInfo: async () => accounts });
    await assert.rejects(checkInitialDeployment(rpc, settings()), /already exists/);
  }
});

const image = Buffer.from('fixture');
const interfaceBytes = Buffer.from(JSON.stringify(idl));
const digest = value => createHash('sha256').update(value).digest('hex');
const release = { program: idl.address, bytes: image.length, sha256: digest(image), idlSha256: digest(interfaceBytes) };

test('mainnet first install rejects changes to the reviewed per-job cap', () => {
  for (const MAX_BUDGET_SOL of ['0', '1', '2.000000001']) {
    assert.throws(() => settings({}, { MAX_BUDGET_SOL }), /reviewed mainnet cap/);
  }
  assert.equal(settings({}, { MAX_BUDGET_SOL: '2.0' }).maxBudgetLamports, 2_000_000_000n);
  assert.equal(settings({ cluster: 'devnet' }, { MAX_BUDGET_SOL: '0' }).maxBudgetLamports, 0n);
});

test('requires the exact reviewed program, image and IDL', () => {
  checkRelease(image, interfaceBytes, release);
  assert.throws(() => checkRelease(Buffer.from('Fixture'), interfaceBytes, release), /reviewed/);
  assert.throws(() => checkRelease(image, Buffer.from('{}'), release), /reviewed/);
  assert.throws(() => checkRelease(image, interfaceBytes, { ...release, program: address() }), /reviewed/);
  assert.throws(() => checkRelease(image, interfaceBytes, { ...release, bytes: 0 }), /reviewed/);
});

test('requires the quoted starting balance for this build', () => {
  const quote = { ...release, payer: payer.toBase58(), lamports: { estimatedStartingBalance: 100, payerBalance: 100 } };
  checkFunding(quote, settings(), release);
  assert.throws(() => checkFunding({ ...quote, payer: address() }, settings(), release), /balance/);
  for (const change of [{ program: address() }, { bytes: 99 }, { sha256: undefined }, { sha256: digest('other') }]) {
    assert.throws(() => checkFunding({ ...quote, ...change }, settings(), release), /reviewed/);
  }
  for (const payerBalance of [undefined, NaN, 0, 99]) {
    const lamports = { ...quote.lamports, payerBalance };
    assert.throws(() => checkFunding({ ...quote, lamports }, settings(), release), /balance/);
  }
});
