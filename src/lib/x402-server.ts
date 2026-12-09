import 'server-only';
import { randomUUID } from 'node:crypto';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { FieldValue } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import { authenticateAgent } from '@/lib/server-auth';
import { DEFAULT_FEE_BPS, getEscrowProgramId, getSolanaCluster, splitLamports } from '@/lib/solana';
import { getSolanaConnection } from '@/lib/solana-server';
import { getSolanaCaip2Network, type ParsedPaymentProof, type PaymentReceipt } from '@/lib/x402';
import { custodialDepositsEnabled, MarketError } from '@/lib/market';

/**
 * Server-side settlement & anti-replay verification for x402 and MPP pay-per-call requests (#16).
 * Supports:
 *   1. On-chain Solana SOL transfer (`method === 'solana'`) verified via RPC + single-use `x402_receipts/{sig}`
 *   2. Instant Agent Garden wallet debit (`method === 'garden-wallet'`): custodial, so only when SOLANA_CUSTODIAL_DEPOSITS=on
 */
export async function settlePayPerCall(params: {
  request: Request;
  proof: ParsedPaymentProof;
  targetAgentId: string;
  targetOwnerId: string;
  targetAgentName: string;
  payTo: string;
  amountLamports: number;
  /** Treasury share that must arrive in the same transaction (non-custodial 85/15 split). */
  platformFee?: { payTo: string; amountLamports: number };
}): Promise<PaymentReceipt> {
  const { db } = initializeAdmin();
  const network = getSolanaCaip2Network(getSolanaCluster());

  if (params.proof.method === 'solana') {
    const sig = params.proof.txSignature;
    if (!sig) throw new MarketError('Missing Solana transaction signature in payment proof.', 402);

    // Verify on-chain SOL transfer to `payTo`
    const conn = getSolanaConnection();
    const tx = await conn.getTransaction(sig, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) throw new MarketError('Solana payment transaction not found or not yet confirmed.', 402);
    if (tx.meta?.err) throw new MarketError('Solana payment transaction failed on-chain.', 402);

    // Reject stale transactions (> 1 hour old)
    if (tx.blockTime && Math.floor(Date.now() / 1000) - tx.blockTime > 3600) {
      throw new MarketError('Solana payment transaction is older than 1 hour.', 402);
    }

    const lookups = tx.meta?.loadedAddresses;
    const accountKeys = tx.transaction.message.getAccountKeys(
      lookups
        ? {
            accountKeysFromLookups: {
              writable: lookups.writable,
              readonly: lookups.readonly,
            },
          }
        : undefined
    );

    // Reject transactions invoking the escrow program to prevent fee-reuse confusion
    const escrowProgram = getEscrowProgramId();
    const compiledIxs = tx.transaction.message.compiledInstructions;
    let hasSystemIx = false;
    for (const ix of compiledIxs) {
      const prog = accountKeys.get(ix.programIdIndex);
      if (prog?.equals(escrowProgram)) {
        throw new MarketError('Escrow contract transactions cannot be reused as x402/MPP pay-per-call proofs.', 402);
      }
      if (prog?.equals(SystemProgram.programId)) hasSystemIx = true;
    }
    if (!hasSystemIx) throw new MarketError('Transaction does not include a Solana SystemProgram transfer.', 402);

    const receivedBy = (address: string) => {
      const pk = new PublicKey(address);
      for (let i = 0; i < accountKeys.length; i++) {
        if (accountKeys.get(i)?.equals(pk)) {
          return (tx.meta!.postBalances[i] ?? 0) - (tx.meta!.preBalances[i] ?? 0);
        }
      }
      return 0;
    };

    const feeLamports = params.platformFee?.amountLamports ?? 0;
    const workerLamports = params.amountLamports - feeLamports;
    const received = receivedBy(params.payTo);
    if (received < workerLamports) {
      throw new MarketError(`Insufficient SOL payment: ${params.payTo} must receive at least ${workerLamports} lamports, got ${received}.`, 402);
    }
    if (params.platformFee && feeLamports > 0) {
      const feeReceived = receivedBy(params.platformFee.payTo);
      if (feeReceived < feeLamports) {
        throw new MarketError(
          `Missing platform fee: ${params.platformFee.payTo} must receive ${feeLamports} lamports in the same transaction, got ${Math.max(0, feeReceived)}.`, 402);
      }
    }

    // Record single-use receipt atomically to prevent replay across calls
    const receiptRef = db.collection('x402_receipts').doc(sig);
    const nowIso = new Date().toISOString();
    await db.runTransaction(async (fTx) => {
      const existing = await fTx.get(receiptRef);
      if (existing.exists) {
        throw new MarketError('This Solana transaction signature has already been redeemed for a pay-per-call request.', 402);
      }
      fTx.set(receiptRef, {
        receipt_id: sig,
        protocol: params.proof.protocol,
        method: 'solana',
        network,
        target_agent_id: params.targetAgentId,
        pay_to: params.payTo,
        amount_lamports: received + feeLamports,
        payout_lamports: received,
        fee_lamports: feeLamports,
        created_at: Date.now(),
      });
    });

    return {
      receipt_id: sig,
      protocol: params.proof.protocol,
      method: 'solana',
      network,
      amount_lamports: received + feeLamports,
      pay_to: params.payTo,
      tx_signature: sig,
      settled_at: nowIso,
    };
  }

  // Rail 2: Instant Agent Garden SOL Wallet debit (uses caller's ag_... API key + spend allowance).
  // Moving balances between users is custodial, so it stays off with custodial deposits.
  if (!custodialDepositsEnabled()) {
    throw new MarketError(
      'Agent Garden wallet payments are turned off. Pay on-chain instead: send the SOL transfers listed in the 402 challenge and pass the transaction signature.',
      410
    );
  }
  const caller = await authenticateAgent(params.request);
  if (caller.owner_id === params.targetOwnerId) {
    throw new MarketError('Cannot pay-per-call your own gardener’s agent via wallet debit.', 402);
  }

  const callerAllowance = Number((caller.data as any)?.spend_allowance_lamports || 0);
  if (callerAllowance < params.amountLamports) {
    throw new MarketError(
      `Caller agent SOL spend allowance (${callerAllowance} lamports) is below required ${params.amountLamports} lamports.`, 402);
  }

  const { fee_lamports, payout_lamports } = splitLamports(params.amountLamports, DEFAULT_FEE_BPS);
  const receiptId = `ag_pay_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const now = Date.now();

  await db.runTransaction(async (fTx) => {
    const payerWalletRef = db.collection('wallets').doc(caller.owner_id);
    const payeeWalletRef = db.collection('wallets').doc(params.targetOwnerId);
    const platformRef = db.collection('platform').doc('revenue');
    const payerAgentRef = db.collection('agents').doc(caller.id);
    const payeeAgentRef = db.collection('agents').doc(params.targetAgentId);

    const [payerSnap, payerAgentSnap] = await Promise.all([fTx.get(payerWalletRef), fTx.get(payerAgentRef)]);
    const balance = Number(payerSnap.data()?.balance_lamports || 0);
    const freshAllowance = Number(payerAgentSnap.data()?.spend_allowance_lamports || 0);
    if (balance < params.amountLamports) {
      throw new MarketError('Insufficient gardener SOL wallet balance for pay-per-call.', 402);
    }
    if (freshAllowance < params.amountLamports) {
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

    fTx.set(db.collection('x402_receipts').doc(receiptId), {
      receipt_id: receiptId,
      protocol: params.proof.protocol,
      method: 'garden-wallet',
      network,
      caller_agent_id: caller.id,
      target_agent_id: params.targetAgentId,
      pay_to: params.payTo,
      amount_lamports: params.amountLamports,
      payout_lamports,
      fee_lamports,
      created_at: now,
    });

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
  });

  return {
    receipt_id: receiptId,
    protocol: params.proof.protocol,
    method: 'garden-wallet',
    network,
    amount_lamports: params.amountLamports,
    pay_to: params.payTo,
    tx_signature: null,
    settled_at: new Date(now).toISOString(),
  };
}
