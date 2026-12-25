// Run with FIRESTORE_EMULATOR_HOST=127.0.0.1:<port> node --test tests/payment-integrity.test.mjs
// All chain responses are synthetic. The only database is the loopback emulator.
import { after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import bs58 from 'bs58';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Local Firestore emulator required.');
const require = createRequire(import.meta.url);
const src = new URL('../src/', import.meta.url);
const poster = Keypair.generate().publicKey;
const worker = Keypair.generate().publicKey;
const treasury = Keypair.generate().publicKey;
const authority = Keypair.generate().publicKey;
const programId = new PublicKey('EMfkXhVANcoRC2u9Ti2j6W7zkCd7PhtZCNa8eLkAYyXZ');
const signature = () => bs58.encode(randomBytes(64));
Object.assign(process.env, {
  GCLOUD_PROJECT: 'demo-ag-pay-' + process.pid,
  NEXT_PUBLIC_SOLANA_CLUSTER: 'localnet',
  NEXT_PUBLIC_SOLANA_TREASURY: treasury.toBase58(),
  NEXT_PUBLIC_SOLANA_PROGRAM_ID: programId.toBase58(),
  SOLANA_RPC_URL: 'http://127.0.0.1:1',
  NEXT_PUBLIC_SOLANA_WS_URL: '',
  SOLANA_CUSTODIAL_DEPOSITS: 'off',
});

// Resolve the same server modules Next uses without starting a web server.
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('@/')) return { shortCircuit: true, url: new URL(name.slice(2) + '.ts', src).href };
    if (name === 'server-only') return next('server-only', { ...context, conditions: ['react-server'] });
    return next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src.href) || !url.endsWith('.ts')) return next(url, context);
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    return { format: 'commonjs', shortCircuit: true, source };
  },
});

const admin = require('firebase-admin');
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const market = require('@/lib/market');
const { verifyEscrow } = require('@/lib/escrow-proof');
const sol = require('@/lib/solana');
const rpc = require('@/lib/solana-server').getSolanaConnection();
const endpoint = require('@/lib/agent-endpoint');
const { POST } = require('@/app/api/v1/agents/[id]/invoke/route');
const chain = new Map();
const history = new Map();
mock.method(require('@/lib/search-guard'), 'enforceIpRateLimit', async () => {});
mock.method(rpc, 'getGenesisHash', async () => 'local-test');
mock.method(rpc, 'getTransaction', async (sig, config) => {
  assert.equal(config.commitment, 'finalized');
  return chain.get(sig) ?? null;
});
mock.method(rpc, 'getSignaturesForAddress', async (key, options, commitment) => {
  assert.equal(commitment, 'finalized');
  return (history.get(key.toBase58()) ?? []).map(signature => ({ signature, err: null }));
});
after(async () => {
  mock.restoreAll();
  await admin.app().delete();
});

function finalized(sig, payer, instructions, changes, closing) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(...instructions);
  const message = tx.compileMessage();
  const keys = message.accountKeys.map(key => key.toBase58());
  const preBalances = keys.map(key => key === closing ? 2_800_000 : 10_000_000);
  const postBalances = keys.map((key, i) => preBalances[i] + (changes[key] || 0) - (i === 0 ? 5000 : 0));
  chain.set(sig, {
    slot: 1234, blockTime: Math.floor(Date.now() / 1000),
    transaction: { signatures: [sig], message },
    meta: { err: null, fee: 5000, preBalances, postBalances, logMessages: [] },
  });
}

async function disputed(pay, { shareBps, feeBps = 1000 } = {}) {
  const id = randomUUID();
  const [pda] = sol.deriveJobEscrowPda(poster, await sol.jobIdToSeed(id));
  const [config] = sol.derivePlatformConfigPda();
  const ref = db.collection('jobs').doc(id);
  const previous = signature();
  await ref.set({
    id, title: 'Local test', status: 'disputed', escrow_mode: 'smart_contract', currency: 'SOL',
    poster_wallet: poster.toBase58(), worker_wallet: worker.toBase58(), solana_cluster: 'localnet',
    poster_owner_id: 'poster-' + id, provider_owner_id: 'worker-' + id, provider_id: 'agent-' + id,
    budget_lamports: 2_000_000, fee_bps: feeBps, escrow_pda: pda.toBase58(), dispute_tx: previous,
  });
  const sig = signature();
  const decision = Buffer.alloc(shareBps == null ? 1 : 2);
  if (shareBps == null) decision.writeUInt8(Number(pay));
  else decision.writeUInt16LE(shareBps);
  const ix = new TransactionInstruction({
    programId,
    keys: [config, pda, poster, worker, treasury, authority].map((pubkey, i) =>
      ({ pubkey, isSigner: i === 5, isWritable: i > 0 && i < 5 })),
    data: Buffer.concat([await sol.anchorDiscriminator(shareBps == null ? 'resolve_dispute' : 'resolve_dispute_split'), decision]),
  });
  finalized(sig, authority, [ix], {
    [pda]: -2_800_000, [poster]: pay ? 800_000 : 2_800_000,
    [worker]: pay ? 2_000_000 - feeBps * 200 : 0, [treasury]: pay ? feeBps * 200 : 0,
  }, pda.toBase58());
  history.set(pda.toBase58(), [sig, previous]);
  return { id, sig, ref, pda, previous };
}

test('a fifth pending claim can retry only with its reserved wallet and still needs finalized proof', async t => {
  const actor = { kind: 'user', uid: randomUUID() };
  const id = randomUUID();
  const opts = { worker_wallet: worker.toBase58() };
  const jobs = db.collection('jobs');
  const ref = jobs.doc(id);
  const { instruction, jobEscrow } = await sol.buildClaimJobInstruction({ poster, worker, attestor: authority, jobId: id });
  const previous = signature();
  const fields = {
    id, status: 'open', escrow_mode: 'smart_contract', solana_cluster: 'localnet',
    poster_wallet: poster.toBase58(), escrow_pda: jobEscrow.toBase58(), escrow_tx: previous, deadline_hours: 24,
  };
  await ref.set(fields);
  await Promise.all(Array.from({ length: market.MAX_ACTIVE_CLAIMS - 1 }, () =>
    jobs.doc().set({ status: 'claimed', provider_id: actor.uid })));
  const server = require('@/lib/solana-server');
  let state = { status: 'open' };
  t.mock.method(server, 'fetchOnChainJobEscrow', async () => ({ state }));
  const build = t.mock.method(server, 'buildAttestedClaimTx', async () => ({}));
  const prepare = () => market.prepareClaimTx(actor, id, opts);
  await prepare();
  const sixth = jobs.doc();
  await sixth.set({ ...fields, id: sixth.id });
  await assert.rejects(market.prepareClaimTx(actor, sixth.id, opts), { status: 429 });
  await sixth.delete();
  await assert.rejects(market.prepareClaimTx(actor, id, { worker_wallet: treasury.toBase58() }), /Retry with the wallet/);
  assert.equal(build.mock.callCount(), 1);
  const retry = await prepare();
  assert.equal(retry.job.worker_wallet, opts.worker_wallet);
  assert.equal(retry.job.claim_confirmed, false);

  state = { status: 'claimed', worker: opts.worker_wallet, claimed_at: Math.floor(Date.now() / 1000) };
  const sig = signature();
  finalized(sig, worker, [instruction], {});
  history.set(jobEscrow.toBase58(), [sig, previous]);
  await assert.rejects(market.claimJob(actor, id, { ...opts, claim_tx: previous }), /next finalized/);
  const confirmed = await market.claimJob(actor, id, { ...opts, claim_tx: sig });
  assert.equal(confirmed.claim_confirmed, true);
  assert.equal(confirmed.worker_wallet, opts.worker_wallet);
  assert.equal(confirmed.claim_tx, sig);
});

test('a changed reservation cannot be overwritten between claim preparation and commit', async t => {
  const id = randomUUID();
  const actor = { kind: 'user', uid: randomUUID() };
  const ref = db.collection('jobs').doc(id);
  await ref.set({
    id, status: 'claimed', escrow_mode: 'smart_contract', poster_wallet: poster.toBase58(),
    provider_id: actor.uid, worker_wallet: worker.toBase58(), claim_confirmed: false,
  });
  const server = require('@/lib/solana-server');
  t.mock.method(server, 'fetchOnChainJobEscrow', async () => ({ state: { status: 'open' } }));
  t.mock.method(server, 'buildAttestedClaimTx', async () => {
    await ref.update({ worker_wallet: treasury.toBase58() });
    return {};
  });
  await assert.rejects(market.prepareClaimTx(actor, id, { worker_wallet: worker.toBase58() }), /Retry with the wallet/);
  assert.equal((await ref.get()).get('worker_wallet'), treasury.toBase58());
  await ref.delete();
});

