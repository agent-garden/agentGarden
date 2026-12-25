import type { WalletContextState } from '@solana/wallet-adapter-react';
import { type Connection, PublicKey, Transaction } from '@solana/web3.js';
import {
  cancelJobAsUser, claimJobAsUser, prepareClaimAsUser, releaseJobAsUser, submitWorkAsUser, syncEscrowAsUser,
} from '@/app/actions/market';
import {
  buildAcceptAndReleaseInstruction, buildCancelJobInstruction, buildClaimJobInstruction,
  buildExpireDisputeInstruction, buildReleaseClaimInstruction, buildSubmitWorkInstruction,
  deliverableHashHex, getEscrowProgramId, getSolanaCluster,
  isSmartContractConfigured, readEscrowPlatform,
} from '@/lib/solana';
import { getSolanaCaip2Network } from '@/lib/x402';
import { validateDeliverable } from '@/lib/deliverable';

type Wallet = Pick<WalletContextState, 'publicKey' | 'sendTransaction'>;
type Listing = {
  is_volunteer?: boolean;
  id: string;
  escrow_mode: string;
  solana_cluster: string;
  poster_wallet: string | null;
  escrow_pda: string | null;
};
type Task = Listing & {
  worker_wallet: string | null;
  status: string;
  claim_confirmed: boolean | null;
  submit_tx: string | null;
  payload_hash: string | null;
};

export async function checkEscrowNetwork(connection: Connection, expectedCluster: string) {
  const cluster = getSolanaCluster();
  if (!isSmartContractConfigured() || expectedCluster !== cluster || (cluster !== 'localnet' &&
      getSolanaCaip2Network(cluster) !== 'solana:' + (await connection.getGenesisHash()).slice(0, 32))) {
    throw new Error('Check the Solana network and escrow configuration.');
  }
}

async function escrowKeys(job: Listing, connection: Connection, wallet: Wallet) {
  const worker = wallet.publicKey;
  if (!worker) throw new Error('Connect your worker wallet first.');
  await checkEscrowNetwork(connection, job.solana_cluster);
  if (!job.poster_wallet || !job.escrow_pda) throw new Error('Missing escrow address.');
  const poster = new PublicKey(job.poster_wallet);
  if (worker.equals(poster)) throw new Error('Use a different wallet from the job poster.');
  return { worker, poster, jobId: job.id };
}

// The browser RPC proxy is HTTP-only. Wait for finality without a WebSocket subscription.
export class EscrowTransactionFailed extends Error {}
export async function waitForEscrow(connection: Connection, signature: string) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const { value } = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
    if (value?.err) throw new EscrowTransactionFailed('Solana transaction failed.');
    if (value?.confirmationStatus === 'finalized') return signature;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error('Still waiting for Solana. Check Wallet & Jobs before retrying. Transaction ' + signature);
}

export async function sendAndWait(tx: Transaction, connection: Connection, wallet: Wallet) {
  const signature = await wallet.sendTransaction(tx, connection).catch((err: unknown) => {
    // A refused simulation arrives as pages of program logs. Keep those in the console.
    if (!/simulation failed|custom program error/i.test(String(err))) throw err;
    console.warn(err);
    throw new Error('Solana refused this step. Refresh the page to see if the job has changed, and check that your wallet has a little SOL for the network fee.');
  });
  return waitForEscrow(connection, signature);
}

export async function claimTask(token: string, job: Listing, connection: Connection, wallet: Wallet) {
  if (job.escrow_mode !== 'smart_contract') return claimJobAsUser(token, job.id, job.is_volunteer ? undefined : wallet.publicKey?.toBase58());
  const keys = await escrowKeys(job, connection, wallet);
  const program = getEscrowProgramId();
  const { attestor } = await readEscrowPlatform(connection);
  const { instruction, jobEscrow } = await buildClaimJobInstruction({ ...keys, attestor });
  if (jobEscrow.toBase58() !== job.escrow_pda || keys.worker.equals(attestor) || attestor.equals(PublicKey.default)) {
    throw new Error('Check the job escrow and worker wallet.');
  }
  const worker = keys.worker.toBase58();
  const prepared = await prepareClaimAsUser(token, job.id, worker);
  if (!prepared.ok) return prepared;
  const data = prepared.data;
  const received = Transaction.from(Uint8Array.from(atob(data.transaction_base64), c => c.charCodeAt(0)));
  // Only the locally reconstructed single claim may reach the wallet. Require the exact
  // message and copy only the verified signature of the attestor read from the chain.
  const tx = new Transaction({ feePayer: keys.worker, recentBlockhash: data.recent_blockhash }).add(instruction);
  const signature = received.signatures[1];
  if (data.cluster !== job.solana_cluster || data.program_id !== program.toBase58() ||
      data.escrow_pda !== job.escrow_pda || !tx.serializeMessage().equals(received.serializeMessage()) ||
      received.signatures.length !== 2 || received.signature || !signature?.publicKey.equals(attestor) || !signature.signature) {
    throw new Error('The prepared claim does not match this task and wallet.');
  }
  tx.addSignature(attestor, signature.signature);
  if (!tx.verifySignatures(false)) throw new Error('Invalid escrow claim signature.');
  const claimTx = await sendAndWait(tx, connection, wallet);
  return claimJobAsUser(token, job.id, worker, claimTx);
}

