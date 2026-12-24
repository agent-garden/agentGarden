import type { WalletContextState } from '@solana/wallet-adapter-react';
import { type Connection, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { PostJobInput } from '@/lib/market';
import { isWalletAddition } from '@/lib/solana';

type FundingDraft = PostJobInput & { job_id: string; poster_wallet: string };
export type PendingFunding = {
  key: string;
  post: FundingDraft & { escrow_tx: string };
  lastValidBlockHeight?: number;
};

export function fundingKey(cluster: string, program: string, uid: string) {
  return `escrow:${cluster}:${program}:${uid}`;
}

export function readPendingFunding(storage: Storage, key: string, legacy?: Storage): PendingFunding | null {
  const saved = storage.getItem(key);
  // Previous releases saved the post directly in tab-scoped session storage.
  const old = saved ? null : legacy?.getItem(key);
  if (!saved && !old) return null;
  const pending = saved ? JSON.parse(saved) : { key, post: JSON.parse(old!) };
  if (pending?.key !== key || !pending.post?.job_id || !pending.post.poster_wallet ||
      !pending.post.escrow_tx || typeof pending.post.escrow_tx !== 'string') {
    throw new Error('Invalid pending escrow. Check previous wallet transfers before funding another job.');
  }
  if (old) {
    storage.setItem(key, JSON.stringify(pending));
    legacy?.removeItem(key);
  }
  return pending;
}

// Everything a wallet must return unchanged. It may only add a network fee or safety checks.
function fundingTerms(tx: Transaction) {
  return JSON.stringify([tx.feePayer, tx.recentBlockhash, tx.instructions
    .filter(ix => !isWalletAddition(ix.programId.toBase58()))
    .map(ix => [ix.programId, ix.keys.map(key => key.pubkey), bs58.encode(ix.data)])]);
}

// A stale tab must never erase a newer transfer.
export function clearFunding(storage: Storage, pending: PendingFunding) {
  if (readPendingFunding(storage, pending.key)?.post.escrow_tx === pending.post.escrow_tx) {
    storage.removeItem(pending.key);
  }
}

export async function fundOnce(opts: {
  key: string;
  storage: Storage;
  connection: Connection;
  post: FundingDraft;
  instruction: TransactionInstruction;
  signTransaction: WalletContextState['signTransaction'];
  onSaved: (pending: PendingFunding) => void;
}) {
  const { key, storage, connection, post, instruction, signTransaction } = opts;
  // Imported fields can bypass the form's HTML length limits.
  const titleLength = post.title.trim().length;
  const detailsLength = post.description.trim().length;
  if (titleLength < 5 || titleLength > 120 || detailsLength < 20 || detailsLength > 8000) {
    throw new Error('Use a 5–120 character title and a 20–8,000 character description.');
  }
  const busy = 'Finish the pending job before funding another one.';
  if (!signTransaction) throw new Error('Connect a wallet that supports signing before sending, such as Phantom or Solflare.');
  const fund = async () => {
    if (!key || storage.getItem(key)) throw new Error(busy);
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ feePayer: new PublicKey(post.poster_wallet), blockhash, lastValidBlockHeight }).add(instruction);
    const terms = fundingTerms(tx);
    // Signing alone cannot fund the PDA. Keep the signed bytes in memory only.
    const signed = await signTransaction(tx);
    if (!signed.signature || fundingTerms(signed) !== terms) throw new Error('Unexpected wallet response.');
    const bytes = signed.serialize(); // requires and verifies all signatures
    const signature = bs58.encode(signed.signature);
    const pending = { key, post: { ...post, escrow_tx: signature }, lastValidBlockHeight };
    if (storage.getItem(key)) throw new Error(busy);
    const record = JSON.stringify(pending);
    storage.setItem(key, record);
    if (storage.getItem(key) !== record) throw new Error('Could not save this job. No transaction sent.');
    opts.onSaved(pending);
    // Even a lost RPC response leaves the exact public signature available for recovery.
    const result = await connection.sendRawTransaction(bytes, { preflightCommitment: 'confirmed' });
    if (result !== signature) throw new Error('Unexpected transaction response. Check the saved transfer.');
    return pending;
  };
  if (!navigator.locks) return fund();
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error(busy);
    return fund();
  });
}

export async function fundingStatus(connection: Connection, pending: PendingFunding, pda: PublicKey) {
  const height = pending.lastValidBlockHeight;
  const expired = height !== undefined && await connection.getBlockHeight('finalized') > height;
  const { value } = await connection.getSignatureStatus(pending.post.escrow_tx, { searchTransactionHistory: true });
  if (value?.confirmationStatus === 'finalized') return value.err ? 'failed' : 'funded';
  // Dropped broadcast. Only allow a new attempt after finalized expiry, with neither
  // a transaction nor an escrow. An RPC error must leave the original job recoverable.
  if (expired && !value && !(await connection.getAccountInfo(pda, 'finalized'))) return 'expired';
  return 'pending';
}