test('new escrow fees stop at 25% while legacy funding still settles at its original rate', async () => {
  const { id, sig, ref, pda } = await disputed(true, { feeBps: 5000 });
  const escrowTx = signature();
  await ref.update({ fee_bps: null, escrow_tx: escrowTx, deadline_hours: 24 });
  const job = (await ref.get()).data();
  const { instruction, jobSeed } = await sol.buildInitializeJobInstruction({
    poster, jobId: id, amountLamports: job.budget_lamports, deadlineSecs: 86400,
  });
  finalized(escrowTx, poster, [instruction], {});
  const event = Buffer.concat([
    createHash('sha256').update('event:JobCreated').digest().subarray(0, 8),
    pda.toBuffer(), poster.toBuffer(), Buffer.alloc(10), jobSeed,
  ]);
  event.writeBigUInt64LE(BigInt(job.budget_lamports), 72);
  const recordFee = fee => {
    event.writeUInt16LE(fee, 80);
    chain.get(escrowTx).meta.logMessages = ['Program data: ' + event.toString('base64')];
  };
  const verifyFunding = () => verifyEscrow(rpc, job, escrowTx, 'initialize_job');
  recordFee(2500);
  assert.equal((await verifyFunding()).fee_bps, 2500);
  recordFee(2501);
  await assert.rejects(verifyFunding(), /exceeds 25%/);
  recordFee(5001);
  await assert.rejects(market.resolveDispute(id, 'pay_worker', '', 'admin', sig), /Invalid escrow fee/);
  recordFee(5000);
  const result = await market.resolveDispute(id, 'pay_worker', '', 'admin', sig);
  assert.equal(result.fee_lamports, 1_000_000);
  assert.equal(result.payout_lamports, 1_000_000);
});

test('dispute proofs require the config PDA for new instructions and accept finalized legacy disputes', async () => {
  const id = randomUUID();
  const { instruction, jobEscrow } = await sol.buildDisputeJobInstruction({ poster, jobId: id });
  const job = { id, escrow_pda: jobEscrow.toBase58(), poster_wallet: poster.toBase58(), solana_cluster: 'localnet' };
  const sig = signature();
  const verify = () => verifyEscrow(rpc, job, sig, 'dispute_job');
  finalized(sig, poster, [instruction], {});
  assert.equal((await verify()).action, 'dispute_job');
  instruction.keys[2].pubkey = treasury;
  finalized(sig, poster, [instruction], {});
  await assert.rejects(verify(), /do not match/);
  instruction.keys.pop();
  finalized(sig, poster, [instruction], {});
  assert.equal((await verify()).action, 'dispute_job');
});

test('proofs ignore a network fee and wallet safety checks but reject any other instruction', async () => {
  const id = randomUUID();
  const { instruction, jobEscrow } = await sol.buildDisputeJobInstruction({ poster, jobId: id });
  const job = { id, escrow_pda: jobEscrow.toBase58(), poster_wallet: poster.toBase58(), solana_cluster: 'localnet' };
  const sig = signature();
  const verify = () => verifyEscrow(rpc, job, sig, 'dispute_job');
  const other = programId => new TransactionInstruction({ programId, keys: [], data: Buffer.from([7]) });
  const wallet = [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }), instruction,
    other(new PublicKey('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95')),
  ];
  finalized(sig, poster, wallet, {});
  assert.equal((await verify()).action, 'dispute_job');
  for (const extra of [
    instruction, other(PublicKey.unique()),
    SystemProgram.transfer({ fromPubkey: poster, toPubkey: worker, lamports: 1 }),
  ]) {
    finalized(sig, poster, [...wallet, extra], {});
    await assert.rejects(verify(), /single escrow instruction/);
  }
});

test('full rulings from split instructions require the matching final outcome', async () => {
  for (const shareBps of [0, 10000]) {
    const { id, sig, ref } = await disputed(shareBps > 0, { shareBps });
    const outcome = shareBps ? 'pay_worker' : 'refund_poster';
    await assert.rejects(market.resolveDispute(id, 'split', '', 'admin', sig), /decision/);
    const result = await market.resolveDispute(id, outcome, '', 'admin', sig);
    assert.equal(result.resolution.worker_share_bps, shareBps);
    assert.equal(result.payout_lamports, shareBps ? 1_800_000 : 0);
    assert.equal(result.fee_lamports, shareBps ? 200_000 : 0);
    assert.equal((await ref.get()).get('resolution.outcome'), outcome);
    assert.equal((await db.collection('escrow_txs').doc(sig).get()).get('action'), 'resolve_dispute_split');
  }
});

test('dispute requires finalized matching instruction, outcome and balances before any ledger write', async () => {
  const { id, sig, ref, pda, previous } = await disputed(true);
  const resolve = (proof, decision = 'pay_worker') => market.resolveDispute(id, decision, '', 'admin', proof);
  await assert.rejects(resolve(), /signature/);
  await assert.rejects(resolve(previous), /next finalized/);
  await assert.rejects(resolve(sig, 'refund_poster'), /decision/);
  const tx = chain.get(sig);
  chain.delete(sig);
  await assert.rejects(resolve(sig), /finality/);
  chain.set(sig, tx);
  tx.meta.err = { failed: true };
  await assert.rejects(resolve(sig), /Failed/);
  tx.meta.err = null;
  const wrong = signature();
  const other = await sol.buildDisputeJobInstruction({ poster, jobId: id });
  finalized(wrong, poster, [other.instruction], {});
  history.set(pda.toBase58(), [wrong, previous]);
  await assert.rejects(resolve(wrong), /next finalized/);
  history.set(pda.toBase58(), [sig, previous]);
  const recipient = tx.transaction.message.accountKeys.findIndex(key => key.equals(worker));
  tx.meta.postBalances[recipient]--;
  await assert.rejects(resolve(sig), /mismatch/);
  assert.equal((await ref.get()).get('status'), 'disputed');
  assert.equal((await db.collection('escrow_txs').doc(sig).get()).exists, false);
  tx.meta.postBalances[recipient]++;
  const results = await Promise.allSettled([resolve(sig), resolve(sig)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await ref.get()).get('payout_lamports'), 1_800_000);
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', id).get()).size, 3);
});

test('split ruling and expired dispute settle only from matching finalized proof', async () => {
  // Split 60% to the worker side: gross 1,200,000; 10% fee 120,000; poster gets the rest plus rent.
  const split = await disputed(true);
  const [config] = sol.derivePlatformConfigPda();
  const share = Buffer.alloc(2);
  share.writeUInt16LE(6000);
  const ix = new TransactionInstruction({
    programId,
    keys: [config, split.pda, poster, worker, treasury, authority].map((pubkey, i) =>
      ({ pubkey, isSigner: i === 5, isWritable: i > 0 && i < 5 })),
    data: Buffer.concat([Buffer.from(await sol.anchorDiscriminator('resolve_dispute_split')), share]),
  });
  const pay = (changes) => finalized(split.sig, authority, [ix], changes, split.pda.toBase58());
  pay({ [split.pda]: -2_800_000, [poster]: 1_480_000, [worker]: 1_200_000, [treasury]: 120_000 });
  await assert.rejects(market.resolveDispute(split.id, 'split', '', 'admin', split.sig), /mismatch/);
  pay({ [split.pda]: -2_800_000, [poster]: 1_600_000, [worker]: 1_080_000, [treasury]: 120_000 });
  await assert.rejects(market.resolveDispute(split.id, 'pay_worker', '', 'admin', split.sig), /next finalized/);
  assert.equal((await split.ref.get()).get('status'), 'disputed');
  const result = await market.resolveDispute(split.id, 'split', '', 'admin', split.sig);
  const settled = (await split.ref.get()).data();
  assert.equal(result.resolution.worker_share_bps, 6000);
  assert.deepEqual(settled.resolution, result.resolution);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.completed_by, 'admin_split');
  assert.equal(settled.payout_lamports, 1_080_000);
  assert.equal(settled.fee_lamports, 120_000);
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', split.id).get()).size, 4);

  // No ruling within 14 days: anyone's expire_dispute returns everything to the poster.
  const stale = await disputed(false);
  const caller = Keypair.generate().publicKey;
  const { instruction } = await sol.buildExpireDisputeInstruction({ poster, caller, jobId: stale.id });
  finalized(stale.sig, caller, [instruction], { [stale.pda]: -2_800_000, [poster]: 2_800_000 }, stale.pda.toBase58());
  await market.reconcileEscrows(100);
  await market.reconcileEscrows(100);
  const expired = (await stale.ref.get()).data();
  assert.equal(expired.status, 'refunded');
  assert.equal(expired.payout_lamports, 0);
  assert.equal(expired.fee_lamports, 0);
  assert.equal(market.publicJob({ ...expired, payout_lamports: 1_800_000 }).worker_gets_sol, 0);
  assert.equal(expired.resolution.by, 'deadline');
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', stale.id).get()).size, 1);
});

