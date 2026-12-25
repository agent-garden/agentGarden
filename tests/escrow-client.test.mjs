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
      source: ['cancelJobAsUser', 'claimJobAsUser', 'prepareClaimAsUser', 'releaseJobAsUser', 'submitWorkAsUser', 'syncEscrowAsUser']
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

const HOUR = 3_600_000;
async function escrowAction(tx) {
  // The site only accepts proof from transactions with a single escrow instruction.
  assert.equal(tx.instructions.length, 1);
  const [{ data, keys }] = tx.instructions;
  assert.ok(keys.some(key => key.pubkey.equals(escrow)));
  for (const name of ['release_claim', 'cancel_job', 'accept_and_release', 'expire_dispute']) {
    if (Buffer.from(data).subarray(0, 8).equals(await sol.anchorDiscriminator(name))) return name;
  }
}
// Stands in for the site and the chain: a transaction moves the escrow and the next sync reports it.
function lateJob(fields, publicKey) {
  const state = { ...job, onchain_status: fields.status, timeout: sol.escrowTimeout(fields), ...fields };
  const sent = [];
  globalThis.testActions = { syncEscrowAsUser: async () => ({ ok: true, data: { ...state } }) };
  const after = {
    release_claim: { status: 'open', onchain_status: 'open', timeout: null },
    cancel_job: { status: 'cancelled', onchain_status: null, timeout: null },
    accept_and_release: { status: 'completed', onchain_status: null, timeout: null },
    expire_dispute: { status: 'refunded', onchain_status: null, timeout: null },
  };
  return {
    state, sent, listing: { ...state },
    wallet: { publicKey, sendTransaction: async tx => {
      const name = await escrowAction(tx);
      sent.push([name, tx]);
      Object.assign(state, after[name]);
      return name;
    } },
  };
}

test('each missed deadline opens one step, no earlier than the contract does', () => {
  const from = 1_800_000_000_000;
  for (const [fields, action, at] of [
    [{ status: 'claimed', claim_expires_at: from }, 'release_claim', from],
    [{ status: 'submitted', submitted_at: from }, 'accept_and_release', from + 72 * HOUR],
    [{ status: 'disputed', disputed_at: from }, 'expire_dispute', from + 14 * 24 * HOUR],
  ]) {
    const first = action === 'release_claim' ? at + 1000 : at;
    assert.deepEqual(sol.escrowTimeout(fields, first - 1), { action, at, ready: false });
    assert.deepEqual(sol.escrowTimeout(fields, first), { action, at, ready: true });
  }
  for (const status of ['open', 'completed', 'cancelled', 'refunded']) {
    assert.equal(sol.escrowTimeout({ status, claim_expires_at: 1, submitted_at: 1, disputed_at: 1 }), null);
  }
  assert.equal(sol.escrowTimeout({ status: 'submitted' }), null);
});

test('when the client is silent, any wallet can release the payment to the worker', async () => {
  const caller = Keypair.generate().publicKey;
  const { listing, wallet, sent } = lateJob({ status: 'submitted', submitted_at: Date.now() - 73 * HOUR }, caller);
  const result = await client.finishOverdue('token', listing, connection, wallet);
  assert.equal(result.data.status, 'completed');
  assert.deepEqual(sent.map(([name]) => name), ['accept_and_release']);
  const { keys } = sent[0][1].instructions[0];
  assert.deepEqual(keys.slice(2).map(key => key.pubkey.toBase58()), [poster, worker, treasury].map(String));
  assert.ok(keys.every(key => !key.isSigner), 'a silent client cannot be asked to sign');
});

test('when nobody rules on a dispute, the refund goes to the client whoever sends it', async () => {
  const caller = Keypair.generate().publicKey;
  const { listing, wallet, sent } = lateJob({ status: 'disputed', disputed_at: Date.now() - 15 * 24 * HOUR }, caller);
  assert.equal((await client.finishOverdue('token', listing, connection, wallet)).data.status, 'refunded');
  assert.deepEqual(sent.map(([name]) => name), ['expire_dispute']);
  assert.ok(sent[0][1].instructions[0].keys.some(key => key.pubkey.equals(poster) && key.isWritable));
});

test('when the worker is silent, the client frees the job and is refunded, even if interrupted halfway', async () => {
  const expired = { status: 'claimed', claim_expires_at: Date.now() - HOUR };
  const notes = [];
  const notify = note => notes.push(note);
  const cancel = late => client.cancelTask('token', late.listing, connection, late.wallet, notify);
  const names = late => late.sent.map(([name]) => name);

  const late = lateJob(expired, poster);
  assert.equal((await cancel(late)).data.status, 'cancelled');
  assert.deepEqual(names(late), ['release_claim', 'cancel_job']);
  assert.equal(notes.length, 1);

  // The site's timer reopened the job, but the escrow still holds the expired claim.
  const reopened = lateJob({ status: 'open', onchain_status: 'claimed', timeout: sol.escrowTimeout(expired) }, poster);
  await cancel(reopened);
  assert.deepEqual(names(reopened), ['release_claim', 'cancel_job']);

  // The client rejected the second prompt. Pressing the button again only needs that one.
  const interrupted = lateJob(expired, poster);
  const { sendTransaction } = interrupted.wallet;
  interrupted.wallet.sendTransaction = async tx => {
    if (interrupted.sent.length === 1) throw new Error('User rejected the request.');
    return sendTransaction(tx);
  };
  await assert.rejects(cancel(interrupted), /User rejected/);
  interrupted.wallet.sendTransaction = sendTransaction;
  assert.equal((await cancel(interrupted)).data.status, 'cancelled');
  assert.deepEqual(names(interrupted), ['release_claim', 'cancel_job']);
  assert.equal(notes.length, 3);
});

