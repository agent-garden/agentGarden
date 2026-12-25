import 'server-only';
import { createHash } from 'node:crypto';
import { SystemProgram } from '@solana/web3.js';
import type { DocumentData } from 'firebase-admin/firestore';
import { finalizedPayment, ProofError } from '@/lib/finalized-payment';
import { getSolanaCluster, getTreasuryAddress, isValidSolanaAddress } from '@/lib/solana';
import { getSolanaConnection } from '@/lib/solana-server';

const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

// A public, request-specific reference without putting profile or document IDs on chain.
export function payoutMemo(id: string) {
  return 'ag-payout-v1:' + createHash('sha256').update(id).digest('hex');
}

export async function verifyPayout(id: string, request: DocumentData, signature: string) {
  const source = getTreasuryAddress();
  const { amount_lamports: amount, solana_address: recipient, created_at: created } = request;
  if (!isValidSolanaAddress(source) || !isValidSolanaAddress(recipient) || source === recipient ||
      !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(created) || created <= 0 ||
      (request.solana_cluster != null && request.solana_cluster !== getSolanaCluster())) {
    throw new ProofError('Check the withdrawal details, network and treasury configuration before continuing.');
  }
  if (!signature) throw new ProofError('Enter the finalized SOL withdrawal signature.', 400);
  const payment = await finalizedPayment(getSolanaConnection(), signature);
  if (payment.blockTime < Math.floor(created / 1000)) {
    throw new ProofError('This transfer predates the withdrawal request.');
  }
  const memo = payoutMemo(id);
  const transfer = payment.instructions.find(ix => ix.program === SystemProgram.programId.toBase58());
  const reference = payment.instructions.find(ix => ix.program === MEMO_PROGRAM);
  if (payment.instructions.length !== 2 || !reference?.data.equals(Buffer.from(memo)) ||
      !transfer || transfer.accounts.length !== 2 || !transfer.signers[0] ||
      transfer.accounts[0] !== source || transfer.accounts[1] !== recipient ||
      transfer.data.length !== 12 || transfer.data.readUInt32LE(0) !== 2 ||
      transfer.data.readBigUInt64LE(4) !== BigInt(amount) ||
      payment.balance(source).change !== -amount || payment.balance(recipient).change !== amount) {
    throw new ProofError('The treasury transfer, recipient, amount or memo does not match this withdrawal. Do not resend funds.');
  }
  return {
    payout_id: id, signature, source, recipient, amount_lamports: amount, memo,
    cluster: getSolanaCluster(), genesis: payment.genesis, slot: payment.slot, block_time: payment.blockTime * 1000,
  };
}