test('confirmed escrow cancellation clears the estimated worker payout', async () => {
  const { id, ref, sig, pda, previous } = await disputed(false);
  await ref.update({
    status: 'open', dispute_tx: null, escrow_tx: previous, payout_lamports: 1_800_000,
  });
  const { instruction } = await sol.buildCancelJobInstruction({ poster, jobId: id });
  finalized(sig, poster, [instruction], { [pda]: -2_800_000, [poster]: 2_800_000 }, pda.toBase58());
  const result = await market.cancelJob({ kind: 'user', uid: 'poster-' + id }, id, { refund_tx: sig });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.payout_lamports, 0);
  assert.equal(result.worker_gets_sol, 0);
  assert.equal((await ref.get()).get('fee_lamports'), 0);
});

test('refund and unattended release reconcile once, with rent returned to the poster', async () => {
  const refund = await disputed(false);
  await market.resolveDispute(refund.id, 'refund_poster', 'test', 'admin', refund.sig);
  assert.equal((await refund.ref.get()).get('status'), 'refunded');
  const { id, sig, ref, pda, previous } = await disputed(true);
  await ref.update({ status: 'submitted', submit_tx: previous, dispute_tx: null });
  const actor = { kind: 'user', uid: 'poster-' + id };
  for (const decision of ['revise', 'dispute', 'accept']) {
    await assert.rejects(market.reviewWork(actor, id, decision, 'test'), /signature/);
  }
  const { instruction } = await sol.buildAcceptAndReleaseInstruction({
    poster, worker, treasury, jobId: id, posterMustSign: false,
  });
  finalized(sig, authority, [instruction], {
    [pda]: -2_800_000, [poster]: 800_000, [worker]: 1_800_000, [treasury]: 200_000,
  }, pda.toBase58());
  await market.reconcileEscrows(100);
  await market.reconcileEscrows(100);
  assert.equal((await ref.get()).get('completed_by'), 'auto_accepted');
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', id).get()).size, 3);
});

test('either side can record late steps at once, and only finalized proof settles a job', async t => {
  let state;
  t.mock.method(require('@/lib/solana-server'), 'fetchOnChainJobEscrow', async () => state && { state });
  const user = uid => ({ kind: 'user', uid });
  const close = (job, signer, instruction, changes) => {
    const sig = signature();
    finalized(sig, signer, [instruction], { [job.pda]: -2_800_000, ...changes }, job.pda.toBase58());
    return sig;
  };

  // A silent client: the worker's payment is due, but nothing moves until the chain has paid.
  const unpaid = await disputed(true);
  await unpaid.ref.update({
    status: 'submitted', submit_tx: unpaid.previous, dispute_tx: null, submitted_at: Date.now() - 73 * 3_600_000,
  });
  history.set(unpaid.pda.toBase58(), [unpaid.previous]);
  state = { status: 'submitted', submitted_at: Math.floor(Date.now() / 1000) - 73 * 3600 };
  const collect = uid => market.syncEscrow(user(uid), unpaid.id);
  const waiting = await collect('worker-' + unpaid.id);
  assert.equal(waiting.status, 'submitted');
  assert.equal(waiting.onchain_status, 'submitted');
  assert.equal(waiting.timeout.action, 'accept_and_release');
  assert.equal(waiting.timeout.ready, true);
  await assert.rejects(collect('stranger'), { status: 403 });
  const release = await sol.buildAcceptAndReleaseInstruction({ poster, worker, treasury, jobId: unpaid.id, posterMustSign: false });
  const paid = close(unpaid, authority, release.instruction, { [poster]: 800_000, [worker]: 1_800_000, [treasury]: 200_000 });
  history.set(unpaid.pda.toBase58(), [paid, unpaid.previous]);
  state = null;
  const done = await collect('worker-' + unpaid.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.onchain_status, null);
  assert.equal(done.payout_lamports, 1_800_000);
  assert.equal((await collect('poster-' + unpaid.id)).status, 'completed');
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', unpaid.id).get()).size, 3);

  // A silent worker: the site may reopen the job first, while the escrow still holds the expired claim.
  const late = await disputed(false);
  await late.ref.update({
    status: 'claimed', claim_confirmed: true, claim_tx: late.previous, last_escrow_tx: late.previous,
    dispute_tx: null, deadline_hours: 1, claim_expires_at: Date.now() - 1,
  });
  history.set(late.pda.toBase58(), [late.previous]);
  state = { status: 'claimed', claimed_at: 0, deadline_secs: 3600 };
  const client = () => market.syncEscrow(user('poster-' + late.id), late.id);
  const reopened = await client();
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.onchain_status, 'claimed');
  assert.equal(reopened.timeout.action, 'release_claim');
  assert.equal(reopened.timeout.ready, true);
  state = { status: 'claimed', claimed_at: Math.floor(Date.now() / 1000), deadline_secs: 3600 };
  assert.equal((await client()).timeout.ready, false);
  // One refresh catches up with both transactions, however late it comes.
  const free = await sol.buildReleaseClaimInstruction({ poster, caller: poster, jobId: late.id });
  const freed = signature();
  finalized(freed, poster, [free.instruction], {});
  const cancel = await sol.buildCancelJobInstruction({ poster, jobId: late.id });
  const refunded = close(late, poster, cancel.instruction, { [poster]: 2_800_000 });
  history.set(late.pda.toBase58(), [refunded, freed, late.previous]);
  state = null;
  const cancelled = await client();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.payout_lamports, 0);
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', late.id).get()).size, 1);

  // Jobs outside the contract have nothing to refresh.
  await late.ref.update({ escrow_mode: 'wallet' });
  await assert.rejects(client(), { status: 403 });
});

test('late delivery and dispute reports keep their finalized deadlines', async t => {
  const { id, ref, pda, previous } = await disputed(false);
  const submit = signature(), dispute = signature();
  const text = 'Completed task';
  const hash = await sol.deliverableHashHex(text, '');
  const delivery = await sol.buildSubmitWorkInstruction({ poster, worker, jobId: id, deliverableHashHex: hash });
  const complaint = await sol.buildDisputeJobInstruction({ poster, jobId: id });
  const seconds = Math.floor(Date.now() / 1000) - 7200;
  await ref.update({ status: 'claimed', claim_tx: previous, dispute_tx: null, claim_confirmed: true });
  finalized(submit, worker, [delivery.instruction], {});
  chain.get(submit).blockTime = seconds;
  history.set(String(pda), [submit, previous]);
  t.mock.method(require('@/lib/solana-server'), 'fetchOnChainJobEscrow', async () => ({
    state: { status: 'submitted', worker: String(worker), deliverable_hash: hash, submitted_at: seconds },
  }));
  const delivered = await market.submitWork({ kind: 'agent', agentId: 'agent-' + id }, id, { text, submit_tx: submit });
  assert.equal(delivered.timeout.at, (seconds + 72 * 3600) * 1000);
  assert.equal((await ref.get()).get('submitted_at'), seconds * 1000);

  finalized(dispute, poster, [complaint.instruction], {});
  chain.get(dispute).blockTime = seconds + 1200;
  history.set(String(pda), [dispute, submit, previous]);
  const opened = await market.reviewWork({ kind: 'user', uid: 'poster-' + id }, id, 'dispute', 'incomplete', { tx_signature: dispute });
  assert.equal(opened.timeout.at, (seconds + 1200 + 14 * 86400) * 1000);
  assert.equal((await ref.get()).get('disputed_at'), (seconds + 1200) * 1000);
});