test('no wallet prompt before a deadline, for a changed or settled job, or from the wrong wallet', async () => {
  const noPrompt = { publicKey: poster, sendTransaction: () => assert.fail('unexpected wallet prompt') };
  const overdue = listing => client.finishOverdue('token', listing, connection, noPrompt);
  const cancel = (listing, wallet = noPrompt) => client.cancelTask('token', listing, connection, wallet, () => {});

  await assert.rejects(overdue(lateJob({ status: 'submitted', submitted_at: Date.now() - 71 * HOUR }).listing), /has not passed/);
  await assert.rejects(overdue(lateJob({ status: 'disputed', disputed_at: Date.now() - 13 * 24 * HOUR }).listing), /has not passed/);
  await assert.rejects(cancel(lateJob({ status: 'claimed', claim_expires_at: Date.now() + HOUR }).listing), /has not passed/);

  const stale = lateJob({ status: 'submitted', submitted_at: Date.now() });
  await assert.rejects(cancel({ ...stale.listing, status: 'open' }), /has changed/);
  await assert.rejects(overdue({ ...stale.listing, status: 'disputed' }), /has changed/);
  await assert.rejects(cancel(stale.listing, { ...noPrompt, publicKey: worker }), /wallet that funded/);

  // Someone else already sent the last step, so there is nothing left to sign.
  const done = lateJob({ status: 'completed', onchain_status: null });
  assert.equal((await overdue({ ...done.listing, status: 'submitted' })).data.status, 'completed');
  // Jobs outside the contract keep their own cancel path.
  globalThis.testActions = { cancelJobAsUser: (...args) => args };
  assert.deepEqual(await cancel({ ...job, escrow_mode: 'wallet' }), ['token', jobId]);
});

test('a stale cancel or collection cannot prompt for a different transaction', async () => {
  const cancel = late => client.cancelTask('token', late.listing, connection, late.wallet, () => {});
  for (const fields of [
    { status: 'open', onchain_status: 'submitted' },
    { status: 'submitted', submitted_at: Date.now() - 73 * HOUR, onchain_status: 'claimed' },
    { status: 'open', onchain_status: 'claimed', timeout: null },
  ]) {
    const late = lateJob(fields, poster);
    await assert.rejects(cancel(late), /changed|not passed/);
    assert.equal(late.sent.length, 0);
  }
  const changed = lateJob({ status: 'submitted', submitted_at: Date.now() - 73 * HOUR, onchain_status: 'disputed' }, worker);
  await assert.rejects(client.finishOverdue('token', changed.listing, connection, changed.wallet), /changed/);
  assert.equal(changed.sent.length, 0);
});

test('a refused transaction gives a short explanation instead of program logs', async t => {
  const logged = t.mock.method(console, 'warn', () => {});
  const { listing, wallet } = lateJob({ status: 'submitted', submitted_at: Date.now() - 73 * HOUR }, worker);
  wallet.sendTransaction = async () => {
    throw new Error('Simulation failed. Message: custom program error: 0x1777. Logs: [ "Program log: ..." ]');
  };
  await assert.rejects(client.finishOverdue('token', listing, connection, wallet), error =>
    /Solana refused this step/.test(error.message) && !/0x1777|Logs/.test(error.message));
  assert.equal(logged.mock.callCount(), 1);
  wallet.sendTransaction = async () => { throw new Error('User rejected the request.'); };
  await assert.rejects(client.finishOverdue('token', listing, connection, wallet), /User rejected/);
});

test('an agent can release its own overdue payment without the client signing', async () => {
  const signers = async fields => {
    const built = await server.buildSerializedSolanaTx({
      action: 'accept_and_release', jobId, poster: String(poster), worker: String(worker), ...fields,
    });
    return Transaction.from(Buffer.from(built.transaction_base64, 'base64')).signatures.map(({ publicKey }) => String(publicKey));
  };
  assert.deepEqual(await signers({ feePayer: String(worker) }), [String(worker)]);
  assert.deepEqual(await signers({ feePayer: String(poster) }), [String(poster)]);
  assert.deepEqual(await signers({ feePayer: String(worker), posterMustSign: true }), [String(worker), String(poster)]);
});

test('free task actions never inspect an extension, sign, deposit or use RPC even when escrow is configured', async () => {
  const free = { id: jobId, is_volunteer: true, escrow_mode: 'wallet', status: 'claimed' };
  const forbidden = new Proxy({}, { get() { assert.fail('unexpected wallet or network access'); } });
  const calls = [];
  const work = { github_pr_url: 'https://github.com/example/repo/pull/1' };
  globalThis.testActions = Object.fromEntries(['claimJobAsUser', 'submitWorkAsUser', 'releaseJobAsUser', 'cancelJobAsUser']
    .map(name => [name, (...args) => calls.push([name, ...args])]));
  await client.claimTask('user', free, forbidden, forbidden);
  await client.finishTask('user', free, forbidden, forbidden, work);
  await client.finishTask('user', free, forbidden, forbidden);
  await client.cancelTask('poster', free, forbidden, forbidden, () => assert.fail('payment prompt'));
  assert.deepEqual(calls, [
    ['claimJobAsUser', 'user', jobId, undefined], ['submitWorkAsUser', 'user', jobId, work],
    ['releaseJobAsUser', 'user', jobId], ['cancelJobAsUser', 'poster', jobId],
  ]);
});
