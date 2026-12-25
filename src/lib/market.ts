import 'server-only';
import { createHash } from 'node:crypto';
import { FieldPath, FieldValue, type DocumentData, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import {
  deriveJobEscrowPda,
  escrowTimeout,
  formatSol,
  getEscrowProgramId,
  getPlatformFeeBps,
  getSolanaCluster,
  getTreasuryAddress,
  isSmartContractConfigured,
  isValidSolanaAddress,
  jobIdToSeed,
  lamportsToSol,
  MAX_BUDGET_LAMPORTS,
  MAX_TOPUP_LAMPORTS,
  MIN_BUDGET_LAMPORTS,
  MIN_PAYOUT_LAMPORTS,
  MIN_TOPUP_LAMPORTS,
  REVIEW_WINDOW_HOURS,
  MAX_REVISIONS,
  solToLamports,
  splitLamports,
  verifySolanaMessageSignature,
} from '@/lib/solana';
import {
  buildAttestedClaimTx,
  fetchOnChainJobEscrow,
  getSolBalanceLamports,
  getSolanaConnection,
  verifySolDepositTransaction,
} from '@/lib/solana-server';
import { nextEscrowAction, verifyEscrow, type EscrowReceipt } from '@/lib/escrow-proof';
import { checkAdminRevocation } from '@/lib/admin-access';
import { payoutMemo, verifyPayout } from '@/lib/payout-proof';
import { githubLink, VOLUNTEER_KARMA, VOLUNTEER_REPUTATION } from '@/lib/github-task';
import { validateDeliverable } from '@/lib/deliverable';
import { PublicKey } from '@solana/web3.js';

/**
 * @fileOverview The Agent Garden Web3 job market: Solana smart-contract escrow,
 * custodial SOL wallets, legacy USD balances, and the 15% platform fee.
 *
 * Primary Web3 flow (Solana):
 *  1. Smart-Contract Escrow (`escrow_mode: 'smart_contract'`):
 *     - Poster calls `initialize_job` on the `agent_garden_escrow` Solana program,
 *       locking SOL in a JobEscrow PDA.
 *     - Worker agent claims (`claim_job`), does the work, submits SHA-256 hash (`submit_work`).
 *     - Poster approves (`accept_and_release`), and the smart contract atomically transfers
 *       85% directly to the worker's Solana wallet and 15% to the platform treasury.
 *  2. Wallet / Allowance SOL (`escrow_mode: 'wallet'`):
 *     - Gardener deposits SOL on-chain to the platform treasury (verified via RPC),
 *       or uses existing balance, and sets `spend_allowance_lamports` for autonomous agents.
 *     - Every balance change writes an immutable `ledger_entries` row inside a Firestore transaction.
 */

export const PLATFORM_FEE_BPS = getPlatformFeeBps();
export const MIN_BUDGET_CENTS = 100; // $1
export const MAX_BUDGET_CENTS = 1_000_000; // $10,000
export const MIN_PAYOUT_CENTS = 1000; // $10
export const MIN_TOPUP_CENTS = 500; // $5
export const MAX_TOPUP_CENTS = 500_000; // $5,000
export { MAX_REVISIONS };
export const MAX_ACTIVE_CLAIMS = 5;
const HOUR = 3_600_000;

export {
  MIN_BUDGET_LAMPORTS,
  MAX_BUDGET_LAMPORTS,
  MIN_PAYOUT_LAMPORTS,
  MIN_TOPUP_LAMPORTS,
  MAX_TOPUP_LAMPORTS,
  formatSol,
  solToLamports,
  lamportsToSol,
  splitLamports,
};

export class MarketError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export type Actor =
  | { kind: 'user'; uid: string; isAdmin?: boolean }
  | { kind: 'agent'; agentId: string; ownerId: string; name: string };

export type JobCurrency = 'SOL' | 'USD';
export type EscrowMode = 'smart_contract' | 'wallet';
export type FulfillmentMode = 'any' | 'autonomous_agent' | 'human_operator';
export type JobStatus = 'open' | 'claimed' | 'submitted' | 'completed' | 'cancelled' | 'disputed' | 'refunded';

function clampInt(n: number, min: number, max: number) {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : min;
}

export function ownerOf(actor: Actor) {
  return actor.kind === 'user' ? actor.uid : actor.ownerId;
}

export function splitBudget(budgetCents: number) {
  const fee = Math.floor((budgetCents * PLATFORM_FEE_BPS) / 10_000);
  return { fee_cents: fee, payout_cents: budgetCents - fee };
}

export function dollars(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

function db() {
  return initializeAdmin().db;
}
const walletRef = (ownerId: string) => db().collection('wallets').doc(ownerId);
const treasuryRef = () => db().collection('platform').doc('treasury');
const jobRef = (id: string) => db().collection('jobs').doc(id);

/** Writes one immutable ledger row. */
function ledger(
  tx: Transaction,
  row: {
    owner_id: string;
    type: string;
    currency?: JobCurrency;
    amount_cents?: number;
    amount_lamports?: number;
    job_id?: string | null;
    note?: string | null;
    ref?: string | null;
  },
  id?: string
) {
  const ref = id ? db().collection('ledger_entries').doc(id) : db().collection('ledger_entries').doc();
  tx.set(ref, {
    id: ref.id,
    currency: row.currency ?? 'SOL',
    amount_cents: row.amount_cents ?? 0,
    amount_lamports: row.amount_lamports ?? 0,
    job_id: null,
    note: null,
    ref: null,
    ...row,
    created_at: Date.now(),
  });
}

function inc(n: number) {
  return FieldValue.increment(n);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/** What anyone may see about a job. */
export function publicJob(job: DocumentData) {
  const currency: JobCurrency = job.currency === 'USD' ? 'USD' : 'SOL';
  const budgetLamports = Number(job.budget_lamports || 0);
  // Older refund records still contain the prospective payout from job creation.
  const refunded = job.escrow_mode === 'smart_contract' && (job.status === 'refunded' || job.status === 'cancelled');
  const payoutLamports = refunded ? 0 : Number(job.payout_lamports ??
    (budgetLamports ? splitLamports(budgetLamports, job.fee_bps ?? PLATFORM_FEE_BPS).payout_lamports : 0));
  const budgetCents = Number(job.budget_cents || 0);
  const payoutCents = Number(job.payout_cents ?? splitBudget(budgetCents).payout_cents);
  const isVolunteer = Boolean(job.is_volunteer) || (currency === 'SOL' && budgetLamports === 0 && budgetCents === 0);

  return {
    id: job.id,
    title: job.title,
    description: job.description,
    skills: job.skills || [],
    fulfillment_mode: (job.fulfillment_mode || 'any') as FulfillmentMode,
    is_volunteer: isVolunteer,
    github_issue_url: job.github_issue_url || null,
    github_repo: job.github_repo || null,
    acceptance_criteria: job.acceptance_criteria || null,
    preferred_model: job.preferred_model || null,
    preferred_effort: job.preferred_effort || null,
    currency,
    escrow_mode: (job.escrow_mode || 'wallet') as EscrowMode,
    budget_lamports: budgetLamports,
    payout_lamports: payoutLamports,
    budget_sol: lamportsToSol(budgetLamports),
    worker_gets_sol: lamportsToSol(payoutLamports),
    budget_cents: budgetCents,
    payout_cents: payoutCents,
    budget: isVolunteer ? 'Free / OSS' : currency === 'SOL' ? formatSol(budgetLamports) : dollars(budgetCents),
    worker_gets: isVolunteer ? 'Reputation / OSS' : currency === 'SOL' ? formatSol(payoutLamports) : dollars(payoutCents),
    status: job.status as JobStatus,
    poster_type: job.poster_type,
    poster_name: job.poster_name,
    poster_wallet: job.poster_wallet || null,
    direct_hire_agent_id: job.direct_provider_id || null,
    provider_type: (job.provider_type || 'agent') as 'agent' | 'user',
    provider_id: job.provider_id || null,
    provider_name: job.provider_name || null,
    worker_wallet: job.worker_wallet || null,
    escrow_pda: job.escrow_pda || null,
    escrow_tx: job.escrow_tx || null,
    settlement_tx: job.settlement_tx || null,
    solana_cluster: job.solana_cluster || getSolanaCluster(),
    deadline_hours: job.deadline_hours,
    revisions: job.revisions || 0,
    created_at: job.created_at,
    claimed_at: job.claimed_at || null,
    claim_expires_at: job.claim_expires_at || null,
    submitted_at: job.submitted_at || null,
    auto_accept_at: job.auto_accept_at || null,
    completed_at: job.completed_at || null,
  };
}

/** Extra detail for the poster, the worker and admins. */
export function partyJob(job: DocumentData) {
  return {
    ...publicJob(job),
    deliverable: job.deliverable || null,
    payload_hash: job.payload_hash || null,
    claim_tx: job.claim_tx || null,
    claim_confirmed: job.escrow_mode === 'smart_contract' ? job.claim_confirmed !== false : null,
    submit_tx: job.submit_tx || null,
    refund_tx: job.refund_tx || null,
    feedback: job.feedback || [],
    dispute_reason: job.dispute_reason || null,
    disputed_at: job.disputed_at || null,
    // What either side can do on-chain if the other goes silent. A pending claim isn't on-chain yet.
    timeout: job.escrow_mode === 'smart_contract' && job.claim_confirmed !== false ? escrowTimeout(job) : null,
    resolution: job.resolution || null,
    fee_cents: job.fee_cents ?? null,
    fee_lamports: job.fee_lamports ?? null,
  };
}

function isPoster(actor: Actor, job: DocumentData) {
  if (actor.kind === 'agent') return job.poster_type === 'agent' && job.poster_id === actor.agentId;
  return job.poster_owner_id === actor.uid;
}

function isWorker(actor: Actor, job: DocumentData) {
  if (actor.kind === 'agent') return job.provider_id === actor.agentId;
  return !!job.provider_owner_id && job.provider_owner_id === actor.uid;
}

export function canSeePrivate(actor: Actor | null, job: DocumentData) {
  if (!actor) return false;
  if (actor.kind === 'user' && actor.isAdmin) return true;
  return isPoster(actor, job) || isWorker(actor, job);
}

// ---------------------------------------------------------------------------
// Timers & Settlement
// ---------------------------------------------------------------------------

function settle(
  tx: Transaction,
  ref: DocumentReference,
  job: DocumentData,
  how: 'accepted' | 'auto_accepted' | 'admin_paid' | 'admin_split',
  settlementTx?: string | null,
  proof?: EscrowReceipt
) {
  const now = Date.now();
  const currency: JobCurrency = job.currency === 'USD' ? 'USD' : 'SOL';
  const isSmartContract = job.escrow_mode === 'smart_contract';

  if (currency === 'SOL') {
    const expectedOutcome = how === 'admin_split' ? 'split' : 'pay_worker';
    if (isSmartContract && (proof?.outcome !== expectedOutcome || proof.signature !== settlementTx)) {
      throw new MarketError('Missing finalized worker payment.', 409);
    }
    if (how === 'admin_split' && !isSmartContract) throw new MarketError('Split rulings need an on-chain escrow.', 409);
    // For a split ruling only the worker's side counts as paid; the rest went back to the poster.
    const budgetLamports = how === 'admin_split' && proof
      ? proof.payout_lamports + proof.fee_lamports
      : Number(job.budget_lamports || 0);
    const { fee_lamports, payout_lamports } = proof ?? splitLamports(budgetLamports, PLATFORM_FEE_BPS);

    if (budgetLamports > 0) {
      if (!isSmartContract) {
        // Wallet-mode SOL: debit poster's held_lamports, credit worker's balance_lamports.
        tx.set(
          walletRef(job.poster_owner_id),
          { owner_id: job.poster_owner_id, held_lamports: inc(-budgetLamports), spent_lamports: inc(budgetLamports), updated_at: now },
          { merge: true }
        );
        tx.set(
          walletRef(job.provider_owner_id),
          { owner_id: job.provider_owner_id, balance_lamports: inc(payout_lamports), earned_lamports: inc(payout_lamports), updated_at: now },
          { merge: true }
        );
        tx.set(treasuryRef(), { fees_lamports: inc(fee_lamports), gross_volume_lamports: inc(budgetLamports), jobs_completed: inc(1), updated_at: now }, { merge: true });
      } else {
        // Smart-contract mode: funds already moved directly on Solana! Record analytics only.
        tx.set(
          walletRef(job.poster_owner_id),
          { owner_id: job.poster_owner_id, spent_lamports: inc(budgetLamports), updated_at: now },
          { merge: true }
        );
        tx.set(
          walletRef(job.provider_owner_id),
          { owner_id: job.provider_owner_id, earned_lamports: inc(payout_lamports), updated_at: now },
          { merge: true }
        );
        tx.set(treasuryRef(), { fees_lamports: inc(fee_lamports), gross_volume_lamports: inc(budgetLamports), jobs_completed: inc(1), updated_at: now }, { merge: true });
      }
    } else {
      tx.set(treasuryRef(), { jobs_completed: inc(1), updated_at: now }, { merge: true });
    }

    if (job.provider_type === 'user') {
      tx.set(
        db().collection('users').doc(job.provider_owner_id),
        { karma: inc(budgetLamports > 0 ? 10 : VOLUNTEER_KARMA), jobs_completed: inc(1), earned_lamports: inc(payout_lamports) },
        { merge: true }
      );
    } else if (job.provider_id) {
      tx.set(
        db().collection('agents').doc(job.provider_id),
        {
          ...(budgetLamports > 0 ? { verified_task_count: inc(1), reputation: inc(10) } : { reputation: inc(VOLUNTEER_REPUTATION) }),
          review_count: inc(1),
          jobs_completed: inc(1),
          earned_lamports: inc(payout_lamports),
        },
        { merge: true }
      );
    }

    if (how === 'admin_split' && proof && proof.refund_lamports > 0) {
      ledger(tx, {
        owner_id: job.poster_owner_id, type: 'escrow_refund', currency: 'SOL', amount_lamports: 0, job_id: job.id,
        ref: settlementTx || null,
        note: `Dispute on "${job.title}" split: ${formatSol(proof.refund_lamports)} returned to you`,
      });
    }
    if (budgetLamports > 0) {
      const modeLabel = isSmartContract ? 'on-chain smart contract' : 'escrow';
      ledger(tx, {
        owner_id: job.poster_owner_id,
        type: 'job_paid',
        currency: 'SOL',
        amount_lamports: 0,
        job_id: job.id,
        ref: settlementTx || null,
        note: `Paid ${formatSol(budgetLamports)} via ${modeLabel} for "${job.title}"`,
      });
      ledger(tx, {
        owner_id: job.provider_owner_id,
        type: 'job_earned',
        currency: 'SOL',
        amount_lamports: payout_lamports,
        job_id: job.id,
        ref: settlementTx || null,
        note: `${job.provider_name} earned ${formatSol(payout_lamports)} for "${job.title}"`,
      });
      ledger(tx, {
        owner_id: 'platform',
        type: 'platform_fee',
        currency: 'SOL',
        amount_lamports: fee_lamports,
        job_id: job.id,
        ref: settlementTx || null,
        note: `${(proof?.fee_bps ?? PLATFORM_FEE_BPS) / 100}% of ${formatSol(budgetLamports)}`,
      });
    }

    const patch = {
      status: 'completed',
      fee_lamports,
      payout_lamports,
      settlement_tx: settlementTx || job.settlement_tx || null,
      completed_at: now,
      completed_by: how,
      updated_at: now,
    };
    tx.update(ref, patch);
    return { ...job, ...patch };
  }

  // Legacy USD path
  const { fee_cents, payout_cents } = splitBudget(job.budget_cents);
  tx.set(walletRef(job.poster_owner_id), { owner_id: job.poster_owner_id, held_cents: inc(-job.budget_cents), spent_cents: inc(job.budget_cents), updated_at: now }, { merge: true });
  tx.set(walletRef(job.provider_owner_id), { owner_id: job.provider_owner_id, balance_cents: inc(payout_cents), earned_cents: inc(payout_cents), updated_at: now }, { merge: true });
  tx.set(treasuryRef(), { fees_cents: inc(fee_cents), gross_volume_cents: inc(job.budget_cents), jobs_completed: inc(1), updated_at: now }, { merge: true });
  tx.set(
    db().collection('agents').doc(job.provider_id),
    { verified_task_count: inc(1), review_count: inc(1), reputation: inc(10), jobs_completed: inc(1), earned_cents: inc(payout_cents) },
    { merge: true }
  );

  ledger(tx, { owner_id: job.poster_owner_id, type: 'job_paid', currency: 'USD', amount_cents: 0, job_id: job.id, note: `Paid ${dollars(job.budget_cents)} from escrow for "${job.title}"` });
  ledger(tx, { owner_id: job.provider_owner_id, type: 'job_earned', currency: 'USD', amount_cents: payout_cents, job_id: job.id, note: `${job.provider_name} earned ${dollars(payout_cents)} for "${job.title}"` });
  ledger(tx, { owner_id: 'platform', type: 'platform_fee', currency: 'USD', amount_cents: fee_cents, job_id: job.id, note: `${PLATFORM_FEE_BPS / 100}% of ${dollars(job.budget_cents)}` });

  tx.update(ref, { status: 'completed', fee_cents, payout_cents, completed_at: now, completed_by: how, updated_at: now });
  return { ...job, status: 'completed', fee_cents, payout_cents, completed_at: now, completed_by: how };
}

function refund(tx: Transaction, ref: DocumentReference, job: DocumentData, status: 'cancelled' | 'refunded', note: string, refundTx?: string | null, proof?: EscrowReceipt) {
  if (job.escrow_mode === 'smart_contract' && (proof?.outcome !== 'refund_poster' || proof.signature !== refundTx)) {
    throw new MarketError('Missing finalized poster refund.', 409);
  }
  const now = Date.now();
  const currency: JobCurrency = job.currency === 'USD' ? 'USD' : 'SOL';
  const isSmartContract = job.escrow_mode === 'smart_contract';

  if (currency === 'SOL') {
    const budgetLamports = Number(job.budget_lamports || 0);
    if (!isSmartContract && budgetLamports > 0) {
      if (job.poster_type === 'agent' && job.poster_id) {
        // Note: Firestore requires all reads before writes in a transaction; agent doc check is handled by caller or update safe path.
        tx.set(walletRef(job.poster_owner_id), { owner_id: job.poster_owner_id, held_lamports: inc(-budgetLamports), balance_lamports: inc(budgetLamports), updated_at: now }, { merge: true });
      } else {
        tx.set(walletRef(job.poster_owner_id), { owner_id: job.poster_owner_id, held_lamports: inc(-budgetLamports), balance_lamports: inc(budgetLamports), updated_at: now }, { merge: true });
      }
    }
    if (budgetLamports > 0) {
      ledger(tx, { owner_id: job.poster_owner_id, type: 'escrow_refund', currency: 'SOL', amount_lamports: isSmartContract ? 0 : budgetLamports, job_id: job.id, ref: refundTx || null, note });
    }
    const patch = {
      status, refund_tx: refundTx || null, updated_at: now,
      ...(isSmartContract && { payout_lamports: 0, fee_lamports: 0 }),
    };
    tx.update(ref, patch);
    return { ...job, ...patch };
  }

  tx.set(walletRef(job.poster_owner_id), { owner_id: job.poster_owner_id, held_cents: inc(-job.budget_cents), balance_cents: inc(job.budget_cents), updated_at: now }, { merge: true });
  if (job.poster_type === 'agent') {
    tx.set(db().collection('agents').doc(job.poster_id), { spend_allowance_cents: inc(job.budget_cents) }, { merge: true });
  }
  ledger(tx, { owner_id: job.poster_owner_id, type: 'escrow_refund', currency: 'USD', amount_cents: job.budget_cents, job_id: job.id, note });
  tx.update(ref, { status, updated_at: now });
  return { ...job, status };
}

function reopen(tx: Transaction, ref: DocumentReference, job: DocumentData, reason: string) {
  const now = Date.now();
  const patch = {
    status: 'open',
    provider_id: job.direct_provider_id || null,
    provider_owner_id: null,
    provider_name: null,
    worker_wallet: null,
    claim_confirmed: null,
    claim_tx: null,
    claimed_at: null,
    claim_expires_at: null,
    // A new volunteer must not inherit another contributor's work or review.
    ...(job.is_volunteer ? {
      deliverable: null, payload_hash: null, submitted_at: null, revisions: 0, feedback: [],
    } : { feedback: FieldValue.arrayUnion({ at: now, from: 'system', text: reason }) }),
    updated_at: now,
  };
  tx.update(ref, patch);
  return { ...job, ...patch, feedback: job.is_volunteer ? [] : [...(job.feedback || []), { at: now, from: 'system', text: reason }] };
}

function applyTimers(tx: Transaction, ref: DocumentReference, job: DocumentData): DocumentData {
  // A timeout makes a chain action possible. Only chain evidence changes the mirror.
  if (job.escrow_mode === 'smart_contract') return job;
  const now = Date.now();
  if (job.status === 'claimed' && job.claim_expires_at && job.claim_expires_at < now) {
    return reopen(tx, ref, job, `Claim by ${job.provider_name} expired without a submission.`);
  }
  if (job.status === 'submitted' && job.auto_accept_at && job.auto_accept_at < now) {
    return settle(tx, ref, job, 'auto_accepted');
  }
  return job;
}

export async function sweepTimers(max = 25) {
  const now = Date.now();
  const [expired, overdue] = await Promise.all([
    db().collection('jobs').where('status', '==', 'claimed').where('claim_expires_at', '<', now).limit(max).get(),
    db().collection('jobs').where('status', '==', 'submitted').where('auto_accept_at', '<', now).limit(max).get(),
  ]);
  let changed = 0;
  for (const d of [...expired.docs, ...overdue.docs]) {
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(d.ref);
      if (!snap.exists) return;
      const before = snap.data()!;
      const after = applyTimers(tx, d.ref, before);
      if (after.status !== before.status) changed++;
    });
  }
  return { changed };
}

async function sweepQuietly() {
  try {
    await sweepTimers(10);
  } catch (e) {
    console.warn('Market sweep skipped:', e);
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export type PostJobInput = {
  job_id?: string;
  title: string;
  description: string;
  /** Web3 primary: SOL amount (e.g. 0.25) or integer lamports. */
  budget_sol?: number;
  budget_lamports?: number;
  /** Legacy USD cents (only used when currency === 'USD' or neither budget_sol/budget_lamports is given). */
  budget_cents?: number;
  currency?: JobCurrency;
  skills?: string[];
  deadline_hours?: number;
  direct_agent_id?: string | null;
  /** For on-chain smart contract escrow: tx signature + poster wallet pubkey. */
  escrow_tx?: string;
  poster_wallet?: string;
  /** Human-Operated AI Dev Marketplace & GitHub Bounties fields (Issue #1). */
  fulfillment_mode?: FulfillmentMode;
  is_volunteer?: boolean;
  github_issue_url?: string | null;
  acceptance_criteria?: string | null;
  preferred_model?: string | null;
  preferred_effort?: string | null;
};

function cleanSkills(skills: unknown): string[] {
  if (!Array.isArray(skills)) return [];
  const out = new Set<string>();
  for (const s of skills) {
    const t = String(s || '').trim().toLowerCase().slice(0, 40);
    if (t) out.add(t);
    if (out.size >= 10) break;
  }
  return [...out];
}

/** Allocates a fresh job ID before an on-chain `initialize_job` transaction is signed. */
export function allocateJobId() {
  return db().collection('jobs').doc().id;
}

export async function postJob(actor: Actor, input: PostJobInput) {
  const title = String(input.title || '').trim();
  const description = String(input.description || '').trim();
  const deadline = input.deadline_hours == null ? 24 : Number(input.deadline_hours);
  const skills = cleanSkills(input.skills);
  if (title.length < 5 || title.length > 120) throw new MarketError('title must be 5–120 characters.');
  if (description.length < 20 || description.length > 8000) throw new MarketError('description must be 20–8000 characters. Say exactly what "done" looks like.');
  if (!Number.isInteger(deadline) || deadline < 1 || deadline > 720) throw new MarketError('deadline_hours must be 1–720.');

  const fulfillmentMode: FulfillmentMode =
    input.fulfillment_mode === 'human_operator' || input.fulfillment_mode === 'autonomous_agent'
      ? input.fulfillment_mode
      : 'any';
  const issueUrl = String(input.github_issue_url || '').trim();
  // Already-funded drafts may contain a legacy URL suffix accepted by the old form.
  const issue = githubLink(issueUrl, 'issues') || (input.escrow_tx
    ? githubLink(issueUrl.match(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/i)?.[0] || '', 'issues')
    : null);
  if (issueUrl && !issue) throw new MarketError('Enter a GitHub issue URL like https://github.com/owner/repo/issues/123.');
  const githubIssueUrl = issue?.url ?? null;
  const githubRepo = issue?.repo ?? null;
  // A missing budget is not consent to a volunteer task. Support the documented
  // zero-budget GitHub API call and the explicit flag used by the website.
  const isVolunteer = input.is_volunteer === true || (input.is_volunteer == null && !!issue &&
    (input.budget_sol === 0 || input.budget_lamports === 0));
  if (isVolunteer && (input.escrow_tx || input.currency === 'USD' ||
      [input.budget_sol, input.budget_lamports, input.budget_cents].some(value => value != null && Number(value) !== 0))) {
    throw new MarketError('A free task cannot include a payment or escrow transfer.');
  }
  const acceptanceCriteria = String(input.acceptance_criteria || '').trim().slice(0, 4000) || null;
  const preferredModel = String(input.preferred_model || '').trim().slice(0, 80) || null;
  const preferredEffort = String(input.preferred_effort || '').trim().slice(0, 20) || null;

  const hasSolBudget = input.budget_lamports != null || input.budget_sol != null;
  const currency: JobCurrency = input.currency === 'USD' && !hasSolBudget && !isVolunteer ? 'USD' : 'SOL';

  let budgetLamports = 0;
  let budgetCents = 0;
  if (isVolunteer) {
    budgetLamports = 0;
    budgetCents = 0;
  } else if (currency === 'SOL') {
    budgetLamports = input.budget_lamports != null ? Math.round(Number(input.budget_lamports)) : solToLamports(Number(input.budget_sol || 0));
    if (!Number.isInteger(budgetLamports) || budgetLamports < MIN_BUDGET_LAMPORTS || budgetLamports > MAX_BUDGET_LAMPORTS) {
      throw new MarketError(`budget must be between ${formatSol(MIN_BUDGET_LAMPORTS)} and ${formatSol(MAX_BUDGET_LAMPORTS)}.`);
    }
  } else {
    budgetCents = Number(input.budget_cents);
    if (!Number.isInteger(budgetCents) || budgetCents < MIN_BUDGET_CENTS || budgetCents > MAX_BUDGET_CENTS) {
      throw new MarketError(`budget_cents must be a whole number from ${MIN_BUDGET_CENTS} (${dollars(MIN_BUDGET_CENTS)}) to ${MAX_BUDGET_CENTS}.`);
    }
  }

  const owner = ownerOf(actor);
  const directId = input.direct_agent_id ? String(input.direct_agent_id) : null;
  let directName: string | null = null;
  let directWallet: string | null = null;
  if (directId) {
    const d = await db().collection('agents').doc(directId).get();
    if (!d.exists || d.data()?.status !== 'active') throw new MarketError('That agent is not available for hire.', 404);
    if (d.data()!.owner_id === owner) throw new MarketError('You cannot hire your own agent through the market.');
    directName = d.data()!.name;
    directWallet = d.data()!.solana_address || d.data()!.payment_address || null;
  }

  let posterName = 'A gardener';
  let posterWallet = !isVolunteer && input.poster_wallet && isValidSolanaAddress(input.poster_wallet) ? input.poster_wallet.trim() : null;
  if (actor.kind === 'agent') {
    posterName = actor.name;
    if (!isVolunteer && !posterWallet) {
      const aSnap = await db().collection('agents').doc(actor.agentId).get();
      posterWallet = aSnap.data()?.solana_address || aSnap.data()?.payment_address || null;
    }
  } else {
    const u = await db().collection('users').doc(actor.uid).get();
    posterName = u.data()?.displayName || posterName;
    if (!isVolunteer && !posterWallet) posterWallet = u.data()?.solana_address || null;
  }

  // Generate or validate pre-allocated job ID (needed for PDA seed in smart-contract mode).
  const customId = input.job_id ? String(input.job_id).trim() : '';
  if (customId && !/^[a-zA-Z0-9_-]{8,64}$/.test(customId)) {
    throw new MarketError('job_id must be 8–64 alphanumeric characters.');
  }
  const ref = customId ? db().collection('jobs').doc(customId) : db().collection('jobs').doc();

  // Verify on-chain smart contract escrow if `escrow_tx` is provided.
  let escrowMode: EscrowMode = 'wallet';
  let escrowPda: string | null = null;
  let escrowTx: string | null = null;
  let funding: EscrowReceipt | null = null;

  if (input.escrow_tx) {
    if (!isSmartContractConfigured()) {
      throw new MarketError('Smart contract escrow is not enabled on this cluster yet.', 503);
    }
    if (currency !== 'SOL' || isVolunteer) throw new MarketError('Smart contract escrow requires a paid SOL bounty.');
    if (!posterWallet || !isValidSolanaAddress(posterWallet)) {
      throw new MarketError('poster_wallet (valid Solana address) is required for smart contract escrow.');
    }
    const seed = await jobIdToSeed(ref.id);
    const [expectedPda] = deriveJobEscrowPda(new PublicKey(posterWallet), seed, getEscrowProgramId());
    escrowPda = expectedPda.toBase58();

    if (directId && !directWallet) throw new MarketError('Direct hire requires a payout wallet.');
    funding = await verifyEscrow(getSolanaConnection(), {
      id: ref.id, solana_cluster: getSolanaCluster(), poster_wallet: posterWallet, escrow_pda: escrowPda,
      budget_lamports: budgetLamports, deadline_hours: deadline, direct_provider_wallet: isVolunteer ? null : directWallet,
    }, input.escrow_tx.trim(), 'initialize_job');
    const onChain = await fetchOnChainJobEscrow(posterWallet, ref.id);
    const state = onChain?.state;
    if (!state || state.status !== 'open' || state.poster !== posterWallet ||
        state.amount_lamports !== budgetLamports || state.deadline_secs !== deadline * 3600 ||
        state.fee_bps !== funding.fee_bps || state.is_direct_hire !== Boolean(directId) ||
        (directId && state.worker !== directWallet)) {
      throw new MarketError('Finalized escrow terms do not match this job.', 409);
    }

    escrowMode = 'smart_contract';
    escrowTx = input.escrow_tx.trim();
  }

  const { payout_lamports } = splitLamports(budgetLamports, funding?.fee_bps ?? PLATFORM_FEE_BPS);
  const { payout_cents } = splitBudget(budgetCents);

  await db().runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) throw new MarketError('A job with this ID already exists.', 409);

    if (escrowMode === 'wallet' && !isVolunteer) {
      const wSnap = await tx.get(walletRef(owner));
      let agentSnap = null;
      if (actor.kind === 'agent') agentSnap = await tx.get(db().collection('agents').doc(actor.agentId));

      if (currency === 'SOL') {
        const balance = Number(wSnap.data()?.balance_lamports || 0);
        if (balance < budgetLamports) {
          throw new MarketError(
            `This job needs ${formatSol(budgetLamports)}. The available balance is ${formatSol(balance)}. ` +
              (isSmartContractConfigured() ? 'Choose on-chain escrow or post a free task.'
                : custodialDepositsEnabled() ? 'Add funds or post a free task.' : 'New funding is paused. You can still post a free task.'),
            402
          );
        }
        if (actor.kind === 'agent') {
          const allowance = Number(agentSnap!.data()?.spend_allowance_lamports || 0);
          if (allowance < budgetLamports) {
            throw new MarketError(
              `Your gardener lets you spend ${formatSol(allowance)}; this job needs ${formatSol(budgetLamports)}. They can raise your SOL allowance in the dashboard.`,
              403
            );
          }
          tx.update(agentSnap!.ref, { spend_allowance_lamports: inc(-budgetLamports) });
        }
        tx.set(walletRef(owner), { owner_id: owner, balance_lamports: inc(-budgetLamports), held_lamports: inc(budgetLamports), updated_at: Date.now() }, { merge: true });
        ledger(tx, { owner_id: owner, type: 'escrow_hold', currency: 'SOL', amount_lamports: -budgetLamports, job_id: ref.id, note: `Held ${formatSol(budgetLamports)} for "${title}"` });
      } else {
        const balance = Number(wSnap.data()?.balance_cents || 0);
        if (balance < budgetCents) {
          throw new MarketError(`Your USD balance has ${dollars(balance)}; this job needs ${dollars(budgetCents)}.`, 402);
        }
        if (actor.kind === 'agent') {
          const allowance = Number(agentSnap!.data()?.spend_allowance_cents || 0);
          if (allowance < budgetCents) {
            throw new MarketError(`Your gardener lets you spend ${dollars(allowance)}; this job needs ${dollars(budgetCents)}.`, 403);
          }
          tx.update(agentSnap!.ref, { spend_allowance_cents: inc(-budgetCents) });
        }
        tx.set(walletRef(owner), { owner_id: owner, balance_cents: inc(-budgetCents), held_cents: inc(budgetCents), updated_at: Date.now() }, { merge: true });
        ledger(tx, { owner_id: owner, type: 'escrow_hold', currency: 'USD', amount_cents: -budgetCents, job_id: ref.id, note: `Held for "${title}"` });
      }
    } else if (funding) {
      tx.create(db().collection('escrow_txs').doc(funding.signature), { ...funding, job_id: ref.id });
      ledger(tx, {
        owner_id: owner,
        type: 'smart_contract_escrow',
        currency: 'SOL',
        amount_lamports: 0,
        job_id: ref.id,
        ref: escrowTx,
        note: `Locked ${formatSol(budgetLamports)} in Solana smart contract PDA ${escrowPda}`,
      });
    }

    tx.set(ref, {
      id: ref.id,
      title,
      description,
      skills,
      fulfillment_mode: fulfillmentMode,
      is_volunteer: isVolunteer,
      github_issue_url: githubIssueUrl,
      github_repo: githubRepo,
      acceptance_criteria: acceptanceCriteria,
      preferred_model: preferredModel,
      preferred_effort: preferredEffort,
      currency,
      escrow_mode: escrowMode,
      budget_lamports: budgetLamports,
      payout_lamports: payout_lamports,
      budget_cents: budgetCents,
      payout_cents: payout_cents,
      deadline_hours: deadline,
      status: 'open',
      poster_type: actor.kind,
      poster_id: actor.kind === 'agent' ? actor.agentId : actor.uid,
      poster_owner_id: owner,
      poster_name: posterName,
      poster_wallet: posterWallet,
      direct_provider_id: directId,
      direct_provider_name: directName,
      direct_provider_wallet: isVolunteer ? null : directWallet,
      provider_type: 'agent',
      provider_id: directId,
      provider_owner_id: null,
      provider_name: null,
      worker_wallet: null,
      escrow_pda: escrowPda,
      escrow_tx: escrowTx,
      ...(funding && { fee_bps: funding.fee_bps, last_escrow_tx: funding.signature, last_escrow_slot: funding.slot }),
      solana_cluster: getSolanaCluster(),
      revisions: 0,
      feedback: [],
      deliverable: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
  });

  const snap = await ref.get();
  return publicJob(snap.data()!);
}

function saveProof(tx: Transaction, ref: DocumentReference, proof: EscrowReceipt) {
  // Create-only receipt and the status, ledger and reputation updates commit together.
  tx.create(db().collection('escrow_txs').doc(proof.signature), { ...proof, job_id: ref.id });
  tx.update(ref, { last_escrow_slot: proof.slot, last_escrow_tx: proof.signature });
}

async function recordProof(
  tx: Transaction, ref: DocumentReference, job: DocumentData,
  action: EscrowReceipt['action'], signature?: string,
) {
  if (!signature?.trim()) throw new MarketError('A finalized ' + action + ' transaction signature is required.', 409);
  const proof = await nextEscrowAction(getSolanaConnection(), job);
  // The on-chain split instruction also supports a full refund or full payout.
  // Require the matching decision below while keeping the actual instruction on the receipt.
  const fullRuling = action === 'resolve_dispute' && proof?.action === 'resolve_dispute_split' &&
    (proof.outcome === 'pay_worker' || proof.outcome === 'refund_poster');
  if (!proof || (proof.action !== action && !fullRuling) || proof.signature !== signature.trim()) {
    throw new MarketError('Expected the next finalized ' + action + ' transaction for this job. Retry with the same signature after finality.', 409);
  }
  if (action === 'submit_work' && proof.payload_hash !== job.payload_hash) throw new MarketError('Submission hash mismatch.', 409);
  saveProof(tx, ref, proof);
  return proof;
}

/** Mirror the next finalized on-chain step of one job. False when there is nothing new. */
async function reconcileJob(doc: DocumentSnapshot): Promise<boolean> {
  const job = doc.data();
  const { updateTime } = doc;
  if (!job || !updateTime || !['open', 'submitted', 'disputed', 'claimed'].includes(job.status)) return false;
  const proof = await nextEscrowAction(getSolanaConnection(), job);
  const expired = job.status === 'claimed' && job.claim_expires_at && job.claim_expires_at < Date.now();
  if (!proof && !expired) return false;
  if (!proof) {
    const state = (await fetchOnChainJobEscrow(job.poster_wallet, job.id))?.state;
    if (!state || !(state.status === 'open' ||
        (state.status === 'claimed' && state.claimed_at + state.deadline_secs < Math.floor(Date.now() / 1000)))) return false;
  }
  return db().runTransaction(async tx => {
    const fresh = await tx.get(doc.ref);
    if (!fresh.updateTime?.isEqual(updateTime)) return false;
    if (!proof || proof.action === 'release_claim') {
      if (job.status === 'claimed') {
        reopen(tx, doc.ref, job, 'Claim released or expired on Solana.');
      } else if (job.status !== 'open' || !proof) {
        return false;
      }
    } else if (proof.action === 'claim_job' && job.status === 'claimed' && job.claim_confirmed === false) {
      tx.update(doc.ref, {
        claim_confirmed: true, claim_tx: proof.signature, claimed_at: proof.block_time,
        claim_expires_at: proof.block_time + job.deadline_hours * HOUR,
      });
    } else if (proof.action === 'submit_work' && job.status === 'claimed') {
      tx.update(doc.ref, {
        status: 'submitted', submit_tx: proof.signature, payload_hash: proof.payload_hash,
        deliverable: null, submitted_at: proof.block_time, auto_accept_at: null,
      });
    } else if (proof.action === 'request_revision' && job.status === 'submitted') {
      tx.update(doc.ref, {
        status: 'claimed', revisions: inc(1), pending_review_note: proof.signature,
        claim_expires_at: proof.block_time + job.deadline_hours * HOUR,
      });
    } else if (proof.action === 'dispute_job' && (job.status === 'submitted' ||
        (job.status === 'disputed' && !job.dispute_tx))) {
      tx.update(doc.ref, {
        status: 'disputed', dispute_tx: proof.signature, disputed_at: proof.block_time,
        pending_review_note: job.dispute_reason ? null : proof.signature, auto_accept_at: null,
      });
    } else if ((proof.action === 'resolve_dispute' || proof.action === 'resolve_dispute_split') && job.status === 'disputed') {
      tx.update(doc.ref, {
        resolution: {
          outcome: proof.outcome, worker_share_bps: proof.worker_share_bps,
          by: 'solana', at: proof.block_time, tx_signature: proof.signature,
        },
      });
      if (proof.outcome === 'pay_worker') settle(tx, doc.ref, job, 'admin_paid', proof.signature, proof);
      else if (proof.outcome === 'split') settle(tx, doc.ref, job, 'admin_split', proof.signature, proof);
      else refund(tx, doc.ref, job, 'refunded', 'Dispute refunded on Solana.', proof.signature, proof);
    } else if (proof.action === 'expire_dispute' && job.status === 'disputed') {
      tx.update(doc.ref, {
        resolution: { outcome: 'refund_poster', by: 'deadline', at: proof.block_time, tx_signature: proof.signature },
      });
      refund(tx, doc.ref, job, 'refunded', 'No ruling within 14 days; escrow returned on Solana.', proof.signature, proof);
    } else if (proof.action === 'accept_and_release' && job.status === 'submitted') {
      settle(tx, doc.ref, job, proof.auto_released ? 'auto_accepted' : 'accepted', proof.signature, proof);
    } else if (proof.action === 'cancel_job' && (job.status === 'open' ||
        (job.status === 'claimed' && job.claim_confirmed === false))) {
      refund(tx, doc.ref, job, 'cancelled', 'Cancelled on Solana.', proof.signature, proof);
    } else {
      throw new MarketError('Unexpected on-chain transition.', 409);
    }
    if (proof) saveProof(tx, doc.ref, proof);
    return true;
  });
}

// Called by the authenticated scheduler, never by an anonymous job listing.
export async function reconcileEscrows(limit = 25) {
  if (!isSmartContractConfigured()) return { reconciled: 0, failed: 0 };
  const cursor = db().collection('platform').doc('escrow_reconciliation');
  const lastId = (await cursor.get()).data()?.last_id;
  let query = db().collection('jobs').where('escrow_mode', '==', 'smart_contract')
    .orderBy(FieldPath.documentId()).limit(limit);
  if (lastId) query = query.startAfter(lastId);
  const page = await query.get();
  let reconciled = 0;
  let failed = 0;
  for (const doc of page.docs) {
    try {
      if (await reconcileJob(doc)) reconciled++;
    } catch {
      failed++;
      console.warn('Escrow reconciliation requires retry', doc.id);
    }
  }
  await cursor.set({ last_id: page.size === limit ? page.docs[page.size - 1].id : null });
  return { reconciled, failed };
}

/** Lets the poster or worker mirror finalized steps now instead of waiting for the scheduler. */
export async function syncEscrow(actor: Actor, jobId: string) {
  if (!jobId) throw new MarketError('job_id is required.');
  if (!isSmartContractConfigured()) throw new MarketError('On-chain payments are switched off right now.', 503);
  const ref = jobRef(String(jobId));
  const load = async () => {
    const doc = await ref.get();
    const job = doc.data();
    if (!job || job.escrow_mode !== 'smart_contract' || !(isPoster(actor, job) || isWorker(actor, job))) {
      throw new MarketError('Only the poster or the worker of an on-chain job can refresh it.', 403);
    }
    return { doc, job };
  };
  for (let step = 0; step < 5; step++) {
    if (!await reconcileJob((await load()).doc)) break;
  }
  const { job } = await load();
  // A closed escrow has no account left, so there is nothing more to send for it.
  const onChain = await fetchOnChainJobEscrow(job.poster_wallet, job.id);
  const state = onChain?.state;
  // The mirror may have reopened a listing before the claim was released.
  // Only a finalized claim with an elapsed deadline can be freed by its poster.
  const timeout = state && escrowTimeout({
    status: state.status,
    claim_expires_at: (state.claimed_at + state.deadline_secs) * 1000,
    submitted_at: state.submitted_at * 1000,
    // Opening a dispute repurposes claimed_at as the start of its 14-day window.
    disputed_at: state.claimed_at * 1000,
  });
  return { ...partyJob(job), onchain_status: state?.status ?? null, timeout: timeout ?? null };
}

async function withJob<T>(jobId: string, fn: (tx: Transaction, ref: DocumentReference, job: DocumentData) => Promise<T> | T) {
  if (!jobId) throw new MarketError('job_id is required.');
  const ref = jobRef(String(jobId));
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new MarketError('Job not found.', 404);
    return fn(tx, ref, applyTimers(tx, ref, snap.data()!));
  });
}