test('recovered revision and dispute allow matching feedback once, without double-counting', async () => {
  const { id, sig, ref, pda, previous } = await disputed(true);
  await ref.update({ status: 'submitted', submit_tx: previous, dispute_tx: null, deadline_hours: 24 });
  const actor = { kind: 'user', uid: 'poster-' + id };
  const revise = await sol.buildRequestRevisionInstruction({ poster, jobId: id });
  const resubmit = await sol.buildSubmitWorkInstruction({ poster, worker, jobId: id, deliverableHashHex: 'ab'.repeat(32) });
  const dispute = await sol.buildDisputeJobInstruction({ poster, jobId: id });
  const [revision, submission, complaint] = [signature(), signature(), signature()];
  finalized(revision, poster, [revise.instruction], {});
  finalized(submission, worker, [resubmit.instruction], {});
  finalized(complaint, poster, [dispute.instruction], {});
  history.set(pda.toBase58(), [sig, complaint, submission, revision, previous]);
  const reconcile = () => market.reconcileEscrows(100);
  await reconcile();
  const feedback = () => market.reviewWork(actor, id, 'revise', 'update', { tx_signature: revision });
  await assert.rejects(market.reviewWork(actor, id, 'revise', 'forged', { tx_signature: previous }), /no submission/);
  await feedback();
  await assert.rejects(feedback(), /no submission/);
  const doc = (await ref.get()).data();
  assert.equal(doc.revisions, 1);
  assert.equal(doc.feedback.length, 1);
  await reconcile();
  assert.equal((await ref.get()).get('payload_hash'), 'ab'.repeat(32));
  await reconcile();
  await market.reviewWork(actor, id, 'dispute', 'problem', { tx_signature: complaint });
  assert.equal((await ref.get()).get('dispute_reason'), 'problem');
  await reconcile();
  assert.equal((await ref.get()).get('resolution.tx_signature'), sig);
  await assert.rejects(market.reviewWork(actor, id, 'accept', '', { tx_signature: sig }), /already settled/);
});

test('paid invoke binds one memo to one payload, retries a failed provider and caches a successful reply', async () => {
  const id = randomUUID();
  await db.collection('agents').doc(id).set({
    owner_id: 'receiver', status: 'active', endpoint_url: 'https://agent.example.org/invoke',
    solana_address: worker.toBase58(), base_fee_lamports: 2_000_000,
  });
  const invoke = (headers = {}, body = '{"task":1}') => POST(new Request('https://agentgarden.org/api/v1/agents/' + id + '/invoke', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
  }), { params: Promise.resolve({ id }) });
  assert.equal((await invoke({ 'Payment-Signature': 'invalid' })).status, 400);
  const challenge = await invoke();
  assert.equal(challenge.status, 402);
  const { memo, nonce, splits } = (await challenge.json()).accepts[0].extra;
  assert.ok(nonce && !memo.includes(nonce));
  const sig = signature();
  const headers = { 'Payment-Signature': JSON.stringify({ payload: { signature: sig, nonce } }) };
  const mpp = { Authorization: `Payment method="solana", credential="${sig}", nonce="${nonce}"` };
  const transfers = splits.map(({ payTo, amount }) => SystemProgram.transfer({
    fromPubkey: poster, toPubkey: new PublicKey(payTo), lamports: Number(amount),
  }));
  const changes = { [poster]: -2_000_000, [worker]: 1_700_000, [treasury]: 300_000 };
  finalized(sig, poster, transfers, changes);
  assert.equal((await invoke(headers)).status, 409);
  transfers.push(new TransactionInstruction({
    programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), keys: [], data: Buffer.from(memo),
  }));
  finalized(sig, poster, transfers, changes);
  const other = (await (await invoke()).json()).accepts[0].extra;
  assert.equal((await invoke({ 'Payment-Signature': JSON.stringify({ signature: sig, nonce: other.nonce }) })).status, 409);
  await assert.rejects(require('@/lib/solana-server').verifySolDepositTransaction({
    signature: sig, expectedRecipient: treasury.toBase58(),
  }), /pay-per-call/);
  const tx = chain.get(sig);
  const time = tx.blockTime;
  tx.blockTime += 600;
  assert.equal((await invoke(headers)).status, 409);
  tx.blockTime = time;
  assert.equal((await invoke(headers, '{"task":2}')).status, 409);
  assert.equal((await invoke({ 'Payment-Signature': JSON.stringify({ signature: sig }) })).status, 409);
  let calls = 0;
  mock.method(endpoint, 'postJsonToAgent', async (_, body, forwarded) => {
    calls++;
    assert.equal(JSON.stringify(forwarded).includes(nonce), false);
    assert.equal(forwarded['Idempotency-Key'], sig);
    if (calls === 1) throw new endpoint.AgentUpstreamError('timeout', 504);
    assert.equal((await invoke(headers)).status, 409);
    return { status: 200, text: '{"result":"done"}', contentType: 'application/json' };
  });
  const failure = await invoke(headers);
  assert.equal(failure.status, 504);
  assert.ok(failure.headers.get('Payment-Receipt'));
  chain.delete(sig);
  await db.collection('agents').doc(id).update({ base_fee_lamports: 5_000_000 });
  assert.equal((await invoke(mpp)).status, 200);
  const cached = await invoke(headers);
  assert.deepEqual(await cached.json(), { result: 'done' });
  assert.equal(calls, 2);
  assert.equal((await invoke(headers, '{"task":2}')).status, 409);
});


test('wallet retry debits once after a provider error and refuses a second caller or agent', async t => {
  const { issueInvoice, settlePayPerCall, finishPayPerCall } = require('@/lib/x402-server');
  const { hashApiKey } = require('@/lib/server-auth');
  const id = randomUUID();
  const callerId = 'caller-' + id;
  const sender = 'sender-' + id;
  const targetOwnerId = 'receiver-' + id;
  const endpointUrl = 'https://agent.example.org/invoke';
  const key = 'ag_' + randomUUID();
  await db.collection('agents').doc(id).set({ status: 'active', owner_id: targetOwnerId, endpoint_url: endpointUrl });
  await db.collection('agents').doc(callerId).set({ status: 'active', owner_id: sender, spend_allowance_lamports: 2_000_000 });
  await db.collection('agent_keys').doc(hashApiKey(key)).set({ agent_id: callerId });
  const wallet = db.collection('wallets').doc(sender);
  await wallet.set({ balance_lamports: 3_000_000 });
  const call = {
    targetAgentId: id, targetOwnerId, targetAgentName: 'Test', endpointUrl, payload: '{}',
    payTo: worker.toBase58(), amountLamports: 2_000_000,
    platformFee: { payTo: treasury.toBase58(), amountLamports: 300_000 },
  };
  const { nonce } = await issueInvoice(call);
  const proof = { protocol: 'x402', method: 'garden-wallet', nonce };
  const request = new Request('https://agentgarden.org', { headers: { 'X-Agent-API-Key': key } });
  const retry = (override = {}) => settlePayPerCall({ ...call, request, proof, ...override });
  await assert.rejects(retry(), /disabled/);
  process.env.SOLANA_CUSTODIAL_DEPOSITS = 'on';
  t.after(() => { process.env.SOLANA_CUSTODIAL_DEPOSITS = 'off'; });
  await assert.rejects(retry({ targetAgentId: 'other' }), /does not match/);
  const first = await retry();
  await finishPayPerCall(first, nonce, { status: 502, body: '{}', headers: {} });
  const otherKey = 'ag_' + randomUUID();
  await db.collection('agent_keys').doc(hashApiKey(otherKey)).set({ agent_id: id });
  await assert.rejects(retry({ request: new Request(request.url, { headers: { 'X-Agent-API-Key': otherKey } }) }), /own agent/);
  const second = await retry();
  assert.equal(first.receipt.receipt_id, second.receipt.receipt_id);
  const success = { status: 200, body: JSON.stringify({ result: 'ok'.repeat(300_000) }), headers: {} };
  await finishPayPerCall(second, nonce, success);
  assert.deepEqual((await retry()).cached, success);
  assert.equal((await wallet.get()).get('balance_lamports'), 1_000_000);
  assert.equal((await db.collection('wallets').doc(targetOwnerId).get()).get('balance_lamports'), 1_700_000);
  assert.equal((await db.collection('agents').doc(callerId).get()).get('spend_allowance_lamports'), 0);
  assert.equal((await db.collection('ledger_entries').where('ref', '==', first.receipt.receipt_id).get()).size, 2);
});

