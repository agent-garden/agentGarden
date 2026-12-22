// Synthetic wallet responses and RPC results only. No signing or network calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  clearFunding, fundOnce, fundingKey, fundingStatus, readPendingFunding,
} from '../src/lib/escrow-funding.ts';

const key = fundingKey('localnet', 'program-one', 'user-one');
const poster = PublicKey.unique();
const pda = PublicKey.unique();
const post = { job_id: 'test-job-001', poster_wallet: poster.toBase58(), title: 'Test posting', description: 'A complete description of the task' };
const signature = new Uint8Array(64).fill(7);
const expected = bs58.encode(signature);
function memory() {
  const values = new Map();
  return {
    getItem: k => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, v),
    removeItem: k => values.delete(k),
  };
}

function fixture() {
  const storage = memory();
  const events = [];
  const opts = {
    key, storage, post,
    instruction: new TransactionInstruction({ keys: [], programId: PublicKey.unique() }),
    signTransaction: async tx => {
      events.push('wallet');
      return { signature, serializeMessage: () => tx.serializeMessage(), serialize: () => new Uint8Array([123, 45, 67]) };
    },
    onSaved: () => events.push('saved'),
    connection: {
      getLatestBlockhash: async () => ({ blockhash: PublicKey.unique().toBase58(), lastValidBlockHeight: 100 }),
      sendRawTransaction: async () => {
        events.push('broadcast');
        assert.equal(readPendingFunding(storage, key).post.escrow_tx, expected);
        return expected;
      },
      getSignatureStatus: async (sig, options) => {
        assert.equal(sig, expected);
        assert.equal(options.searchTransactionHistory, true);
        return { value: { confirmationStatus: 'finalized', err: null } };
      },
      getBlockHeight: async commitment => {
        assert.equal(commitment, 'finalized');
        return 101;
      },
      getAccountInfo: async (address, commitment) => {
        assert.equal(commitment, 'finalized');
        assert.equal(address, pda);
        return null;
      },
    },
  };
  return { opts, events, storage, rpc: opts.connection };
}

test('a lost broadcast response can be recovered after closing the tab without signing again', async () => {
  const { opts, events, storage, rpc } = fixture();
  const send = rpc.sendRawTransaction;
  rpc.sendRawTransaction = async () => {
    await send();
    throw new Error('lost response');
  };
  await assert.rejects(fundOnce(opts), /lost response/);
  const saved = readPendingFunding(storage, key);
  assert.deepEqual(saved, { key, post: { ...post, escrow_tx: expected }, lastValidBlockHeight: 100 });
  await assert.rejects(fundOnce(opts), /pending/);
  assert.deepEqual(events, ['wallet', 'saved', 'broadcast']);
  assert.equal(await fundingStatus(rpc, saved, pda), 'funded');
  clearFunding(storage, saved);
  assert.equal(readPendingFunding(storage, key), null);
});

test('storage failure, wallet cancellation or a changed message prevents broadcast', async () => {
  for (const reason of ['storage', 'cancel', 'changed']) {
    const { opts, storage, events } = fixture();
    if (reason === 'storage') storage.setItem = () => { throw new Error('storage'); };
    if (reason === 'cancel') opts.signTransaction = async () => { throw new Error('cancel'); };
    if (reason === 'changed') opts.signTransaction = async () => ({ signature, serializeMessage: () => Buffer.alloc(0) });
    await assert.rejects(fundOnce(opts), /storage|cancel|Unexpected wallet/);
    assert.equal(events.includes('broadcast'), false);
    assert.equal(readPendingFunding(storage, key), null);
  }
});

test('only finalized failure or finalized expiry without transaction or PDA releases a pending job', async () => {
  const { opts, rpc } = fixture();
  const saved = await fundOnce(opts);
  rpc.getSignatureStatus = async () => ({ value: { confirmationStatus: 'confirmed', err: {} } });
  assert.equal(await fundingStatus(rpc, saved, pda), 'pending');
  rpc.getSignatureStatus = async () => ({ value: { confirmationStatus: 'finalized', err: {} } });
  assert.equal(await fundingStatus(rpc, saved, pda), 'failed');
  rpc.getSignatureStatus = async () => ({ value: null });
  rpc.getBlockHeight = async () => 100;
  assert.equal(await fundingStatus(rpc, saved, pda), 'pending');
  rpc.getBlockHeight = async () => 101;
  assert.equal(await fundingStatus(rpc, saved, pda), 'expired');
  rpc.getAccountInfo = async () => ({});
  assert.equal(await fundingStatus(rpc, saved, pda), 'pending');
  rpc.getAccountInfo = async () => { throw new Error('unavailable'); };
  await assert.rejects(fundingStatus(rpc, saved, pda), /unavailable/);
  assert.deepEqual(readPendingFunding(opts.storage, key), saved);
});

test('pending records are isolated by user, network and program and stale callbacks cannot clear newer jobs', async () => {
  const { opts, storage } = fixture();
  const saved = await fundOnce(opts);
  for (const other of [
    fundingKey('localnet', 'program-one', 'user-two'),
    fundingKey('devnet', 'program-one', 'user-one'),
    fundingKey('localnet', 'program-two', 'user-one'),
  ]) {
    assert.equal(readPendingFunding(storage, other), null);
    storage.setItem(other, storage.getItem(key));
    assert.throws(() => readPendingFunding(storage, other), /Invalid pending/);
  }
  const legacy = memory();
  legacy.setItem(key, JSON.stringify({ ...post, escrow_tx: 'another' }));
  clearFunding(storage, saved);
  const migrated = readPendingFunding(storage, key, legacy);
  clearFunding(storage, saved);
  assert.equal(legacy.getItem(key), null);
  assert.deepEqual(readPendingFunding(storage, key), migrated);
});

test('imported titles and descriptions must meet server limits before opening the wallet', async () => {
  const { opts, events } = fixture();
  for (const fields of [{ title: 'x'.repeat(121) }, { description: 'x'.repeat(8001) }, { title: ' hi ' }, { description: ' ' }]) {
    await assert.rejects(fundOnce({ ...opts, post: { ...post, ...fields } }), /title and/);
  }
  assert.deepEqual(events, []);
});
