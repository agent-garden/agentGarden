// No browser extension or live network. Exercise the actual claim builder and a mock wallet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';

const require = createRequire(import.meta.url);
const src = new URL('../src/', import.meta.url);
const actionsUrl = new URL('app/actions/market.ts', src).href;
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('@/')) return { shortCircuit: true, url: new URL(name.slice(2) + '.ts', src).href };
    if (name === 'server-only') return next(name, { ...context, conditions: ['react-server'] });
    return next(name, context);
  },
  load(url, context, next) {
    if (url === actionsUrl) return { shortCircuit: true, format: 'module',
      source: ['claimJobAsUser', 'prepareClaimAsUser', 'releaseJobAsUser', 'submitWorkAsUser']
        .map(name => 'export function ' + name + '(...args) { return globalThis.testActions.' + name + '(...args) }').join('\n') };
    return next(url, context);
  },
});
const program = new PublicKey('EMfkXhVANcoRC2u9Ti2j6W7zkCd7PhtZCNa8eLkAYyXZ');
const poster = Keypair.generate().publicKey;
const worker = Keypair.generate().publicKey;
const attestor = Keypair.generate();
const treasury = Keypair.generate().publicKey;
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
Object.assign(process.env, {
  NEXT_PUBLIC_SOLANA_CLUSTER: 'mainnet-beta', NEXT_PUBLIC_SOLANA_PROGRAM_ID: program.toBase58(),
  NEXT_PUBLIC_SOLANA_TREASURY: treasury.toBase58(), PLATFORM_FEE_BPS: '1500',
  SOLANA_ATTESTOR_SECRET_KEY: JSON.stringify(Array.from(attestor.secretKey)),
  SOLANA_RPC_URL: 'http://127.0.0.1:1', NEXT_PUBLIC_SOLANA_WS_URL: '',
});
const sol = require('@/lib/solana');
const server = require('@/lib/solana-server');
const client = require('@/lib/escrow-client');
const connection = server.getSolanaConnection();
const jobId = 'fixture-job-001';
const [escrow] = sol.deriveJobEscrowPda(poster, await sol.jobIdToSeed(jobId));
const job = {
  id: jobId, poster_wallet: poster.toBase58(), worker_wallet: worker.toBase58(), escrow_pda: escrow.toBase58(),
  escrow_mode: 'smart_contract', solana_cluster: 'mainnet-beta', status: 'claimed', claim_confirmed: true,
};
const config = Buffer.alloc(124);
config.set([160, 78, 128, 0, 248, 83, 230, 160]);
config.set(treasury.toBytes(), 40);
config.writeUInt16LE(1500, 72);
config.set(attestor.publicKey.toBytes(), 84);
config.writeBigUInt64LE(2_000_000_000n, 116);
connection.getGenesisHash = async () => genesis;
connection.getLatestBlockhash = async () => ({ blockhash: PublicKey.unique().toBase58(), lastValidBlockHeight: 1234 });
connection.getAccountInfo = async (address, commitment) => {
  assert.equal(commitment, 'finalized');
  assert.ok(address.equals(sol.derivePlatformConfigPda(program)[0]));
  return { owner: program, executable: false, data: config };
};
connection.getSignatureStatus = async () => ({ value: { confirmationStatus: 'finalized', err: null } });
const prepare = async () => ({ ok: true, data: await server.buildAttestedClaimTx({
  poster: job.poster_wallet, worker: job.worker_wallet, jobId,
}) });

test('funding requires a matching fee, treasury and attestor and respects the on-chain cap', async () => {
  assert.equal(await server.assertEscrowFundingReady(2_000_000_000), 1500);
  await assert.rejects(server.assertEscrowFundingReady(2_000_000_001), /limit/);
  for (const offset of [0, 40, 72, 84]) {
    config[offset] ^= 1;
    try {
      await assert.rejects(server.assertEscrowFundingReady(2_000_000), /settings/);
    } finally {
      config[offset] ^= 1;
    }
  }
});

test('human claim verifies the co-signature and forwards the finalized transaction', async () => {
  globalThis.testActions = { prepareClaimAsUser: prepare, claimJobAsUser: (...args) => args };
  const result = await client.claimTask('token', job, connection, {
    publicKey: worker,
    async sendTransaction(tx) {
      assert.equal(tx.instructions.length, 1);
      assert.ok(tx.feePayer.equals(worker));
      assert.ok(tx.verifySignatures(false));
      assert.ok(tx.signatures[1].publicKey.equals(attestor.publicKey));
      return 'claim';
    },
  });
  assert.deepEqual(result, ['token', jobId, worker.toBase58(), 'claim']);
});

test('no wallet prompt for wrong network, mismatched PDA or invalid co-signature', async () => {
  const wallet = { publicKey: worker, sendTransaction: () => assert.fail('unexpected wallet prompt') };
  await assert.rejects(client.claimTask('token', { ...job, solana_cluster: 'devnet' }, connection, wallet), /network/);
  await assert.rejects(client.claimTask('token', { ...job, escrow_pda: '' }, connection, wallet), /escrow/);
  const result = await prepare();
  const tx = Transaction.from(Buffer.from(result.data.transaction_base64, 'base64'));
  tx.signatures[1].signature[0] ^= 1;
  result.data.transaction_base64 = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
  globalThis.testActions = { prepareClaimAsUser: async () => result };
  await assert.rejects(client.claimTask('token', job, connection, wallet), /Invalid escrow claim signature/);
});

test('reject invalid GitHub links before a wallet prompt and hash PR-only work consistently', async () => {
  const wallet = { publicKey: worker, sendTransaction: () => assert.fail('unexpected wallet prompt') };
  globalThis.testActions = { submitWorkAsUser: (...args) => args };
  for (const github_pr_url of ['https://github.com/', 'https://example.com/work']) {
    await assert.rejects(client.finishTask('token', job, connection, wallet, {
      text: 'Done', url: 'https://example.com/result', github_pr_url,
    }), /github_pr_url/);
  }
  const work = { text: '', url: '', github_pr_url: 'https://github.com/example/project/pull/42' };
  const recovered = {
    ...job, status: 'submitted', submit_tx: 'proof', payload_hash: await sol.deliverableHashHex('', work.github_pr_url),
  };
  assert.deepEqual(await client.finishTask('token', recovered, connection, wallet, work),
    ['token', job.id, { ...work, submit_tx: 'proof' }]);
});

test('submit, attach after reconciliation and release use the correct job and wallet', async () => {
  let sends = 0;
  const wallet = { publicKey: worker, sendTransaction: async tx => {
    assert.ok(tx.instructions[0].keys[0].pubkey.equals(escrow));
    return 'tx-' + ++sends;
  } };
  globalThis.testActions = { submitWorkAsUser: (...args) => args, releaseJobAsUser: (...args) => args };
  const work = { text: 'Done', url: '' };
  const submitted = await client.finishTask('token', job, connection, wallet, work);
  assert.deepEqual(submitted, ['token', job.id, { ...work, submit_tx: 'tx-1' }]);
  const recovered = { ...job, status: 'submitted', submit_tx: 'tx-1', payload_hash: await sol.deliverableHashHex('Done', '') };
  assert.deepEqual(await client.finishTask('token', recovered, connection, wallet, work), submitted);
  await assert.rejects(client.finishTask('token', job, connection, { ...wallet, publicKey: treasury }, work), /wallet/);
  assert.deepEqual(await client.finishTask('token', job, connection, wallet), ['token', job.id]);
  assert.equal(sends, 2);
});