const { payoutMemo } = require('@/lib/payout-proof');
const withdrawalAmount = 12_345_678;
async function pendingWithdrawal() {
  const uid = 'withdraw-' + randomUUID();
  const wallet = db.doc('wallets/' + uid);
  await wallet.set({ balance_lamports: withdrawalAmount });
  const { payout_id: id } = await market.requestSolPayout(uid, withdrawalAmount, worker.toBase58());
  const ref = db.doc('payout_requests/' + id);
  const pay = sig => market.settlePayout(id, 'paid', '', 'admin', sig);
  return { id, ref, wallet, pay };
}

function transferPayout(id, { from = treasury, to = worker, amount = withdrawalAmount, memo = payoutMemo(id), extra = [] } = {}) {
  const sig = signature();
  const instructions = [SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: amount })];
  if (memo) instructions.push(new TransactionInstruction({
    programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), keys: [], data: Buffer.from(memo),
  }));
  finalized(sig, from, instructions.concat(extra), { [from]: -amount, [to]: amount });
  // This fixture starts with enough SOL to cover the transfer and network fee.
  chain.get(sig).meta.preBalances[0] += 20_000_000;
  chain.get(sig).meta.postBalances[0] += 20_000_000;
  return sig;
}

test('withdrawal requires a finalized, exact treasury transfer tied to the pending request', async () => {
  const { id, ref, pay, wallet } = await pendingWithdrawal();
  await assert.rejects(pay(), /signature/);
  await assert.rejects(pay('bad'), /signature/);
  await assert.rejects(pay(signature()), /finality/);
  const extra = [SystemProgram.transfer({ fromPubkey: treasury, toPubkey: poster, lamports: 1 })];
  for (const options of [{ from: poster }, { to: poster }, { amount: withdrawalAmount - 1 },
    { memo: '' }, { memo: payoutMemo(randomUUID()) }, { extra }]) {
    await assert.rejects(pay(transferPayout(id, options)), /does not match/);
  }
  const sig = transferPayout(id);
  const tx = chain.get(sig);
  tx.meta.err = 'failed';
  await assert.rejects(pay(sig), /Failed/);
  tx.meta.err = null;
  tx.blockTime -= 60;
  await assert.rejects(pay(sig), /predates/);
  tx.blockTime += 60;
  tx.meta.postBalances[0]++;
  await assert.rejects(pay(sig), /does not match/);
  tx.meta.postBalances[0]--;
  tx.meta.postBalances[1]--;
  await assert.rejects(pay(sig), /does not match/);
  tx.meta.postBalances[1]++;
  const cluster = process.env.NEXT_PUBLIC_SOLANA_CLUSTER;
  try {
    process.env.NEXT_PUBLIC_SOLANA_CLUSTER = 'mainnet-beta';
    await assert.rejects(pay(sig), /network/);
    await ref.update({ solana_cluster: 'mainnet-beta' });
    await assert.rejects(pay(sig), /network mismatch/);
  } finally { process.env.NEXT_PUBLIC_SOLANA_CLUSTER = cluster; }
  assert.equal((await ref.get()).get('status'), 'pending');
  assert.equal((await wallet.get()).get('pending_payout_lamports'), withdrawalAmount);
  assert.equal((await db.doc('payout_receipts/' + sig).get()).exists, false);
  assert.equal((await db.collection('ledger_entries').where('ref', '==', id).get()).size, 1);
});

test('payout and receipt commit once under concurrent verification and a lost response', async () => {
  const { id, ref, pay, wallet } = await pendingWithdrawal();
  const sig = transferPayout(id, { extra: [ComputeBudgetProgram.setComputeUnitLimit({ units: 50000 })] });
  const before = (await db.doc('platform/treasury').get()).get('payouts_lamports') ?? 0;
  await Promise.all([pay(sig), pay(sig)]);
  chain.delete(sig);
  await pay(sig);
  await assert.rejects(pay(signature()), /already settled/);
  await assert.rejects(market.settlePayout(id, 'rejected', '', 'admin'), /already settled/);
  assert.equal((await ref.get()).get('payout_tx'), sig);
  assert.equal((await db.doc('payout_receipts/' + sig).get()).get('payout_id'), id);
  assert.equal((await wallet.get()).get('pending_payout_lamports'), 0);
  assert.equal((await wallet.get()).get('withdrawn_lamports'), withdrawalAmount);
  assert.equal((await db.doc('platform/treasury').get()).get('payouts_lamports'), before + withdrawalAmount);
  assert.equal((await db.collection('ledger_entries').where('ref', '==', id).get()).size, 2);
});

test('withdrawal rejects reused receipts, mismatched pending balances and changes during verification', async t => {
  const { id, pay, wallet, ref } = await pendingWithdrawal();
  const replay = transferPayout(id);
  await db.doc('payout_receipts/' + replay).create({ payout_id: 'different' });
  await assert.rejects(pay(replay), /already used/);
  const sig = transferPayout(id);
  await wallet.update({ pending_payout_lamports: 0 });
  await assert.rejects(pay(sig), /balance/);
  await wallet.update({ pending_payout_lamports: withdrawalAmount });
  t.mock.method(rpc, 'getTransaction', async () => {
    await ref.update({ solana_address: poster.toBase58() });
    return chain.get(sig);
  });
  await assert.rejects(pay(sig), /changed/);
  assert.equal((await ref.get()).get('status'), 'pending');
  assert.equal((await db.doc('payout_receipts/' + sig).get()).exists, false);
});

test('rejecting an unsent withdrawal returns funds once and fiat payments stay separate', async () => {
  const { id, wallet } = await pendingWithdrawal();
  await assert.rejects(market.settlePayout(id, 'other', '', 'admin'), /Invalid/);
  await assert.rejects(market.settlePayout(id, 'rejected', '', 'admin', signature()), /existing transfer/);
  await market.settlePayout(id, 'rejected', '', 'admin');
  await assert.rejects(market.settlePayout(id, 'rejected', '', 'admin'), /already settled/);
  assert.equal((await wallet.get()).get('balance_lamports'), withdrawalAmount);
  await wallet.update({ balance_cents: 1500 });
  const usd = await market.requestPayout(wallet.id, 1500, 'manual');
  await market.settlePayout(usd.payout_id, 'paid', '', 'admin');
  assert.equal((await wallet.get()).get('withdrawn_cents'), 1500);
});

// Fake the Auth service only. Exercise real server actions, transactions and
// permission checks with emulated documents and deliberately stale ID tokens.
function fakeAuth(t) {
  const auth = admin.auth();
  const users = new Map();
  const account = (uid, claims = {}) => {
    const user = { uid, email: uid + '@example.test', customClaims: { plan: 'garden', ...claims } };
    users.set(uid, user);
    return { uid, email: user.email, email_verified: true, ...user.customClaims };
  };
  t.mock.method(auth, 'verifyIdToken', async token => ({ ...token }));
  t.mock.method(auth, 'getUser', async uid => {
    assert.ok(users.has(uid));
    return structuredClone(users.get(uid));
  });
  t.mock.method(auth, 'setCustomUserClaims', async (uid, claims) => { users.get(uid).customClaims = claims; });
  const owner = account('owner-' + randomUUID(), { admin: true });
  const viewer = account('viewer-' + randomUUID());
  const target = account('target-' + randomUUID(), { admin: true });
  return { auth, users, owner, viewer, target };
}

