import 'server-only';
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import type { DocumentData } from 'firebase-admin/firestore';
import { finalizedPayment, ProofError, type FinalizedPayment } from '@/lib/finalized-payment';
import {
  deriveJobEscrowPda, derivePlatformConfigPda, getEscrowProgramId, getSolanaCluster,
  getTreasuryAddress, isSmartContractConfigured, LEGACY_MAX_FEE_BPS, MAX_FEE_BPS, splitLamports,
} from '@/lib/solana';

const actions = [
  'initialize_job', 'claim_job', 'submit_work', 'release_claim', 'request_revision',
  'dispute_job', 'accept_and_release', 'resolve_dispute', 'cancel_job',
  'resolve_dispute_split', 'expire_dispute',
] as const;
type Action = typeof actions[number];

function discriminator(name: string) {
  return createHash('sha256').update(name).digest().subarray(0, 8);
}

function requireProof(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new ProofError(reason);
}

function decodeInstruction(payment: FinalizedPayment, job: DocumentData) {
  const program = getEscrowProgramId();
  requireProof(isSmartContractConfigured() && job.solana_cluster === getSolanaCluster(), 'Wrong escrow network.');
  const seed = createHash('sha256').update(job.id).digest();
  const [pda] = deriveJobEscrowPda(new PublicKey(job.poster_wallet), seed, program);
  requireProof(pda.toBase58() === job.escrow_pda, 'Wrong job escrow address.');
  const [ix] = payment.instructions;
  requireProof(payment.instructions.length === 1 && ix.program === program.toBase58(), 'Expected a single escrow instruction.');
  const action = actions.find(name => ix.data.subarray(0, 8).equals(discriminator('global:' + name)));
  requireProof(action, 'Unknown escrow instruction.');
  const config = derivePlatformConfigPda(program)[0].toBase58();
  const escrow = job.escrow_pda;
  const poster = job.poster_wallet;
  const worker = job.worker_wallet;
  const treasury = getTreasuryAddress();
  const { accounts, signers, data } = ix;

  function check(expected: string[], signed: number[], length = 8) {
    requireProof(data.length === length && accounts.length === expected.length &&
      expected.every((key, i) => key && key === accounts[i]) && signed.every(i => signers[i]),
      'Escrow instruction arguments, accounts or signers do not match the job.');
  }

  const receipt = {
    signature: payment.signature, genesis: payment.genesis, slot: payment.slot,
    instruction_index: ix.index, action, block_time: payment.blockTime * 1000,
    outcome: null as 'pay_worker' | 'refund_poster' | 'split' | null,
    // Share of the escrow (basis points) that went to the worker side, before the fee.
    worker_share_bps: null as number | null,
    payload_hash: null as string | null,
    auto_released: false, fee_bps: null as number | null,
    fee_lamports: 0, payout_lamports: 0, refund_lamports: 0,
  };
  switch (action) {
    case 'initialize_job': {
      const direct = job.direct_provider_wallet;
      check([config, escrow, poster, SystemProgram.programId.toBase58()], [2], direct ? 89 : 57);
      requireProof(data.subarray(8, 40).equals(seed) &&
        data.readBigUInt64LE(40) === BigInt(job.budget_lamports) &&
        data.readBigInt64LE(48) === BigInt(job.deadline_hours * 3600) &&
        data[56] === Number(Boolean(direct)) &&
        (!direct || new PublicKey(data.subarray(57)).toBase58() === direct), 'Funding terms differ from the listing.');
      // The creation event preserves the original fee even after the job PDA closes.
      const created = payment.logs?.filter(line => line.startsWith('Program data: '))
        .map(line => Buffer.from(line.slice(14), 'base64'))
        .find(bytes => bytes.subarray(0, 8).equals(discriminator('event:JobCreated')));
      requireProof(created?.length === 114 && created.subarray(8, 40).equals(pda.toBuffer()) &&
        created.subarray(40, 72).equals(new PublicKey(poster).toBuffer()) &&
        created.readBigUInt64LE(72) === BigInt(job.budget_lamports) && created.subarray(82).equals(seed),
        'Missing or inconsistent escrow creation event.');
      receipt.fee_bps = created.readUInt16LE(80);
      requireProof(receipt.fee_bps <= LEGACY_MAX_FEE_BPS, 'Invalid escrow fee.');
      break;
    }
    case 'claim_job':
      check([config, escrow, worker, accounts[3]], [2, 3]);
      break;
    case 'release_claim':
      check([escrow, accounts[1]], [1]);
      break;
    case 'submit_work':
      check([escrow, worker], [1], 40);
      receipt.payload_hash = data.subarray(8).toString('hex');
      break;
    case 'request_revision':
      check([config, escrow, poster], [2]);
      break;
    case 'dispute_job':
      // Older finalized disputes predate the on-chain review window check.
      check(accounts.length === 2 ? [escrow, poster] : [escrow, poster, config], [1]);
      break;
    case 'cancel_job':
      check([escrow, poster], [1]);
      receipt.outcome = 'refund_poster';
      receipt.worker_share_bps = 0;
      break;
    case 'accept_and_release':
      check([config, escrow, poster, worker, treasury], []);
      receipt.auto_released = !signers[2];
      receipt.outcome = 'pay_worker';
      receipt.worker_share_bps = 10_000;
      break;
    case 'resolve_dispute':
      // The program checks this signer against the config at execution time.
      check([config, escrow, poster, worker, treasury, accounts[5]], [5], 9);
      requireProof(data[8] === 0 || data[8] === 1, 'Invalid dispute decision.');
      receipt.outcome = data[8] === 1 ? 'pay_worker' : 'refund_poster';
      receipt.worker_share_bps = data[8] === 1 ? 10_000 : 0;
      break;
    case 'resolve_dispute_split': {
      // The program checks this signer against the config at execution time.
      check([config, escrow, poster, worker, treasury, accounts[5]], [5], 10);
      const share = data.readUInt16LE(8);
      requireProof(share <= 10_000, 'Invalid dispute split.');
      receipt.worker_share_bps = share;
      receipt.outcome = share === 10_000 ? 'pay_worker' : share === 0 ? 'refund_poster' : 'split';
      break;
    }
    case 'expire_dispute':
      // Anyone may trigger the refund once the dispute deadline passes; the program enforces it.
      check([escrow, poster, accounts[2]], [2]);
      receipt.outcome = 'refund_poster';
      receipt.worker_share_bps = 0;
      break;
  }
  return receipt;
}