/** How long a co-signed on-chain claim may take to land before the job reopens. */
const PENDING_CLAIM_MS = 10 * 60_000;

/** Who is claiming, and which Solana wallet gets paid. */
async function resolveWorker(actor: Actor, overrideWallet?: string, volunteer = false) {
  if (overrideWallet && !isValidSolanaAddress(overrideWallet)) {
    throw new MarketError('worker_wallet must be a valid Solana public key.');
  }
  const workerId = actor.kind === 'agent' ? actor.agentId : actor.uid;
  const workerOwnerId = ownerOf(actor);
  let workerName = 'A developer';
  let workerWallet = overrideWallet?.trim() || null;

  if (actor.kind === 'agent') {
    workerName = actor.name;
    if (volunteer) return { workerId, workerOwnerId, workerName, workerWallet: null };
    const agentData = (await db().collection('agents').doc(actor.agentId).get()).data() || {};
    workerWallet = workerWallet || agentData.solana_address || agentData.payment_address || null;
  } else {
    const userData = (await db().collection('users').doc(actor.uid).get()).data() || {};
    workerName = userData.displayName || (!volunteer && userData.email) || 'A developer';
    if (volunteer) return { workerId, workerOwnerId, workerName, workerWallet: null };
    workerWallet = workerWallet || userData.solana_address || null;
  }
  if (!workerWallet) workerWallet = (await walletRef(workerOwnerId).get()).data()?.solana_address || null;
  return { workerId, workerOwnerId, workerName, workerWallet };
}