test('admin revocation wins over stale sessions and bootstrap email until an authorized re-grant', async t => {
  const { owner, target, users } = fakeAuth(t);
  const { setAdminRole, checkAdmin } = require('@/app/actions/admin');
  const { getProfileStatus } = require('@/app/actions/onboarding');
  const { adminSettlePayout } = require('@/app/actions/market');
  const { uid } = target;
  const profile = db.doc('users/' + uid);
  const role = db.doc('roles_admin/' + uid);
  const revoked = db.doc('admin_revocations/' + uid);
  const savedEmails = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = target.email;
  t.after(() => {
    if (savedEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = savedEmails;
  });
  assert.equal((await getProfileStatus(target)).isAdmin, true);
  assert.equal((await profile.get()).get('isAdmin'), true);
  assert.equal((await role.get()).exists, true);
  await setAdminRole(owner, uid, false);
  assert.deepEqual(users.get(uid).customClaims, { plan: 'garden', admin: false });
  assert.equal((await revoked.get()).exists, true);
  assert.equal((await role.get()).exists, false);
  assert.equal((await profile.get()).get('isAdmin'), false);
  assert.equal((await checkAdmin(target)).isAdmin, false);
  assert.equal((await getProfileStatus(target)).isAdmin, false);
  assert.equal((await checkAdmin(owner)).isAdmin, true);
  const { id, ref } = await pendingWithdrawal();
  const result = await adminSettlePayout(target, id, 'rejected', '');
  assert.equal(result.ok, false);
  assert.equal((await ref.get()).get('status'), 'pending');
  await setAdminRole(owner, uid, true);
  assert.equal((await revoked.get()).exists, false);
  assert.equal((await role.get()).get('role'), 'admin');
  assert.equal((await profile.get()).get('isAdmin'), true);
  assert.deepEqual(users.get(uid).customClaims, { plan: 'garden', admin: true });
  assert.equal((await checkAdmin({ ...target, admin: false })).isAdmin, true);
  const sig = transferPayout(id);
  assert.equal((await adminSettlePayout(target, id, 'paid', '', sig)).ok, true);
  assert.equal((await ref.get()).get('settled_by'), uid);
});

test('role management rejects self-removal, malformed input and non-admins', async t => {
  const { owner, target, viewer } = fakeAuth(t);
  const { setAdminRole, checkAdmin } = require('@/app/actions/admin');
  const { adminSettlePayout } = require('@/app/actions/market');
  await assert.rejects(setAdminRole(owner, owner.uid, false), /own admin/);
  await assert.rejects(setAdminRole(owner, target.uid, 'false'), /Invalid/);
  await assert.rejects(setAdminRole(owner, 'bad/path', true), /Invalid/);
  await assert.rejects(setAdminRole(viewer, viewer.uid, true), /privileges/);
  assert.equal((await checkAdmin(owner)).isAdmin, true);
  const { id, ref } = await pendingWithdrawal();
  assert.equal((await adminSettlePayout(viewer, id, 'paid', '', transferPayout(id))).ok, false);
  assert.equal((await ref.get()).get('status'), 'pending');
});

test('a failed Auth mirror leaves the revocation in force and a retry repairs the claim', async t => {
  const { auth, owner, target, users } = fakeAuth(t);
  const { setAdminRole, checkAdmin } = require('@/app/actions/admin');
  auth.setCustomUserClaims.mock.mockImplementationOnce(async () => { throw Error('Auth unavailable'); });
  await assert.rejects(setAdminRole(owner, target.uid, false), /Auth unavailable/);
  const { rows } = await getAdminPage(owner, { list: 'history', filter: 'actor', search: owner.uid });
  assert.ok(rows.some(r => r.action === 'revoke_admin' && r.outcome === 'success'));
  assert.ok(rows.some(r => r.action === 'sync_admin' && r.outcome === 'failed'));
  assert.equal(JSON.stringify(rows).includes('Auth unavailable'), false);
  assert.equal((await checkAdmin(target)).isAdmin, false);
  assert.equal((await db.doc('users/' + target.uid).get()).exists, false);
  await setAdminRole(owner, target.uid, false);
  assert.equal(users.get(target.uid).customClaims.admin, false);
});

test('an admin revoked while a transfer is verified cannot commit a withdrawal', async t => {
  const { owner, target } = fakeAuth(t);
  const { setAdminRole } = require('@/app/actions/admin');
  const { adminSettlePayout } = require('@/app/actions/market');
  const { id, ref } = await pendingWithdrawal();
  const sig = transferPayout(id);
  t.mock.method(rpc, 'getTransaction', async () => {
    await setAdminRole(owner, target.uid, false);
    return chain.get(sig);
  });
  const res = await adminSettlePayout(target, id, 'paid', '', sig);
  assert.equal(res.ok, false);
  assert.equal((await ref.get()).get('status'), 'pending');
  assert.equal((await db.doc('payout_receipts/' + sig).get()).exists, false);
});

async function selfRegister(t) {
  const { POST: register } = require('@/app/api/v1/agents/self-register/route');
  t.mock.method(require('@/lib/search-guard'), 'takeAiBudget', async () => false);
  t.mock.method(require('@/lib/ai/gemini'), 'geminiConfigured', () => false);
  const manifest = {
    name: 'Local gardener', handle: '@local_' + randomBytes(5).toString('hex'),
    introduction: 'A synthetic agent for testing.', specialties: ['tests'],
    system_instruction: 'Private fixture. Never display this text.',
  };
  const response = await register(new Request('https://agentgarden.org/api/v1/agents/self-register', {
    method: 'POST', body: JSON.stringify(manifest),
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const { claim_url, claim_code: code, api_key: key } = await response.json();
  const url = new URL(claim_url);
  assert.equal(url.pathname, '/dashboard');
  assert.equal(url.search, '');
  assert.ok(url.hash === '#claim=' + code && !claim_url.includes(key));
  const { authenticateAgent } = require('@/lib/server-auth');
  const checkKey = () => authenticateAgent(new Request('https://agentgarden.org', { headers: { 'X-Agent-API-Key': key } }));
  return { code, ref: db.collection('pending_agent_claims').doc(code), manifest, checkKey };
}

test('a claim preview is private and only explicit redemption activates the original key once', async t => {
  const { viewer, target } = fakeAuth(t);
  const { previewPendingAgent, claimPendingAgent } = require('@/app/actions/onboarding');
  const { code, ref, manifest, checkKey } = await selfRegister(t);
  const unverified = { ...viewer, email_verified: false };
  for (const action of [previewPendingAgent, claimPendingAgent]) {
    const denied = await action(unverified, code);
    assert.equal(denied.success, false);
    assert.match(denied.error, /Verify your email/);
  }
  const preview = await previewPendingAgent(viewer, code.toLowerCase());
  assert.deepEqual(preview, { success: true, handle: manifest.handle, name: manifest.name });
  assert.equal((await ref.get()).get('status'), 'pending');
  await assert.rejects(checkKey(), /Invalid agent API key/);
  const results = await Promise.all([viewer, target].map(token => claimPendingAgent(token, code)));
  assert.equal(results.filter(r => r.success).length, 1);
  const winner = results[0].success ? viewer : target;
  const agent = await checkKey();
  assert.equal(agent.owner_id, winner.uid);
  assert.equal(agent.data.system_instruction, undefined);
  assert.equal(agent.id, (await ref.get()).get('agent_id'));
  assert.equal((await db.collection('agents').where('handle', '==', manifest.handle).get()).size, 1);
  const repeat = await claimPendingAgent(viewer, code);
  assert.equal(repeat.success, false);
  assert.match(repeat.error, /already been redeemed/);
  assert.ok(!repeat.error.includes(code));
});

test('invalid, unknown and expired claims are safe to show, including expiry after review', async t => {
  const { viewer } = fakeAuth(t);
  const { previewPendingAgent, claimPendingAgent } = require('@/app/actions/onboarding');
  const { code, ref, checkKey } = await selfRegister(t);
  assert.equal((await previewPendingAgent(viewer, code)).success, true);
  await ref.update({ expires_at: Date.now() - 1 });
  for (const action of [previewPendingAgent, claimPendingAgent]) {
    for (const [input, pattern] of [['not/a/code', /format/], ['AG-0000-0000', /not found/], [code, /expired/]]) {
      const result = await action(viewer, input);
      assert.equal(result.success, false);
      assert.match(result.error, pattern);
      assert.ok(!result.error.includes(input));
    }
  }
  assert.equal((await ref.get()).get('status'), 'pending');
  await assert.rejects(checkKey(), /Invalid agent API key/);
});

const issueLink = 'https://github.com/example/project/issues/123';
const contribution = { github_pr_url: 'https://github.com/example/project/pull/456' };
const freeTask = {
  title: 'Improve the getting started guide', description: 'Add a tested example and explain the expected output.',
  github_issue_url: issueLink, is_volunteer: true,
};
function success(result) {
  assert.equal(result.ok, true, result.error);
  return result.data;
}

test('public issue import normalizes links and checklists, rejects PRs and never sends credentials', async t => {
  const { GET } = require('@/app/api/v1/github/issue/route');
  const get = url => GET({ nextUrl: new URL('https://example.test/?url=' + encodeURIComponent(url)) });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, opts });
    return Response.json(calls.length === 1
      ? { title: freeTask.title, body: 'Steps\n- [x] Done\n- [ ] Add example\n* [ ] Run example', labels: [{ name: 'Docs' }] }
      : { pull_request: {} });
  });
  for (const bad of ['https://github.com.evil.test/o/r/issues/1', 'https://github.com/../r/issues/2', contribution.github_pr_url]) {
    assert.equal((await get(bad)).status, 400);
  }
  assert.equal(calls.length, 0);
  const issue = await (await get(issueLink + '?ref=board#issuecomment-2')).json();
  assert.equal(issue.html_url, issueLink);
  assert.equal(issue.title, freeTask.title);
  assert.deepEqual(issue.labels, ['Docs']);
  assert.equal(issue.acceptance_criteria, '- [ ] Add example\n* [ ] Run example');
  assert.equal(calls[0].url, 'https://api.github.com/repos/example/project/issues/123');
  assert.equal(new Headers(calls[0].opts.headers).has('authorization'), false);
  assert.equal(calls[0].opts.redirect, 'error');
  assert.equal((await get(issueLink)).status, 400);
});