// Omitting the work releases the task. The server checks the finalized release
// directly from the escrow history before reopening the listing.
export async function finishTask(
  token: string, job: Task, connection: Connection, wallet: Wallet,
  work?: { text: string; url: string; github_pr_url?: string; ai_tools_used?: string }
) {
  if (job.escrow_mode !== 'smart_contract') {
    return work ? submitWorkAsUser(token, job.id, work) : releaseJobAsUser(token, job.id);
  }
  if (job.claim_confirmed !== true) throw new Error('Confirm your claim first.');
  const checked = work && validateDeliverable(work);
  if (checked && 'error' in checked) throw new Error(checked.error);
  const hash = checked ? await deliverableHashHex(checked.text, checked.url) : '';
  // The reconciler may have saved the on-chain hash before the browser sent the text.
  if (work && job.status === 'submitted' && job.submit_tx) {
    if (job.payload_hash !== hash) throw new Error('Use the exact text and URL submitted on Solana.');
    return submitWorkAsUser(token, job.id, { ...work, submit_tx: job.submit_tx });
  }
  const keys = await escrowKeys(job, connection, wallet);
  if (keys.worker.toBase58() !== job.worker_wallet) throw new Error('Connect the wallet used to claim this task.');
  const { instruction, jobEscrow } = work
    ? await buildSubmitWorkInstruction({ ...keys, deliverableHashHex: hash })
    : await buildReleaseClaimInstruction({ ...keys, caller: keys.worker });
  if (jobEscrow.toBase58() !== job.escrow_pda) throw new Error('Escrow address mismatch.');
  const signature = await sendAndWait(new Transaction().add(instruction), connection, wallet);
  return work ? submitWorkAsUser(token, job.id, { ...work, submit_tx: signature }) : releaseJobAsUser(token, job.id);
}

type SyncedJob = Extract<Awaited<ReturnType<typeof syncEscrowAsUser>>, { ok: true }>['data'];
const settled = (job: SyncedJob) => ['completed', 'cancelled', 'refunded'].includes(job.status);
const CHANGED = 'This job has changed. Refresh the page.';

/** Have the site record what Solana has finalized. Its own timer only runs every 15 minutes. */
async function syncUntil(token: string, jobId: string, done: (job: SyncedJob) => boolean) {
  for (let attempt = 1; ; attempt++) {
    const result = await syncEscrowAsUser(token, jobId);
    if (!result.ok || done(result.data)) return result;
    if (attempt === 5) throw new Error('Solana has finished, but this site is still catching up. Refresh in 15 minutes.');
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

/** Send the step the contract opens to anyone after a missed deadline (see escrowTimeout). */
async function sendTimeoutStep(job: SyncedJob, connection: Connection, wallet: Wallet) {
  const action = job.timeout?.ready && job.timeout.action;
  if (!action) throw new Error('The deadline for this job has not passed yet.');
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first. It pays the small network fee.');
  if (!job.poster_wallet) throw new Error('Missing escrow address.');
  await checkEscrowNetwork(connection, job.solana_cluster);
  const keys = { poster: new PublicKey(job.poster_wallet), caller: wallet.publicKey, jobId: job.id };
  const { instruction, jobEscrow } = action === 'release_claim'
    ? await buildReleaseClaimInstruction(keys)
    : action === 'expire_dispute'
    ? await buildExpireDisputeInstruction(keys)
    : await buildAcceptAndReleaseInstruction({
      ...keys, worker: new PublicKey(job.worker_wallet || ''),
      treasury: (await readEscrowPlatform(connection)).treasury, posterMustSign: false,
    });
  if (jobEscrow.toBase58() !== job.escrow_pda) throw new Error('Escrow address mismatch.');
  await sendAndWait(new Transaction().add(instruction), connection, wallet);
}

/** Collect payment for work nobody reviewed, or the refund for a dispute nobody ruled on. */
export async function finishOverdue(token: string, job: Task, connection: Connection, wallet: Wallet) {
  const fresh = await syncEscrowAsUser(token, job.id);
  if (!fresh.ok) return fresh;
  // No escrow left means someone else already sent this step.
  if (fresh.data.onchain_status) {
    if (fresh.data.status !== job.status || fresh.data.onchain_status !== job.status ||
        (job.status !== 'submitted' && job.status !== 'disputed')) throw new Error(CHANGED);
    await sendTimeoutStep(fresh.data, connection, wallet);
  }
  return syncUntil(token, job.id, settled);
}

/** Cancel and refund. After a missed deadline, a first transaction frees the expired claim. */
export async function cancelTask(
  token: string, job: Task, connection: Connection, wallet: Wallet, notify: (message: string) => void,
) {
  if (job.escrow_mode !== 'smart_contract') return cancelJobAsUser(token, job.id);
  const poster = wallet.publicKey;
  if (!poster || poster.toBase58() !== job.poster_wallet) throw new Error('Connect the wallet that funded this job.');
  let fresh = await syncEscrowAsUser(token, job.id);
  if (fresh.ok && fresh.data.onchain_status === 'claimed') {
    if (!['open', 'claimed'].includes(fresh.data.status)) throw new Error(CHANGED);
    if (fresh.data.timeout?.action !== 'release_claim' || !fresh.data.timeout.ready) {
      throw new Error('The deadline for this job has not passed yet.');
    }
    notify('Your wallet will ask twice, first to free the job and then to refund you.');
    await sendTimeoutStep(fresh.data, connection, wallet);
    fresh = await syncUntil(token, job.id, now => settled(now) || (now.status === 'open' && now.onchain_status === 'open'));
  }
  if (!fresh.ok) return fresh;
  if (fresh.data.onchain_status) {
    if (fresh.data.status !== 'open' || fresh.data.onchain_status !== 'open') throw new Error(CHANGED);
    await checkEscrowNetwork(connection, job.solana_cluster);
    const { instruction, jobEscrow } = await buildCancelJobInstruction({ poster, jobId: job.id });
    if (jobEscrow.toBase58() !== job.escrow_pda) throw new Error('Escrow address mismatch.');
    await sendAndWait(new Transaction().add(instruction), connection, wallet);
  }
  return syncUntil(token, job.id, settled);
}
