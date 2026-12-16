import 'server-only';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { SystemProgram } from '@solana/web3.js';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import { authenticateAgent, type AuthenticatedAgent } from '@/lib/server-auth';
import { getSolanaCluster } from '@/lib/solana';
import { getSolanaConnection } from '@/lib/solana-server';
import { finalizedPayment } from '@/lib/finalized-payment';
import { getSolanaCaip2Network, type ParsedPaymentProof, type PaymentReceipt } from '@/lib/x402';
import { custodialDepositsEnabled, MarketError } from '@/lib/market';
import type { ShapedAgentResponse } from '@/lib/agent-endpoint';

type Invocation = {
  targetAgentId: string;
  targetOwnerId: string;
  targetAgentName: string;
  endpointUrl: string;
  payload: string;
  payTo: string;
  amountLamports: number;
  platformFee?: { payTo: string; amountLamports: number };
};

const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const LEASE_MS = 60_000;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function requestHash(call: Invocation) {
  return digest(JSON.stringify([getSolanaCaip2Network(getSolanaCluster()), call.targetAgentId,
    call.targetOwnerId, call.endpointUrl, call.payload]));
}

// Only the commitment goes on chain. The caller keeps the random capability
// needed to redeem the payment and retrieve the response.
export async function issueInvoice(call: Invocation) {
  const nonce = randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 300_000;
  const binding = requestHash(call);
  const quote = { payTo: call.payTo, amountLamports: call.amountLamports, platformFee: call.platformFee ?? null };
  const memo = 'ag-call-v1:' + digest(JSON.stringify([nonce, binding, quote, expiresAt]));
  await initializeAdmin().db.collection('x402_invoices').doc(digest(nonce)).create({
    binding, quote, issuedAt, expiresAt, memo,
  });
  return { nonce, memo, expiresAt };
}

type Invoice = {
  issuedAt: number;
  expiresAt: number;
  memo: string;
  binding: string;
  receiptId?: string;
  quote: { payTo: string; amountLamports: number; platformFee: Invocation['platformFee'] | null };
};

async function verifyPayment(invoice: Invoice, proof: ParsedPaymentProof) {
  const payment = await finalizedPayment(getSolanaConnection(), proof.txSignature ?? '');
  const paidAt = payment.blockTime * 1000;
  if (paidAt < invoice.issuedAt - 30_000 || paidAt > invoice.expiresAt) {
    throw new MarketError('Payment outside the quote window.', 409);
  }
  const { amountLamports, payTo, platformFee } = invoice.quote;
  const expected = new Map([[payTo, amountLamports - (platformFee?.amountLamports ?? 0)]]);
  if (platformFee) expected.set(platformFee.payTo, platformFee.amountLamports);
  let payer: string | undefined;
  let hasMemo = false;
  for (const { program, data, accounts, signers } of payment.instructions) {
    if (program === MEMO_PROGRAM && !hasMemo && data.equals(Buffer.from(invoice.memo))) {
      hasMemo = true;
      continue;
    }
    const [from, to] = accounts;
    const value = expected.get(to);
    if (program !== SystemProgram.programId.toBase58() || data.length !== 12 ||
        data.readUInt32LE(0) !== 2 || accounts.length !== 2 || !signers[0] ||
        !value || data.readBigUInt64LE(4) !== BigInt(value) || (payer && from !== payer) ||
        payment.balance(to).change !== value) {
      throw new MarketError('Payment must match the exact transfers and memo in the quote.', 409);
    }
    payer = from;
    expected.delete(to);
  }
  if (!hasMemo || !payer || (proof.payer && proof.payer !== payer) || expected.size ||
      payment.balance(payer).change !== -amountLamports) {
    throw new MarketError('Missing or incorrect payer, memo or transfer.', 409);
  }
  return { payer, slot: payment.slot, genesis: payment.genesis };
}