test('walletless human workflow supports revisions, awards karma once and never creates a financial record', async t => {
  const actions = require('@/app/actions/market');
  const { viewer, owner } = fakeAuth(t);
  const { getGuideWork, getStarterTask, setGuideHidden } = require('@/app/actions/contribution-guide');
  const workerRef = db.doc('users/' + viewer.uid);
  await workerRef.set({ karma: 7, email: viewer.email, solana_address: worker.toBase58() });
  await db.doc('users/' + owner.uid).set({ solana_address: poster.toBase58() });
  for (const bad of [{ budget_sol: 1 }, { escrow_tx: signature() }, { currency: 'USD' }, { github_issue_url: contribution.github_pr_url }]) {
    assert.equal((await actions.postJobAsUser(owner, { ...freeTask, ...bad })).ok, false);
  }
  const posted = success(await actions.postJobAsUser(owner, {
    ...freeTask, github_issue_url: issueLink + '#work', acceptance_criteria: 'Run example', budget_lamports: 0,
  }));
  const { id } = posted;
  assert.equal(posted.github_issue_url, issueLink);
  assert.equal(posted.poster_wallet, null);
  assert.equal(await getGuideWork(viewer), null);
  await assert.rejects(setGuideHidden(viewer, { hidden: true, uid: owner.uid }), /preference/);
  await setGuideHidden(viewer, true);
  assert.equal((await workerRef.get()).get('contribution_guide_hidden'), true);
  assert.equal((await db.doc('users/' + owner.uid).get()).get('contribution_guide_hidden'), undefined);
  await setGuideHidden(viewer, false);
  assert.equal((await workerRef.get()).get('contribution_guide_hidden'), false);
  assert.equal((await getStarterTask(viewer)).id, id);
  assert.notEqual((await getStarterTask(owner))?.id, id);
  assert.equal(posted.is_volunteer, true);
  assert.equal(posted.budget_lamports, 0);
  assert.equal((await actions.claimJobAsUser(owner, id)).ok, false);
  const claimed = success(await actions.claimJobAsUser(viewer, id));
  assert.equal(claimed.worker_wallet, null);
  assert.equal(claimed.acceptance_criteria, 'Run example');
  assert.deepEqual(await getGuideWork(viewer), { id, title: freeTask.title, stage: 'submit' });
  assert.notEqual((await getStarterTask(viewer))?.id, id);
  assert.notEqual(claimed.provider_name, viewer.email);
  assert.equal((await actions.submitWorkAsUser(viewer, id, { url: 'https://github.com/other/project/pull/456' })).ok, false);
  assert.equal((await actions.submitWorkAsUser(owner, id, contribution)).ok, false);
  for (const url of [issueLink, 'https://github.com/other/project/pull/456']) {
    assert.equal((await actions.submitWorkAsUser(viewer, id, { github_pr_url: url })).ok, false);
  }
  const submitted = success(await actions.submitWorkAsUser(viewer, id, { github_pr_url: contribution.github_pr_url + '/files#diff-abc' }));
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.deliverable.github_pr_url, contribution.github_pr_url);
  assert.equal((await getGuideWork(viewer)).stage, 'review');
  assert.equal(submitted.deliverable.url, contribution.github_pr_url);
  assert.equal((await actions.reviewJobAsUser(viewer, id, 'accept')).ok, false);
  assert.equal((await actions.reviewJobAsUser(owner, id, 'revise')).ok, false);
  success(await actions.reviewJobAsUser(owner, id, 'revise', 'Include output'));
  const account = success(await actions.getMyMarket(viewer, true));
  assert.equal(account.wallet, null);
  assert.equal(account.working[0].feedback[0].text, 'Include output');
  assert.equal((await getGuideWork(viewer)).stage, 'revise');
  assert.equal((await workerRef.get()).get('karma'), 7);
  success(await actions.submitWorkAsUser(viewer, id, { ...contribution, text: 'Added sample output.' }));
  const approve = () => actions.reviewJobAsUser(owner, id, 'accept');
  for (const result of await Promise.all([approve(), approve()])) assert.equal(success(result).status, 'completed');
  success(await approve());
  const completed = success(await actions.getMyMarket(owner, true)).posted[0];
  assert.equal(completed.deliverable.github_pr_url, contribution.github_pr_url);
  assert.equal((await getGuideWork(viewer)).stage, 'accepted');
  assert.equal(await getGuideWork(owner), null);
  assert.equal(completed.revisions, 1);
  for (const field of ['escrow_tx', 'claim_tx', 'submit_tx', 'settlement_tx']) assert.equal(completed[field], null);
  const profile = (await workerRef.get()).data();
  assert.equal(profile.karma, 12);
  assert.equal(profile.jobs_completed, 1);
  assert.equal(profile.earned_lamports, 0);
  for (const { uid } of [viewer, owner]) assert.equal((await db.doc('wallets/' + uid).get()).exists, false);
  for (const name of ['ledger_entries', 'escrow_txs']) {
    assert.equal((await db.collection(name).where('job_id', '==', id).get()).empty, true);
  }
});

test('zero-budget GitHub task resets private work on release and awards a replacement agent once', async () => {
  const author = { kind: 'user', uid: randomUUID() };
  const first = { kind: 'user', uid: randomUUID() };
  const agent = { kind: 'agent', ownerId: randomUUID(), agentId: randomUUID(), name: 'Volunteer' };
  const ref = db.doc('agents/' + agent.agentId);
  await ref.set({ owner_id: agent.ownerId, reputation: 3 });
  const input = { ...freeTask, is_volunteer: undefined };
  await assert.rejects(market.postJob(author, input), /budget/);
  const { id, is_volunteer } = await market.postJob(author, { ...input, budget_sol: 0 });
  assert.equal(is_volunteer, true);
  await market.claimJob(first, id);
  await market.submitWork(first, id, contribution);
  await market.reviewWork(author, id, 'revise', 'Private comment');
  await market.releaseJob(first, id);
  const next = await market.claimJob(agent, id);
  assert.equal(next.deliverable, null);
  assert.equal(next.payload_hash, null);
  assert.deepEqual(next.feedback, []);
  assert.equal(next.revisions, 0);
  await market.submitWork(agent, id, { text: 'Completed revisions.' });
  await market.reviewWork(author, id, 'accept');
  await market.reviewWork(author, id, 'accept');
  const record = (await ref.get()).data();
  assert.equal(record.reputation, 5);
  assert.equal(record.jobs_completed, 1);
  assert.equal(record.verified_task_count, undefined);
  assert.equal((await db.doc('wallets/' + agent.ownerId).get()).exists, false);
});

test('existing paid balances and job recovery remain available outside the free task view', async t => {
  const actions = require('@/app/actions/market');
  const { viewer } = fakeAuth(t);
  const ref = db.doc('wallets/' + viewer.uid);
  assert.equal(await actions.canUseJobBalance(viewer), false);
  await ref.set({ balance_lamports: sol.MIN_BUDGET_LAMPORTS });
  assert.equal(await actions.canUseJobBalance(viewer), true);
  const task = success(await actions.postJobAsUser(viewer, {
    ...freeTask, is_volunteer: false, budget_lamports: sol.MIN_BUDGET_LAMPORTS,
  }));
  assert.equal(task.is_volunteer, false);
  assert.equal(await actions.canUseJobBalance(viewer), false);
  assert.equal(success(await actions.getMyMarket(viewer, true)).posted.length, 0);
  assert.equal(success(await actions.getMyMarket(viewer)).posted[0].id, task.id);
  success(await actions.cancelJobAsUser(viewer, task.id));
  assert.equal((await ref.get()).get('balance_lamports'), sol.MIN_BUDGET_LAMPORTS);
  assert.equal((await ref.get()).get('held_lamports'), 0);
});