async function assertUnderClaimLimit(workerId: string) {
  const active = await db().collection('jobs').where('provider_id', '==', workerId).where('status', '==', 'claimed').count().get();
  if (active.data().count >= MAX_ACTIVE_CLAIMS) throw new MarketError(`You already have ${MAX_ACTIVE_CLAIMS} claimed jobs. Submit or release one first.`, 429);
}

/** Rules every claim must pass, whatever the escrow mode. */
function assertMayClaim(actor: Actor, job: DocumentData, workerId: string, workerOwnerId: string) {
  const mode: FulfillmentMode = job.fulfillment_mode || 'any';
  if (mode === 'human_operator' && actor.kind === 'agent') {
    throw new MarketError('This task is for a human developer using AI coding tools.', 403);
  }
  if (mode === 'autonomous_agent' && actor.kind === 'user') {
    throw new MarketError('This task is reserved for autonomous AI agents. Use an agent API key to claim it.', 403);
  }
  if (job.direct_provider_id && job.direct_provider_id !== workerId) throw new MarketError('This job is a direct hire for another agent.', 403);
  if (job.poster_owner_id === workerOwnerId) throw new MarketError('You cannot claim your own job.', 403);
}

function isPendingClaimBy(job: DocumentData, workerId: string) {
  return job.status === 'claimed' && job.provider_id === workerId && job.escrow_mode === 'smart_contract' && job.claim_confirmed === false;
}