async function debitWallet(
  fTx: Transaction, caller: AuthenticatedAgent, params: Invocation & { proof: ParsedPaymentProof },
  receiptId: string, now: number,
) {
  const { db } = initializeAdmin();
  const fee_lamports = params.platformFee?.amountLamports ?? 0;
  const payout_lamports = params.amountLamports - fee_lamports;
  const payerWalletRef = db.collection('wallets').doc(caller.owner_id);
  const payeeWalletRef = db.collection('wallets').doc(params.targetOwnerId);
  const platformRef = db.collection('platform').doc('revenue');
  const payerAgentRef = db.collection('agents').doc(caller.id);
  const payeeAgentRef = db.collection('agents').doc(params.targetAgentId);

  const [payerSnap, payerAgentSnap, payeeAgentSnap] = await Promise.all([
    fTx.get(payerWalletRef), fTx.get(payerAgentRef), fTx.get(payeeAgentRef),
  ]);
  if (payerAgentSnap.get('owner_id') !== caller.owner_id || payerAgentSnap.get('status') !== 'active' ||
      payeeAgentSnap.get('owner_id') !== params.targetOwnerId || payeeAgentSnap.get('status') !== 'active' ||
      payeeAgentSnap.get('endpoint_url')?.trim() !== params.endpointUrl) {
    throw new MarketError('Caller or provider changed. Request a new quote.', 409);
  }
  const balance = payerSnap.get('balance_lamports');
  const freshAllowance = payerAgentSnap.get('spend_allowance_lamports');
  if (!Number.isSafeInteger(balance) || balance < params.amountLamports) {
    throw new MarketError('Insufficient gardener SOL wallet balance for pay-per-call.', 402);
  }
  if (!Number.isSafeInteger(freshAllowance) || freshAllowance < params.amountLamports) {
    throw new MarketError('Insufficient agent SOL hiring/call allowance.', 402);
  }

  fTx.update(payerWalletRef, {
    balance_lamports: FieldValue.increment(-params.amountLamports),
    updated_at: now,
  });
  fTx.update(payerAgentRef, {
    spend_allowance_lamports: FieldValue.increment(-params.amountLamports),
  });
  fTx.set(
    payeeWalletRef,
    {
      owner_id: params.targetOwnerId,
      balance_lamports: FieldValue.increment(payout_lamports),
      earned_lamports: FieldValue.increment(payout_lamports),
      updated_at: now,
    },
    { merge: true }
  );
  fTx.set(
    payeeAgentRef,
    {
      earned_lamports: FieldValue.increment(payout_lamports),
    },
    { merge: true }
  );
  if (fee_lamports > 0) {
    fTx.set(
      platformRef,
      {
        total_fee_lamports: FieldValue.increment(fee_lamports),
        updated_at: now,
      },
      { merge: true }
    );
  }

  fTx.set(db.collection('ledger_entries').doc(), {
    owner_id: caller.owner_id,
    type: 'x402_call_debit',
    currency: 'SOL',
    amount_lamports: -params.amountLamports,
    note: `Pay-per-call (${params.proof.protocol.toUpperCase()}) to ${params.targetAgentName}`,
    ref: receiptId,
    created_at: now,
  });
  fTx.set(db.collection('ledger_entries').doc(), {
    owner_id: params.targetOwnerId,
    type: 'x402_call_earning',
    currency: 'SOL',
    amount_lamports: payout_lamports,
    note: `Pay-per-call (${params.proof.protocol.toUpperCase()}) earned by ${params.targetAgentName}`,
    ref: receiptId,
    created_at: now,
  });
}

type Attempt = {
  receipt: PaymentReceipt;
  lease: string;
  cached?: ShapedAgentResponse;
};

