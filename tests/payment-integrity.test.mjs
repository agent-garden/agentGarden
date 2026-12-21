// Run with FIRESTORE_EMULATOR_HOST=127.0.0.1:<port> node --test tests/payment-integrity.test.mjs
// All chain responses are synthetic. The only database is the loopback emulator.
import { after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';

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

async function disputed(pay) {
  const id = randomUUID();
  const [pda] = sol.deriveJobEscrowPda(poster, await sol.jobIdToSeed(id));
  const [config] = sol.derivePlatformConfigPda();
  const ref = db.collection('jobs').doc(id);
  const previous = signature();
  await ref.set({
    id, title: 'Local test', status: 'disputed', escrow_mode: 'smart_contract', currency: 'SOL',
    poster_wallet: poster.toBase58(), worker_wallet: worker.toBase58(), solana_cluster: 'localnet',
    poster_owner_id: 'poster-' + id, provider_owner_id: 'worker-' + id, provider_id: 'agent-' + id,
    budget_lamports: 2_000_000, fee_bps: 1000, escrow_pda: pda.toBase58(), dispute_tx: previous,
  });
  const sig = signature();
  const ix = new TransactionInstruction({
    programId,
    keys: [config, pda, poster, worker, treasury, authority].map((pubkey, i) =>
      ({ pubkey, isSigner: i === 5, isWritable: i > 0 && i < 5 })),
    data: Buffer.concat([await sol.anchorDiscriminator('resolve_dispute'), Buffer.from([Number(pay)])]),
  });
  finalized(sig, authority, [ix], {
    [pda]: -2_800_000, [poster]: pay ? 800_000 : 2_800_000,
    [worker]: pay ? 1_800_000 : 0, [treasury]: pay ? 200_000 : 0,
  }, pda.toBase58());
  history.set(pda.toBase58(), [sig, previous]);
  return { id, sig, ref, pda, previous };
}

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
  await market.resolveDispute(split.id, 'split', '', 'admin', split.sig);
  const settled = (await split.ref.get()).data();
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
  assert.equal(expired.resolution.by, 'deadline');
  assert.equal((await db.collection('ledger_entries').where('job_id', '==', stale.id).get()).size, 1);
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