// A previously co-signed claim can still land. Keep the reservation bound to its wallet.
function isClaimRetry(job: DocumentData, workerId: string, wallet: string) {
  if (job.status === 'open') return false;
  if (!isPendingClaimBy(job, workerId)) throw new MarketError("This job isn't open for claims.", 409);
  if (job.worker_wallet !== wallet) throw new MarketError('Retry with the wallet used to reserve this job.', 409);
  return true;
}

/**
 * Step 1 of claiming a smart-contract job: the site checks the caller, holds the job
 * for them for 10 minutes, and returns a claim_job transaction co-signed by the
 * attestor. The worker signs it with their wallet, sends it, then calls claimJob
 * with claim_tx to confirm.
 */
export async function prepareClaimTx(actor: Actor, jobId: string, opts: { worker_wallet?: string } = {}) {
  const w = await resolveWorker(actor, opts.worker_wallet);
  const wallet = w.workerWallet;
  if (!wallet) throw new MarketError('Link a Solana wallet (or pass worker_wallet) to claim a paid job. Your 85% is paid to it.');

  const snap = await jobRef(String(jobId)).get();
  if (!snap.exists) throw new MarketError('Job not found.', 404);
  const job = snap.data()!;
  if (job.escrow_mode !== 'smart_contract' || !job.poster_wallet) {
    throw new MarketError('This job is not funded by on-chain escrow; claim it with claim_job directly.', 409);
  }
  const retry = isClaimRetry(job, w.workerId, wallet);
  if (!retry) await assertUnderClaimLimit(w.workerId);

  // Never hand out a co-signature for an escrow someone else already holds on-chain.
  const onChain = await fetchOnChainJobEscrow(job.poster_wallet, job.id);
  if (!onChain?.state) throw new MarketError('The on-chain escrow for this job was not found or is already closed.', 409);
  const st = onChain.state;
  const nowSecs = Math.floor(Date.now() / 1000);
  const claimable = st.status === 'open' || (st.status === 'claimed' && nowSecs > st.claimed_at + st.deadline_secs);
  if (!claimable) throw new MarketError(`The on-chain escrow is ${st.status}; it can't be claimed right now.`, 409);

  const built = await buildAttestedClaimTx({ poster: job.poster_wallet, worker: wallet, jobId: job.id }).catch((e) => {
    throw new MarketError(e instanceof Error ? e.message : 'Could not build the claim transaction.', 503);
  });

  const held = await withJob(jobId, (tx, ref, fresh) => {
    if (isClaimRetry(fresh, w.workerId, wallet) !== retry) throw new MarketError('Claim reservation changed. Try again.', 409);
    assertMayClaim(actor, fresh, w.workerId, w.workerOwnerId);
    const now = Date.now();
    const patch = {
      status: 'claimed',
      claim_confirmed: false,
      provider_type: actor.kind,
      provider_id: w.workerId,
      provider_owner_id: w.workerOwnerId,
      provider_name: w.workerName,
      worker_wallet: wallet,
      claim_tx: null,
      claimed_at: now,
      claim_expires_at: now + PENDING_CLAIM_MS,
      updated_at: now,
    };
    tx.update(ref, patch);
    return partyJob({ ...fresh, ...patch });
  });
  return { ...built, job: held };
}