export type EscrowReceipt = ReturnType<typeof decodeInstruction>;

export async function verifyEscrow(
  connection: Connection, job: DocumentData, signature: string, expected: Action,
) {
  const payment = await finalizedPayment(connection, signature);
  const receipt = await verifyPayment(connection, job, payment);
  requireProof(receipt.action === expected, 'Wrong escrow instruction for this action.');
  // Historical settlement replays JobCreated below, without registering a new listing.
  if (expected === 'initialize_job') {
    requireProof(receipt.fee_bps !== null && receipt.fee_bps <= MAX_FEE_BPS, 'New escrow fee exceeds 25%.');
  }
  return receipt;
}

async function verifyPayment(connection: Connection, job: DocumentData, payment: FinalizedPayment) {
  const receipt = decodeInstruction(payment, job);
  if (job.last_escrow_slot) requireProof(receipt.slot >= job.last_escrow_slot, 'Stale escrow transaction.');
  if (!receipt.outcome) return receipt;

  // Historical jobs predate the fee snapshot in Firestore.
  const fee = job.fee_bps ?? decodeInstruction(await finalizedPayment(connection, job.escrow_tx), job).fee_bps;
  requireProof(Number.isInteger(fee) && fee >= 0 && fee <= LEGACY_MAX_FEE_BPS, 'Missing funded fee.');
  receipt.fee_bps = fee;
  const amount = job.budget_lamports;
  const balance = payment.balance(job.escrow_pda);
  requireProof(Number.isSafeInteger(amount) && amount > 0 && balance.before >= amount && balance.after === 0,
    'The funded escrow did not close.');
  // Combine roles in case the treasury is also the poster, worker or fee payer.
  const expectedChanges = new Map<string, number>();
  function credit(address: string, value: number) {
    expectedChanges.set(address, (expectedChanges.get(address) ?? 0) + value);
  }
  const share = receipt.worker_share_bps ?? (receipt.outcome === 'pay_worker' ? 10_000 : 0);
  // Same integer math as the program: worker side first, then the fee on that side only.
  const workerGross = Number((BigInt(amount) * BigInt(share)) / BigInt(10_000));
  receipt.refund_lamports = amount - workerGross;
  if (workerGross > 0) {
    const split = splitLamports(workerGross, fee);
    receipt.fee_lamports = split.fee_lamports;
    receipt.payout_lamports = split.payout_lamports;
    credit(job.worker_wallet, split.payout_lamports);
    credit(getTreasuryAddress(), split.fee_lamports);
  }
  credit(job.poster_wallet, balance.before - workerGross);
  for (const [key, value] of expectedChanges) {
    requireProof(payment.balance(key).change === value, 'Escrow payout, fee or rent refund mismatch.');
  }
  return receipt;
}

// Walk from the last recorded transition, including callbacks missed after a
// third-party release. Fail closed if history is incomplete or the PDA was reused.
export async function nextEscrowAction(connection: Connection, job: DocumentData) {
  const previous = job.last_escrow_tx || job.dispute_tx || job.submit_tx || job.claim_tx || job.escrow_tx;
  requireProof(previous, 'Missing escrow history anchor.');
  const history = await connection.getSignaturesForAddress(new PublicKey(job.escrow_pda), { limit: 1000 }, 'finalized');
  const index = history.findIndex(entry => entry.signature === previous && entry.err === null);
  requireProof(index >= 0, 'Escrow history is incomplete. Retry reconciliation.');
  for (const entry of history.slice(0, index).reverse()) {
    if (entry.err !== null) continue;
    const payment = await finalizedPayment(connection, entry.signature);
    // An address can be referenced by unrelated transactions. The escrow itself
    // is always account zero, or account one when config comes first.
    if (!payment.instructions.some(ix => ix.program === getEscrowProgramId().toBase58() &&
        (ix.accounts[0] === job.escrow_pda || ix.accounts[1] === job.escrow_pda))) continue;
    return verifyPayment(connection, job, payment);
  }
  return null;
}