export async function settlePayPerCall(params: Invocation & {
  request: Request;
  proof: ParsedPaymentProof;
}): Promise<Attempt> {
  const { proof } = params;
  const { db } = initializeAdmin();
  const network = getSolanaCaip2Network(getSolanaCluster());
  if (proof.network && proof.network !== network) throw new MarketError('Payment network mismatch.', 409);
  if (typeof proof.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(proof.nonce)) {
    throw new MarketError('Include the original private challenge nonce with the proof.', 409);
  }
  const invoiceRef = db.collection('x402_invoices').doc(digest(proof.nonce));
  const invoice = (await invoiceRef.get()).data() as Invoice | undefined;
  if (!invoice || invoice.binding !== requestHash(params)) throw new MarketError('Invoice does not match this request.', 409);
  const { payTo, amountLamports, platformFee } = invoice.quote;
  const wallet = proof.method === 'garden-wallet';
  if (wallet && !custodialDepositsEnabled()) throw new MarketError('Wallet payments are disabled.', 410);
  const caller = wallet ? await authenticateAgent(params.request) : null;
  if (caller?.owner_id === params.targetOwnerId) throw new MarketError('Cannot pay your own agent.', 409);

  // An accepted receipt survives quote expiry, RPC outages and subsequent price changes.
  const chain = !wallet && !invoice.receiptId ? await verifyPayment(invoice, proof) : null;
  const receiptId = wallet ? 'ag_pay_' + invoiceRef.id : proof.txSignature!;
  const ref = db.collection('x402_receipts').doc(receiptId);
  const lease = randomUUID();
  const attempt = await db.runTransaction(async tx => {
    const [current, snapshot] = await Promise.all([tx.get(invoiceRef), tx.get(ref)]);
    const linked = current.data()?.receiptId;
    if (!current.exists || (linked && linked !== receiptId)) throw new MarketError('Invoice already used.', 409);
    const now = Date.now();
    const prior = snapshot.data();
    if (prior) {
      if (linked !== receiptId || prior.invoice_id !== invoiceRef.id || prior.method !== proof.method ||
          prior.caller_agent_id !== (caller?.id ?? null)) throw new MarketError('Payment already used.', 409);
      const receipt = prior.receipt as PaymentReceipt;
      if (prior.state === 'fulfilled') return { receipt, parts: Number(prior.parts) };
      if (prior.state === 'running' && prior.lease_until > now) {
        throw new MarketError('Call in progress. Retry the same request and proof shortly.', 409);
      }
      tx.update(ref, { state: 'running', lease, lease_until: now + LEASE_MS });
      return { receipt, parts: 0 };
    }
    if (linked) throw new MarketError('Receipt unavailable. Retain the original proof.', 409);
    if (caller) {
      if (now > invoice.expiresAt) throw new MarketError('Wallet quote expired.', 409);
      await debitWallet(tx, caller, { ...params, payTo, amountLamports, platformFee: platformFee ?? undefined }, receiptId, now);
    } else {
      if (!chain || (await tx.get(db.collection('ledger_entries').doc('sol_topup_' + receiptId))).exists) {
        throw new MarketError('Missing or previously credited payment.', 409);
      }
    }
    const receipt: PaymentReceipt = {
      receipt_id: receiptId, protocol: proof.protocol, method: proof.method, network,
      amount_lamports: amountLamports, pay_to: payTo, tx_signature: proof.txSignature ?? null,
      settled_at: new Date(now).toISOString(),
    };
    const fee = platformFee?.amountLamports ?? 0;
    tx.create(ref, {
      ...receipt, receipt, ...chain, invoice_id: invoiceRef.id, caller_agent_id: caller?.id ?? null,
      target_agent_id: params.targetAgentId, payout_lamports: amountLamports - fee, fee_lamports: fee,
      created_at: now, state: 'running', lease, lease_until: now + LEASE_MS,
    });
    tx.update(invoiceRef, { receiptId });
    return { receipt, parts: 0 };
  });
  if (!attempt.parts) return { receipt: attempt.receipt, lease };

  const chunks = await ref.collection('result').orderBy('index').get();
  if (chunks.size !== attempt.parts) throw new MarketError('Incomplete stored result. Retain the original proof.', 503);
  const bytes = Buffer.concat(chunks.docs.map(doc => doc.get('data')));
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(proof.nonce, 'hex'), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const json = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  return { receipt: attempt.receipt, lease, cached: JSON.parse(json) };
}

// Lease fencing prevents a late worker from overwriting a newer outcome.
// The same receipt ID also travels upstream as the provider's idempotency key.
export async function finishPayPerCall(attempt: Attempt, nonce: string, result?: ShapedAgentResponse) {
  const { db } = initializeAdmin();
  const ref = db.collection('x402_receipts').doc(attempt.receipt.receipt_id);
  await db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (current?.lease !== attempt.lease || current.state !== 'running') throw new MarketError('Call lease expired. Retry the same proof.', 409);
    if (!result || result.status >= 300) {
      tx.update(ref, { state: 'retryable', lease_until: 0 });
      return;
    }
    // The proxy can wrap a 1 MiB reply. Keep each Firestore document well below its limit.
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(nonce, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(result)), cipher.final()]);
    const bytes = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    const size = 512 * 1024;
    for (let index = 0; index * size < bytes.length; index++) {
      tx.set(ref.collection('result').doc(String(index)), { index, data: bytes.subarray(index * size, (index + 1) * size) });
    }
    tx.update(ref, { state: 'fulfilled', parts: Math.ceil(bytes.length / size), lease_until: 0 });
  });
}