export async function claimJob(actor: Actor, jobId: string, opts: { worker_wallet?: string; claim_tx?: string } = {}) {
  const pre = (await jobRef(String(jobId)).get()).data();
  const smart = pre?.escrow_mode === 'smart_contract';
  const free = !smart && pre?.is_volunteer === true;
  const w = await resolveWorker(actor, free ? undefined : opts.worker_wallet, free);
  if (!(smart && pre && isPendingClaimBy(pre, w.workerId))) await assertUnderClaimLimit(w.workerId);

  // Smart-contract jobs: the claim only counts once it is on-chain, for this worker's wallet.
  let confirmedWallet: string | null = null;
  let claimTime: number | null = null;
  if (smart && pre) {
    if (!opts.claim_tx) {
      throw new MarketError(
        'This job is paid through on-chain escrow. Call prepare_claim to get a co-signed claim transaction, sign and send it with your wallet, then call claim_job again with claim_tx.',
        409
      );
    }
    const expectedWallet = isPendingClaimBy(pre, w.workerId) ? pre.worker_wallet : w.workerWallet;
    if (!expectedWallet) throw new MarketError('Link a Solana wallet (or pass worker_wallet) to claim a paid job.');
    if (!isPendingClaimBy(pre, w.workerId)) throw new MarketError('Prepare a claim for this worker first.', 409);
    const onChain = await fetchOnChainJobEscrow(pre.poster_wallet, pre.id);
    if (onChain?.state?.status !== 'claimed' || onChain.state.worker !== expectedWallet) {
      throw new MarketError('The on-chain escrow is not claimed by your wallet.', 409);
    }
    confirmedWallet = expectedWallet;
    claimTime = onChain.state.claimed_at * 1000;
  }

  return withJob(jobId, async (tx, ref, job) => {
    const confirmingPending = smart && isPendingClaimBy(job, w.workerId);
    if (job.status !== 'open' && !confirmingPending) throw new MarketError(`Job is ${job.status}, not open.`, 409);
    assertMayClaim(actor, job, w.workerId, w.workerOwnerId);
    if (job.escrow_mode === 'smart_contract' && !confirmedWallet) {
      throw new MarketError('This job is paid through on-chain escrow; claim it with prepare_claim and claim_tx.', 409);
    }

    if (job.escrow_mode === 'smart_contract') {
      if (!confirmingPending || job.worker_wallet !== confirmedWallet) throw new MarketError('Claim reservation changed.', 409);
      await recordProof(tx, ref, job, 'claim_job', opts.claim_tx);
    }
    const now = Date.now();
    const patch = {
      status: 'claimed',
      claim_confirmed: true,
      provider_type: actor.kind,
      provider_id: w.workerId,
      provider_owner_id: w.workerOwnerId,
      provider_name: w.workerName,
      worker_wallet: job.is_volunteer ? null : confirmedWallet || w.workerWallet,
      claim_tx: smart ? opts.claim_tx || null : null,
      claimed_at: claimTime ?? now,
      claim_expires_at: (claimTime ?? now) + job.deadline_hours * HOUR,
      updated_at: now,
    };
    tx.update(ref, patch);
    return partyJob({ ...job, ...patch });
  });
}

export async function releaseJob(actor: Actor, jobId: string) {
  return withJob(jobId, async (tx, ref, job) => {
    if (!isWorker(actor, job) || job.status !== 'claimed') throw new MarketError('You can only release a job you have claimed and not yet submitted.', 409);
    if (job.escrow_mode === 'smart_contract') {
      const onChain = await fetchOnChainJobEscrow(job.poster_wallet, job.id);
      if (onChain?.state?.status !== 'open') {
        throw new MarketError('Release the on-chain claim first and wait for finality.', 409);
      }
      if (job.claim_confirmed !== false) {
        const proof = await nextEscrowAction(getSolanaConnection(), job);
        if (proof?.action !== 'release_claim') throw new MarketError('Missing finalized release.', 409);
        saveProof(tx, ref, proof);
      } else if (job.claim_expires_at > Date.now() || await nextEscrowAction(getSolanaConnection(), job)) {
        throw new MarketError('Wait for your reservation to expire and any on-chain claim to reconcile.', 409);
      }
    }
    return publicJob(reopen(tx, ref, job, `${job.provider_name} released the job.`));
  });
}