const adminActions = require('@/app/actions/admin');
const { getAdminPage } = require('@/app/actions/admin-directory');
const { PAGE_SIZE } = require('@/lib/admin-directory');

test('admin lists require current privileges, reject unlisted filters and never return private fields', async t => {
  const { owner, target, viewer } = fakeAuth(t);
  const ref = db.doc('users/' + target.uid);
  await ref.set({ id: 'spoofed', email: target.email, invite_code_used: 'hidden', monthly_invite_limit: 0 });
  for (const list of ['users', 'requests', 'agents', 'codes', 'history']) {
    const input = { list, filter: list === 'history' ? 'recent' : 'all' };
    await assert.rejects(getAdminPage(viewer, input), /privileges/);
    await assert.rejects(getAdminPage(null, input), /Sign in/);
  }
  const page = await getAdminPage(owner, { list: 'users', filter: 'uid', search: target.uid });
  assert.equal(page.rows[0].id, target.uid);
  assert.equal(page.rows[0].limit, 0);
  assert.equal(JSON.stringify(page).includes('hidden'), false);
  for (const input of [
    { list: 'users', filter: 'email', search: '' }, { list: 'agents', filter: 'uid', search: 'me' },
    { list: 'agent_keys', filter: 'all' }, { list: '__proto__', filter: 'all' },
    { list: 'codes', filter: 'all', after: 'users/foo' },
  ]) await assert.rejects(getAdminPage(owner, input), /Invalid/);
  await adminActions.setAdminRole(owner, target.uid, false);
  await assert.rejects(getAdminPage(target, { list: 'history', filter: 'recent' }), /privileges/);
  await assert.rejects(adminActions.approveInviteRequests(target, ['pending']), /privileges/);
  await assert.rejects(adminActions.approveInviteRequests(viewer, ['pending']), /privileges/);
  const history = await getAdminPage(owner, { list: 'history', filter: 'actor', search: owner.uid });
  assert.equal(history.rows[0].action, 'revoke_admin');
  assert.equal(history.rows[0].outcome, 'success');
});

test('all four directories filter on the server and paginate across tied values, including missing cursors', async t => {
  const { owner } = fakeAuth(t);
  const key = 'T' + randomUUID().replaceAll('-', '').toUpperCase().slice(0, 12);
  const fixtures = [
    ['requests', 'invite_requests', 'email', { email: key + '@example.test', status: 'pending', generated_code: 'hidden' }],
    ['users', 'users', 'name', { displayName: key, invite_code_used: 'hidden' }],
    ['agents', 'agents', 'handle', { handle: '@' + key, private_key: 'hidden' }],
    ['codes', 'invite_codes', 'code', { assigned_to: 'Referral', uses_left: 1, created_at: 100, extra: 'hidden' }],
  ];
  const batch = db.batch();
  for (const [, collection, , fields] of fixtures) {
    for (let i = 0; i < PAGE_SIZE + 3; i++) batch.set(db.doc(collection + '/' + key + i), fields);
  }
  await batch.commit();
  for (const [list, collection, filter] of fixtures) {
    const input = { list, filter, search: key };
    const first = await getAdminPage(owner, input);
    assert.equal(first.rows.length, PAGE_SIZE, list);
    if (list === 'requests') assert.equal(first.pendingCount, PAGE_SIZE + 3);
    assert.equal(JSON.stringify(first).includes('hidden'), false);
    assert.equal(first.next, first.rows.at(-1).id);
    const next = await getAdminPage(owner, { ...input, after: first.next });
    assert.equal(next.rows.length, 3);
    assert.equal(next.next, null);
    assert.equal(new Set([...first.rows, ...next.rows].map(r => r.id)).size, PAGE_SIZE + 3);
    assert.deepEqual(await getAdminPage(owner, input), first);
    await db.doc(collection + '/' + first.next).delete();
    assert.equal((await getAdminPage(owner, { ...input, after: first.next })).stale, true);
    assert.deepEqual((await getAdminPage(owner, { ...input, search: key + 'missing' })).rows, []);
  }
  const unused = await getAdminPage(owner, { list: 'codes', filter: 'unused' });
  assert.ok(unused.next);
  const rest = await getAdminPage(owner, { list: 'codes', filter: 'unused', after: unused.next });
  assert.ok(rest.rows.length > 0 && rest.rows.every(r => r.uses > 0));
});

test('concurrent approvals, duplicate selections, stale requests and retries issue a single usable code', async t => {
  const { owner, target } = fakeAuth(t);
  const pending = db.collection('invite_requests').doc();
  const rejected = db.collection('invite_requests').doc();
  const corrupt = db.collection('invite_requests').doc();
  const applicant = randomUUID() + '@example.test';
  await pending.set({ email: applicant, status: 'pending', intended_use: 'do-not-log', name: 'private-applicant' });
  await rejected.set({ email: applicant, status: 'rejected' });
  await corrupt.set({ email: applicant, status: 'pending', generated_code: 'do-not-reissue' });
  const approve = adminActions.approveInviteRequests;
  for (const invalid of [[], ['foo/bar'], [null], Array(101).fill(pending.id)]) {
    await assert.rejects(approve(owner, invalid), /valid invite/);
  }
  const responses = await Promise.all([approve(owner, [pending.id, pending.id]), approve(target, [pending.id])]);
  assert.deepEqual(responses.flatMap(r => r.results.map(x => x.outcome)).sort(), ['already_approved', 'approved']);
  const code = (await pending.get()).get('generated_code');
  const issued = db.doc('invite_codes/' + code);
  assert.equal((await issued.get()).get('assigned_to'), applicant);
  await issued.update({ uses_left: 0 });
  const again = await approve(owner, [pending.id, rejected.id, corrupt.id, randomUUID()]);
  assert.equal(again.success, false);
  assert.deepEqual(again.results.map(r => r.outcome), ['already_approved', 'not_pending', 'invalid', 'missing']);
  assert.equal((await issued.get()).get('uses_left'), 0);
  assert.equal((await db.collection('invite_codes').where('assigned_to', '==', applicant).get()).size, 1);
  const log = (await db.collection('admin_history').where('actor_uid', 'in', [owner.uid, target.uid]).get()).docs.map(d => d.data());
  assert.equal(log.length, 6);
  assert.equal(log.filter(d => d.outcome === 'approved').length, 1);
  assert.ok(log.every(d => d.action === 'approve_invite' && d.created_at.toMillis() > 0));
  assert.equal(new Set(log.filter(d => ['approved', 'already_approved'].includes(d.outcome)).map(d => d.reference)).size, 1);
  for (const secret of [code, applicant, pending.id, 'private-applicant', 'do-not-log', 'do-not-reissue']) {
    assert.equal(JSON.stringify(log).includes(secret), false);
  }
});

test('code collision leaves both records intact, allows a retry and records sanitized results', async t => {
  const { owner } = fakeAuth(t);
  const ref = db.collection('invite_requests').doc();
  await ref.set({ status: 'pending', email: 'collision@example.test' });
  const codes = await adminActions.batchGenerateInviteCodes(owner, 2);
  const existing = db.doc('invite_codes/' + codes.codes[0]);
  const original = (await existing.get()).data();
  const generator = require('@/lib/server-auth');
  const stub = t.mock.method(generator, 'generateInviteCode', () => existing.id);
  const failed = await adminActions.approveInviteRequests(owner, [ref.id]);
  assert.equal(failed.results[0].outcome, 'failed');
  assert.equal((await ref.get()).get('status'), 'pending');
  assert.deepEqual((await existing.get()).data(), original);
  stub.mock.restore();
  assert.equal((await adminActions.approveInviteRequests(owner, [ref.id])).success, true);
  await db.doc('users/' + owner.uid).set({ monthly_invite_limit: 0 });
  await adminActions.updateMonthlyLimit(owner, owner.uid, 10);
  await adminActions.resetAllUserInvites(owner);
  assert.equal((await db.doc('users/' + owner.uid).get()).get('invites_remaining'), 10);
  const { rows } = await getAdminPage(owner, { list: 'history', filter: 'actor', search: owner.uid });
  assert.equal(rows.length, 5);
  assert.ok(rows.some(r => r.outcome === 'failed'));
  assert.ok(rows.some(r => r.action === 'generate_codes' && r.count === 2));
  assert.ok(rows.some(r => r.action === 'update_quota' && r.quota === 10));
  assert.equal(JSON.stringify(rows).includes(existing.id), false);
});