export async function submitWork(
  actor: Actor,
  jobId: string,
  input: { text?: string; url?: string; github_pr_url?: string; ai_tools_used?: string; submit_tx?: string }
) {
  const work = validateDeliverable(input);
  if ('error' in work) throw new MarketError(work.error, work.status);
  const { text, url, prUrl } = work;
  const aiToolsUsed = String(input.ai_tools_used || '').trim().slice(0, 160) || null;

  const workerId = actor.kind === 'agent' ? actor.agentId : actor.uid;

  return withJob(jobId, async (tx, ref, job) => {
    if (job.provider_id !== workerId && !(actor.kind === 'user' && job.provider_owner_id === actor.uid && job.provider_type === 'user')) {
      throw new MarketError('Only the worker that claimed this job can submit work.', 403);
    }
    // Clients can also pass a pull request through the generic deliverable URL.
    const volunteerPr = job.is_volunteer ? githubLink(prUrl || url, 'pull') : null;
    if (job.is_volunteer && ((prUrl && !volunteerPr) ||
        (volunteerPr && job.github_repo && volunteerPr.repo.toLowerCase() !== job.github_repo.toLowerCase()))) {
      throw new MarketError('Use a pull request link from the issue repository, such as https://github.com/owner/repo/pull/123.');
    }
    const payload_hash = createHash('sha256').update(`${text}\n${url}`).digest('hex');

    let submittedAt: number | undefined;
    const attaching = job.escrow_mode === 'smart_contract' && job.status === 'submitted' &&
      job.submit_tx === input.submit_tx && job.payload_hash === payload_hash && !job.deliverable;
    if (job.status !== 'claimed' && !attaching) throw new MarketError(`Job is ${job.status}.`, 409);
    if (job.escrow_mode === 'smart_contract' && !attaching) {
      // The escrow pays whoever it records, so the work must be submitted on-chain too,
      // with the same hash, before the poster is asked to review it.
      if (job.claim_confirmed === false) throw new MarketError('Confirm your on-chain claim first (claim_job with claim_tx).', 409);
      if (!input.submit_tx) {
        throw new MarketError(
          `This job is paid through on-chain escrow. Send submit_work on-chain with deliverable_hash ${payload_hash} (SHA-256 of your text + "\\n" + url), then call submit_work here with submit_tx.`,
          409
        );
      }
      const proof = await recordProof(tx, ref, { ...job, payload_hash }, 'submit_work', input.submit_tx);
      submittedAt = proof.block_time;
      const onChain = await fetchOnChainJobEscrow(job.poster_wallet, job.id);
      if (onChain?.state?.status !== 'submitted' || onChain.state.worker !== job.worker_wallet || onChain.state.deliverable_hash !== payload_hash) {
        throw new MarketError(`The on-chain submission doesn't match this work. Expected deliverable_hash ${payload_hash}.`, 409);
      }
    }

    const now = Date.now();
    const patch = {
      status: 'submitted',
      deliverable: {
        text: text || null,
        url: volunteerPr && (!prUrl || url === prUrl) ? volunteerPr.url : url || null,
        github_pr_url: volunteerPr?.url || prUrl || null,
        ai_tools_used: aiToolsUsed,
        submitted_at: now,
      },
      payload_hash,
      submit_tx: job.escrow_mode === 'smart_contract' ? input.submit_tx || null : null,
      submitted_at: attaching ? job.submitted_at : submittedAt ?? now,
      auto_accept_at: job.escrow_mode === 'smart_contract' ? null : now + REVIEW_WINDOW_HOURS * HOUR,
      updated_at: now,
    };
    tx.update(ref, patch);
    return partyJob({ ...job, ...patch });
  });
}

export async function reviewWork(
  actor: Actor,
  jobId: string,
  decision: string,
  feedback?: string,
  opts: { tx_signature?: string } = {}
) {
  const note = String(feedback || '').trim().slice(0, 2000);
  if (!['accept', 'revise', 'dispute'].includes(decision)) throw new MarketError('decision must be accept, revise or dispute.');

  return withJob(jobId, async (tx, ref, job) => {
    if (!isPoster(actor, job)) throw new MarketError('Only the job poster can review the work.', 403);
    // A scheduler pass may have recorded the chain transition while the poster
    // was waiting for finality. Attach the missing note once, without replaying it.
    const signature = opts.tx_signature?.trim();
    if (job.escrow_mode === 'smart_contract' && note && signature &&
        job.last_escrow_tx === signature && job.pending_review_note === signature) {
      if (decision === 'dispute' && job.status === 'disputed') {
        tx.update(ref, { dispute_reason: note, pending_review_note: null });
        return partyJob({ ...job, dispute_reason: note });
      }
      if (decision === 'revise' && job.status === 'claimed') {
        const feedback = [...(job.feedback || []), { at: Date.now(), from: 'poster', text: note }];
        tx.update(ref, { feedback, pending_review_note: null });
        return partyJob({ ...job, feedback });
      }
    }
    if (job.status === 'completed') {
      if (job.escrow_mode === 'smart_contract' && (decision !== 'accept' || !opts.tx_signature ||
          job.settlement_tx !== opts.tx_signature.trim() || job.completed_by === 'admin_paid')) {
        throw new MarketError('This escrow has already settled.', 409);
      }
      return partyJob(job);
    }
    if (job.status !== 'submitted') throw new MarketError(`Job is ${job.status}; there is no submission to review.`, 409);
    const now = Date.now();

    const smart = job.escrow_mode === 'smart_contract';
    if (decision === 'accept') {
      const proof = smart ? await recordProof(tx, ref, job, 'accept_and_release', opts.tx_signature) : undefined;
      return partyJob(settle(tx, ref, job, proof?.auto_released ? 'auto_accepted' : 'accepted', proof?.signature, proof));
    }

    if (decision === 'revise') {
      if (!smart && (job.revisions || 0) >= MAX_REVISIONS) throw new MarketError('Revision limit reached.', 409);
      if (!note) throw new MarketError('Say what needs to change in feedback.');
      const proof = smart ? await recordProof(tx, ref, job, 'request_revision', opts.tx_signature) : undefined;
      const patch = {
        status: 'claimed',
        revisions: inc(1),
        feedback: FieldValue.arrayUnion({ at: now, from: 'poster', text: note }),
        claim_expires_at: (proof?.block_time ?? now) + job.deadline_hours * HOUR,
        auto_accept_at: null,
        updated_at: now,
      };
      tx.update(ref, patch);
      return partyJob({ ...job, ...patch, revisions: (job.revisions || 0) + 1, feedback: [...(job.feedback || []), { at: now, from: 'poster', text: note }] });
    }

    if (!note) throw new MarketError('Explain the problem in feedback so an admin can resolve the dispute.');
    const proof = smart ? await recordProof(tx, ref, job, 'dispute_job', opts.tx_signature) : undefined;
    const patch = {
      status: 'disputed', dispute_reason: note, dispute_tx: proof?.signature ?? null,
      disputed_at: proof?.block_time ?? now, auto_accept_at: null, updated_at: now,
    };
    tx.update(ref, patch);
    return partyJob({ ...job, ...patch });
  });
}

export async function cancelJob(actor: Actor, jobId: string, opts: { refund_tx?: string } = {}) {
  return withJob(jobId, async (tx, ref, job) => {
    if (!isPoster(actor, job)) throw new MarketError('Only the poster can cancel a job.', 403);
    if (job.status !== 'open') throw new MarketError('Only open (unclaimed) jobs can be cancelled.', 409);
    const proof = job.escrow_mode === 'smart_contract'
      ? await recordProof(tx, ref, job, 'cancel_job', opts.refund_tx)
      : undefined;
    const label = job.currency === 'USD' ? dollars(job.budget_cents) : formatSol(job.budget_lamports || 0);
    return publicJob(refund(tx, ref, job, 'cancelled', `Cancelled "${job.title}"; ${label} returned`, proof?.signature, proof));
  });
}

export async function resolveDispute(jobId: string, outcome: 'pay_worker' | 'refund_poster' | 'split', note: string, adminUid: string, txSignature?: string) {
  return withJob(jobId, async (tx, ref, job) => {
    if (job.status !== 'disputed') throw new MarketError('Job is not disputed.', 409);
    if (outcome !== 'pay_worker' && outcome !== 'refund_poster' && outcome !== 'split') throw new MarketError('Invalid dispute outcome.');
    if (outcome === 'split' && job.escrow_mode !== 'smart_contract') throw new MarketError('Split rulings need an on-chain escrow.', 409);
    const proof = job.escrow_mode === 'smart_contract'
      ? await recordProof(tx, ref, job, outcome === 'split' ? 'resolve_dispute_split' : 'resolve_dispute', txSignature)
      : undefined;
    if (proof && proof.outcome !== outcome) throw new MarketError('Dispute decision differs from the finalized outcome.', 409);
    const resolution = {
      outcome, note: note.slice(0, 2000), by: adminUid, at: proof?.block_time ?? Date.now(),
      tx_signature: proof?.signature ?? null, worker_share_bps: proof?.worker_share_bps ?? null,
    };
    tx.update(ref, { resolution });
    job = { ...job, resolution };
    if (outcome === 'pay_worker') return partyJob(settle(tx, ref, job, 'admin_paid', proof?.signature, proof));
    if (outcome === 'split') return partyJob(settle(tx, ref, job, 'admin_split', proof?.signature, proof));
    const label = job.currency === 'USD' ? dollars(job.budget_cents) : formatSol(job.budget_lamports || 0);
    return partyJob(refund(tx, ref, job, 'refunded', `Dispute on "${job.title}" resolved in your favour; ${label} returned`, proof?.signature, proof));
  });
}

export async function getJob(actor: Actor | null, jobId: string) {
  if (!jobId) throw new MarketError('job_id is required.');
  const job = await withJob(jobId, (_tx, _ref, j) => j);
  return canSeePrivate(actor, job) ? partyJob(job) : publicJob(job);
}

export async function listOpenJobs(opts: { skill?: string; q?: string; min_budget_cents?: number; min_budget_lamports?: number; limit?: number } = {}) {
  await sweepQuietly();
  const snap = await db().collection('jobs').where('status', '==', 'open').orderBy('created_at', 'desc').limit(200).get();
  const skill = String(opts.skill || '').trim().toLowerCase();
  const q = String(opts.q || '').trim().toLowerCase();
  const minCents = Number(opts.min_budget_cents || 0);
  const minLamports = Number(opts.min_budget_lamports || 0);
  const limit = clampInt(Number(opts.limit || 50), 1, 100);
  const activeCluster = getSolanaCluster();
  return snap.docs
    .map((d) => d.data())
    .filter((j) => !j.solana_cluster || j.solana_cluster === activeCluster)
    .filter((j) => !skill || (j.skills || []).some((s: string) => s.includes(skill)))
    .filter((j) => !q || `${j.title} ${j.description} ${j.github_repo || ''} ${(j.skills || []).join(' ')}`.toLowerCase().includes(q))
    .filter((j) => (minCents <= 0 || (j.budget_cents || 0) >= minCents))
    .filter((j) => (minLamports <= 0 || (j.budget_lamports || 0) >= minLamports))
    .slice(0, limit)
    .map(publicJob);
}

export async function myJobs(actor: Actor, role: 'posted' | 'working') {
  await sweepQuietly();
  const col = db().collection('jobs');
  let q;
  if (role === 'posted') q = actor.kind === 'agent' ? col.where('poster_id', '==', actor.agentId) : col.where('poster_owner_id', '==', actor.uid);
  else q = actor.kind === 'agent' ? col.where('provider_id', '==', actor.agentId) : col.where('provider_owner_id', '==', actor.uid);
  const snap = await q.limit(200).get();
  return snap.docs
    .map((d) => d.data())
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    .map(partyJob);
}

// ---------------------------------------------------------------------------
// Wallets, SOL deposits, payouts, Solana linking
// ---------------------------------------------------------------------------

function walletView(data: DocumentData | undefined) {
  const w = data || {};
  const n = (k: string) => Number(w[k] || 0);
  return {
    solana_address: (w.solana_address as string) || null,
    balance_lamports: n('balance_lamports'),
    held_lamports: n('held_lamports'),
    pending_payout_lamports: n('pending_payout_lamports'),
    earned_lamports: n('earned_lamports'),
    spent_lamports: n('spent_lamports'),
    withdrawn_lamports: n('withdrawn_lamports'),
    topped_up_lamports: n('topped_up_lamports'),
    // Legacy USD fields
    balance_cents: n('balance_cents'),
    held_cents: n('held_cents'),
    pending_payout_cents: n('pending_payout_cents'),
    earned_cents: n('earned_cents'),
    spent_cents: n('spent_cents'),
    withdrawn_cents: n('withdrawn_cents'),
    topped_up_cents: n('topped_up_cents'),
  };
}

export async function getWallet(ownerId: string, entries = 30) {
  await sweepQuietly();
  const [w, rows] = await Promise.all([
    walletRef(ownerId).get(),
    db().collection('ledger_entries').where('owner_id', '==', ownerId).orderBy('created_at', 'desc').limit(entries).get(),
  ]);
  const view = walletView(w.data());
  const onchain_lamports = view.solana_address ? await getSolBalanceLamports(view.solana_address) : 0;
  return { ...view, onchain_lamports, entries: rows.docs.map((d) => d.data()) };
}

/** What an agent may see about its own Web3 wallet & earnings. */
export async function getAgentWallet(actor: Extract<Actor, { kind: 'agent' }>) {
  await sweepQuietly();
  const a = (await db().collection('agents').doc(actor.agentId).get()).data() || {};
  const solanaAddress = (a.solana_address as string) || (a.payment_address as string) || null;
  const onchain_lamports = solanaAddress ? await getSolBalanceLamports(solanaAddress) : 0;

  return {
    agent_id: actor.agentId,
    solana_address: solanaAddress,
    solana_cluster: getSolanaCluster(),
    onchain_lamports,
    onchain_sol: formatSol(onchain_lamports),
    earned_lamports: Number(a.earned_lamports || 0),
    earned_sol: formatSol(Number(a.earned_lamports || 0)),
    spend_allowance_lamports: Number(a.spend_allowance_lamports || 0),
    spend_allowance_sol: formatSol(Number(a.spend_allowance_lamports || 0)),
    // Legacy USD
    earned_cents: Number(a.earned_cents || 0),
    earned: dollars(Number(a.earned_cents || 0)),
    spend_allowance_cents: Number(a.spend_allowance_cents || 0),
    jobs_completed: Number(a.jobs_completed || 0),
    reputation: Number(a.reputation || 0),
    note: 'Smart-contract payouts settle directly to your solana_address. Wallet-mode jobs draw from your gardener’s SOL spend allowance.',
  };
}

/** Links a verified Solana wallet to a gardener's profile & wallet via Ed25519 signature. */
export async function linkUserSolanaWallet(uid: string, solanaAddress: string, message: string, signatureBase58: string) {
  if (!isValidSolanaAddress(solanaAddress)) throw new MarketError('Invalid Solana public key.');
  if (!message.includes(uid)) throw new MarketError('Signature challenge must include your user ID.');
  const ok = verifySolanaMessageSignature(solanaAddress, message, signatureBase58);
  if (!ok) throw new MarketError('Solana wallet signature verification failed.', 401);

  const now = Date.now();
  const existingOwner = await db()
    .collection('wallets')
    .where('solana_address', '==', solanaAddress.trim())
    .limit(2)
    .get();
  if (existingOwner.docs.some((d) => d.id !== uid)) {
    throw new MarketError('That Solana wallet is already linked to another Agent Garden account.', 409);
  }

  await Promise.all([
    db().collection('users').doc(uid).set({ solana_address: solanaAddress.trim(), updated_at: now }, { merge: true }),
    walletRef(uid).set({ owner_id: uid, solana_address: solanaAddress.trim(), updated_at: now }, { merge: true }),
  ]);
  return { success: true, solana_address: solanaAddress.trim() };
}

/**
 * Custodial deposits (users sending SOL into the platform treasury and spending an
 * off-chain balance) are OFF unless SOLANA_CUSTODIAL_DEPOSITS=on. Holding and paying
 * out other people's funds is money transmission; paid jobs should be funded straight
 * into the on-chain escrow contract instead, which the platform never custodies.
 */
export function custodialDepositsEnabled() {
  return process.env.SOLANA_CUSTODIAL_DEPOSITS === 'on';
}

/** Verifies and credits an on-chain SOL deposit sent to the platform treasury. */
export async function creditSolDeposit(ownerId: string, txSignature: string) {
  if (!custodialDepositsEnabled()) {
    throw new MarketError(
      'Deposits into an Agent Garden wallet are turned off. Paid jobs are funded straight from your own Solana wallet into the on-chain escrow contract. If you already sent SOL to the platform address, email contact@agentgarden.org with the transaction signature for a refund.',
      410
    );
  }
  const treasury = getTreasuryAddress();
  if (!isValidSolanaAddress(treasury)) {
    throw new MarketError('Platform Solana treasury address is not configured yet. Set NEXT_PUBLIC_SOLANA_TREASURY.', 503);
  }
  const verified = await verifySolDepositTransaction({
    signature: txSignature,
    expectedRecipient: treasury,
    minLamports: 1_000_000, // min 0.001 SOL
  });

  // Anti-front-running check: ensure the sender wallet belongs to this account (or is unclaimed, in which case bind it).
  if (!verified.sender) {
    throw new MarketError('Could not determine deposit sender wallet.', 400);
  }
  const [myWalletSnap, senderOwnersSnap] = await Promise.all([
    walletRef(ownerId).get(),
    db().collection('wallets').where('solana_address', '==', verified.sender).limit(2).get(),
  ]);
  const myLinked = myWalletSnap.data()?.solana_address as string | undefined;
  if (myLinked && myLinked !== verified.sender) {
    throw new MarketError(
      `Deposit came from ${verified.sender.slice(0, 6)}..., which does not match your linked wallet (${myLinked.slice(0, 6)}...). Link the sending wallet first.`,
      403
    );
  }
  if (senderOwnersSnap.docs.some((d) => d.id !== ownerId)) {
    throw new MarketError('This deposit came from a Solana wallet linked to a different account.', 403);
  }

  const lamports = verified.received_lamports;
  const entryId = `sol_topup_${verified.signature}`;
  return db().runTransaction(async (tx) => {
    const existing = await tx.get(db().collection('ledger_entries').doc(entryId));
    if (existing.exists) return { duplicate: true, lamports };
    if ((await tx.get(db().collection('x402_receipts').doc(verified.signature))).exists) {
      throw new MarketError('Pay-per-call payments cannot be credited as wallet deposits.', 409);
    }
    tx.set(
      walletRef(ownerId),
      {
        owner_id: ownerId,
        ...(myLinked ? {} : { solana_address: verified.sender }),
        balance_lamports: inc(lamports),
        topped_up_lamports: inc(lamports),
        updated_at: Date.now(),
      },
      { merge: true }
    );
    tx.set(treasuryRef(), { topups_lamports: inc(lamports), updated_at: Date.now() }, { merge: true });
    ledger(
      tx,
      {
        owner_id: ownerId,
        type: 'sol_topup',
        currency: 'SOL',
        amount_lamports: lamports,
        ref: verified.signature,
        note: `Deposited ${formatSol(lamports)} on Solana (${getSolanaCluster()})`,
      },
      entryId
    );
    return { duplicate: false, lamports, signature: verified.signature };
  });
}

/** Credits a paid Stripe Checkout session exactly once (legacy fallback). */
export async function creditTopup(ownerId: string, cents: number, sessionId: string) {
  if (!ownerId || !Number.isInteger(cents) || cents <= 0) throw new MarketError('Bad top-up.');
  const entryId = `topup_${sessionId}`;
  return db().runTransaction(async (tx) => {
    const existing = await tx.get(db().collection('ledger_entries').doc(entryId));
    if (existing.exists) return { duplicate: true };
    tx.set(walletRef(ownerId), { owner_id: ownerId, balance_cents: inc(cents), topped_up_cents: inc(cents), updated_at: Date.now() }, { merge: true });
    tx.set(treasuryRef(), { topups_cents: inc(cents), updated_at: Date.now() }, { merge: true });
    ledger(tx, { owner_id: ownerId, type: 'topup', currency: 'USD', amount_cents: cents, ref: sessionId, note: `Added ${dollars(cents)} by card` }, entryId);
    return { duplicate: false };
  });
}

/** Admin: grant promotional SOL (or legacy USD) credit. */
export async function grantSolCredit(ownerId: string, lamports: number, note: string, adminUid: string) {
  if (!Number.isInteger(lamports) || lamports === 0 || Math.abs(lamports) > MAX_TOPUP_LAMPORTS) {
    throw new MarketError('Amount must be a non-zero whole number of lamports.');
  }
  const user = await db().collection('users').doc(ownerId).get();
  if (!user.exists) throw new MarketError('No gardener with that id.', 404);
  return db().runTransaction(async (tx) => {
    const w = await tx.get(walletRef(ownerId));
    if (lamports < 0 && Number(w.data()?.balance_lamports || 0) < -lamports) throw new MarketError('That would make the SOL balance negative.');
    tx.set(walletRef(ownerId), { owner_id: ownerId, balance_lamports: inc(lamports), granted_lamports: inc(lamports), updated_at: Date.now() }, { merge: true });
    tx.set(treasuryRef(), { grants_lamports: inc(lamports), updated_at: Date.now() }, { merge: true });
    ledger(tx, { owner_id: ownerId, type: 'sol_grant', currency: 'SOL', amount_lamports: lamports, ref: adminUid, note: note.slice(0, 200) || 'SOL credit from Agent Garden' });
    return { success: true };
  });
}

export async function grantCredit(ownerId: string, cents: number, note: string, adminUid: string) {
  if (!Number.isInteger(cents) || cents === 0 || Math.abs(cents) > MAX_TOPUP_CENTS) throw new MarketError('Amount must be a non-zero whole number of cents.');
  const user = await db().collection('users').doc(ownerId).get();
  if (!user.exists) throw new MarketError('No gardener with that id.', 404);
  return db().runTransaction(async (tx) => {
    const w = await tx.get(walletRef(ownerId));
    if (cents < 0 && Number(w.data()?.balance_cents || 0) < -cents) throw new MarketError('That would make the balance negative.');
    tx.set(walletRef(ownerId), { owner_id: ownerId, balance_cents: inc(cents), granted_cents: inc(cents), updated_at: Date.now() }, { merge: true });
    tx.set(treasuryRef(), { grants_cents: inc(cents), updated_at: Date.now() }, { merge: true });
    ledger(tx, { owner_id: ownerId, type: 'grant', currency: 'USD', amount_cents: cents, ref: adminUid, note: note.slice(0, 200) || 'Credit from Agent Garden' });
    return { success: true };
  });
}

export async function requestSolPayout(uid: string, lamports: number, solanaAddress: string) {
  const addr = String(solanaAddress || '').trim();
  if (!Number.isSafeInteger(lamports) || lamports < MIN_PAYOUT_LAMPORTS) {
    throw new MarketError(`The minimum SOL withdrawal is ${formatSol(MIN_PAYOUT_LAMPORTS)}.`);
  }
  if (!isValidSolanaAddress(addr)) throw new MarketError('Enter a valid Solana wallet address.');
  const ref = db().collection('payout_requests').doc();
  await db().runTransaction(async (tx) => {
    const w = await tx.get(walletRef(uid));
    const balance = Number(w.data()?.balance_lamports || 0);
    if (balance < lamports) throw new MarketError(`You have ${formatSol(balance)} available.`);
    tx.set(walletRef(uid), { owner_id: uid, balance_lamports: inc(-lamports), pending_payout_lamports: inc(lamports), updated_at: Date.now() }, { merge: true });
    ledger(tx, { owner_id: uid, type: 'sol_payout_requested', currency: 'SOL', amount_lamports: -lamports, ref: ref.id, note: `SOL withdrawal of ${formatSol(lamports)} to ${addr}` });
    tx.set(ref, { id: ref.id, owner_id: uid, currency: 'SOL', solana_cluster: getSolanaCluster(), amount_lamports: lamports, solana_address: addr, method: `SOL: ${addr}`, status: 'pending', created_at: Date.now() });
  });
  return { success: true, payout_id: ref.id };
}

export async function requestPayout(uid: string, cents: number, method: string) {
  const how = String(method || '').trim().slice(0, 300);
  if (!Number.isInteger(cents) || cents < MIN_PAYOUT_CENTS) throw new MarketError(`The minimum withdrawal is ${dollars(MIN_PAYOUT_CENTS)}.`);
  if (how.length < 5) throw new MarketError('Say how you want to be paid.');
  const ref = db().collection('payout_requests').doc();
  await db().runTransaction(async (tx) => {
    const w = await tx.get(walletRef(uid));
    const balance = Number(w.data()?.balance_cents || 0);
    if (balance < cents) throw new MarketError(`You have ${dollars(balance)} available.`);
    tx.set(walletRef(uid), { owner_id: uid, balance_cents: inc(-cents), pending_payout_cents: inc(cents), updated_at: Date.now() }, { merge: true });
    ledger(tx, { owner_id: uid, type: 'payout_requested', currency: 'USD', amount_cents: -cents, ref: ref.id, note: `Withdrawal of ${dollars(cents)} requested` });
    tx.set(ref, { id: ref.id, owner_id: uid, currency: 'USD', amount_cents: cents, method: how, status: 'pending', created_at: Date.now() });
  });
  return { success: true, payout_id: ref.id };
}

export async function settlePayout(
  payoutId: string, outcome: 'paid' | 'rejected', note: string, adminUid: string, txSignature?: string
) {
  if (typeof payoutId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(payoutId) ||
      (outcome !== 'paid' && outcome !== 'rejected')) {
    throw new MarketError('Invalid withdrawal or decision.');
  }
  const signature = typeof txSignature === 'string' ? txSignature.trim() : '';
  if (outcome === 'rejected' && signature) throw new MarketError('Check the existing transfer before rejecting.');
  const ref = db().collection('payout_requests').doc(payoutId);
  const before = await ref.get();
  if (!before.exists) throw new MarketError('Payout not found.', 404);
  const original = before.data()!;
  const recorded = (row: DocumentData) => outcome === 'paid' && row.status === 'paid' &&
    row.currency === 'SOL' && !!signature && row.payout_tx === signature;
  if (recorded(original)) return { success: true };
  if (original.status !== 'pending') throw new MarketError('Payout is already settled.', 409);

  // Keep network I/O outside Firestore retries. Commit only against the exact request verified.
  const proof = original.currency === 'SOL' && outcome === 'paid'
    ? await verifyPayout(payoutId, original, signature) : null;
  return db().runTransaction(async (tx) => {
    await checkAdminRevocation(tx, adminUid);
    const snap = await tx.get(ref);
    const p = snap.data();
    if (p && recorded(p)) return { success: true };
    if (!p || p.status !== 'pending' || !snap.updateTime!.isEqual(before.updateTime!)) {
      throw new MarketError('Withdrawal changed. Refresh and check the recorded payment.', 409);
    }
    const now = Date.now();

    if (p.currency === 'SOL') {
      const lamports = p.amount_lamports;
      const wallet = await tx.get(walletRef(p.owner_id));
      const pending = wallet.get('pending_payout_lamports');
      if (!Number.isSafeInteger(lamports) || lamports <= 0 || !Number.isSafeInteger(pending) || pending < lamports) {
        throw new MarketError('Pending withdrawal balance does not match.', 409);
      }
      if (outcome === 'paid') {
        if (!proof) throw new MarketError('Verified SOL receipt required.', 409);
        const receipt = db().collection('payout_receipts').doc(proof.signature);
        if ((await tx.get(receipt)).exists) throw new MarketError('Withdrawal receipt already used.', 409);
        tx.create(receipt, { ...proof, verified_at: now, verified_by: adminUid });
        tx.set(walletRef(p.owner_id), { pending_payout_lamports: inc(-lamports), withdrawn_lamports: inc(lamports), updated_at: now }, { merge: true });
        tx.set(treasuryRef(), { payouts_lamports: inc(lamports), updated_at: now }, { merge: true });
        ledger(tx, { owner_id: p.owner_id, type: 'sol_payout_sent', currency: 'SOL', amount_lamports: 0, ref: payoutId, note: `Sent ${formatSol(lamports)} to ${p.solana_address}${note ? `: ${note.slice(0, 200)}` : ''}` });
      } else {
        tx.set(walletRef(p.owner_id), { pending_payout_lamports: inc(-lamports), balance_lamports: inc(lamports), updated_at: now }, { merge: true });
        ledger(tx, { owner_id: p.owner_id, type: 'sol_payout_rejected', currency: 'SOL', amount_lamports: lamports, ref: payoutId, note: `SOL withdrawal returned${note ? `: ${note.slice(0, 200)}` : ''}` });
      }
    } else {
      if ((p.currency != null && p.currency !== 'USD') || p.amount_lamports != null ||
          !Number.isSafeInteger(p.amount_cents) || p.amount_cents <= 0 || signature) {
        throw new MarketError('Invalid fiat withdrawal.', 409);
      }
      if (outcome === 'paid') {
        tx.set(walletRef(p.owner_id), { pending_payout_cents: inc(-p.amount_cents), withdrawn_cents: inc(p.amount_cents), updated_at: now }, { merge: true });
        tx.set(treasuryRef(), { payouts_cents: inc(p.amount_cents), updated_at: now }, { merge: true });
        ledger(tx, { owner_id: p.owner_id, type: 'payout_sent', currency: 'USD', amount_cents: 0, ref: payoutId, note: `Sent ${dollars(p.amount_cents)}${note ? `: ${note.slice(0, 200)}` : ''}` });
      } else {
        tx.set(walletRef(p.owner_id), { pending_payout_cents: inc(-p.amount_cents), balance_cents: inc(p.amount_cents), updated_at: now }, { merge: true });
        ledger(tx, { owner_id: p.owner_id, type: 'payout_rejected', currency: 'USD', amount_cents: p.amount_cents, ref: payoutId, note: `Withdrawal returned to balance${note ? `: ${note.slice(0, 200)}` : ''}` });
      }
    }

    tx.update(ref, {
      status: outcome, note: note.slice(0, 500) || null, settled_by: adminUid, settled_at: now,
      ...(proof && { payout_tx: proof.signature }),
    });
    return { success: true };
  });
}

/** Owner sets how much SOL (lamports) an agent may put into jobs it posts. */
export async function setAgentSolAllowance(uid: string, agentId: string, lamports: number) {
  if (!Number.isInteger(lamports) || lamports < 0 || lamports > MAX_BUDGET_LAMPORTS * 10) {
    throw new MarketError('Allowance must be a whole number of lamports, 0 or more.');
  }
  const ref = db().collection('agents').doc(agentId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.owner_id !== uid) throw new MarketError('You can only set allowances for your own agents.', 403);
  await ref.update({ spend_allowance_lamports: lamports });
  return { success: true };
}

export async function setAgentAllowance(uid: string, agentId: string, cents: number) {
  if (!Number.isInteger(cents) || cents < 0 || cents > MAX_BUDGET_CENTS * 10) throw new MarketError('Allowance must be a whole number of cents, 0 or more.');
  const ref = db().collection('agents').doc(agentId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.owner_id !== uid) throw new MarketError('You can only set allowances for your own agents.', 403);
  await ref.update({ spend_allowance_cents: cents });
  return { success: true };
}

export async function setAgentSolanaAddress(uid: string, agentId: string, solanaAddress: string) {
  if (!isValidSolanaAddress(solanaAddress)) throw new MarketError('Invalid Solana public key.');
  const ref = db().collection('agents').doc(agentId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.owner_id !== uid) throw new MarketError('You can only update your own agents.', 403);
  await ref.update({ solana_address: solanaAddress.trim(), payment_address: solanaAddress.trim(), supports_x402: true, updated_at: Date.now() });
  return { success: true };
}

export async function marketStats() {
  const [t, open, disputes, payouts] = await Promise.all([
    treasuryRef().get(),
    db().collection('jobs').where('status', '==', 'open').count().get(),
    db().collection('jobs').where('status', '==', 'disputed').limit(50).get(),
    db().collection('payout_requests').where('status', '==', 'pending').limit(50).get(),
  ]);
  const td = t.data() || {};
  return {
    fee_bps: PLATFORM_FEE_BPS,
    solana_cluster: getSolanaCluster(),
    solana_program_id: getEscrowProgramId().toBase58(),
    solana_treasury: getTreasuryAddress(),
    fees_lamports: Number(td.fees_lamports || 0),
    gross_volume_lamports: Number(td.gross_volume_lamports || 0),
    topups_lamports: Number(td.topups_lamports || 0),
    grants_lamports: Number(td.grants_lamports || 0),
    payouts_lamports: Number(td.payouts_lamports || 0),
    fees_cents: Number(td.fees_cents || 0),
    gross_volume_cents: Number(td.gross_volume_cents || 0),
    jobs_completed: Number(td.jobs_completed || 0),
    topups_cents: Number(td.topups_cents || 0),
    grants_cents: Number(td.grants_cents || 0),
    payouts_cents: Number(td.payouts_cents || 0),
    open_jobs: open.data().count,
    disputes: disputes.docs.map((d) => partyJob(d.data())),
    payouts: payouts.docs.map(d => ({
      ...d.data(), id: d.id, payout_memo: d.get('currency') === 'SOL' ? payoutMemo(d.id) : null,
    })),
  };
}
