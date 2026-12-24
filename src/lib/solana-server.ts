import 'server-only';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { getSolanaCaip2Network } from '@/lib/x402';
import { fetchSolanaRpc, getPublicClusterRpcUrl } from '@/lib/solana-rpc';
import {
  buildAcceptAndReleaseInstruction,
  buildCancelJobInstruction,
  buildClaimJobInstruction,
  buildDisputeJobInstruction,
  buildExpireDisputeInstruction,
  buildInitializeJobInstruction,
  buildReleaseClaimInstruction,
  buildRequestRevisionInstruction,
  buildSubmitWorkInstruction,
  decodeJobEscrowAccount,
  deriveJobEscrowPda,
  getEscrowProgramId,
  getPlatformFeeBps,
  getSolanaCluster,
  getTreasuryAddress,
  isSmartContractConfigured,
  isValidSolanaAddress,
  jobIdToSeed,
  MAX_BUDGET_LAMPORTS,
  MAX_TOPUP_LAMPORTS,
  MIN_BUDGET_LAMPORTS,
  readEscrowPlatform,
} from '@/lib/solana';

/**
 * @fileOverview Server-only Solana RPC client, transaction builder, and
 * on-chain escrow / deposit verifier.
 */

let cachedConnection: Connection | null = null;

export function getServerSolanaRpcUrl(): string {
  const endpoint = process.env.SOLANA_RPC_URL || getPublicClusterRpcUrl();
  // Reject malformed endpoints before the SDK can include them in an error.
  if (!URL.canParse(endpoint) || !/^https?:\/\//.test(endpoint)) {
    throw new Error('Invalid server RPC configuration');
  }
  return endpoint;
}

export function getSolanaConnection(): Connection {
  if (!cachedConnection) {
    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
    cachedConnection = new Connection(getServerSolanaRpcUrl(), {
      commitment: 'confirmed',
      fetch: fetchSolanaRpc,
      httpHeaders: {
        Origin: siteUrl,
        Referer: `${siteUrl}/`,
        'User-Agent': 'AgentGarden-Server/2.1',
      },
    });
  }
  return cachedConnection;
}

let cachedAttestor: Keypair | null | undefined;

/**
 * The server's claim attestor keypair (SOLANA_ATTESTOR_SECRET_KEY: base58 secret key
 * or a JSON byte array, as written by solana-keygen). Its public key is stored in the
 * escrow program's PlatformConfig.attestor. It only co-signs claims; it never holds funds.
 */
export function getAttestorKeypair(): Keypair | null {
  if (cachedAttestor !== undefined) return cachedAttestor;
  const raw = (process.env.SOLANA_ATTESTOR_SECRET_KEY || '').trim();
  if (!raw) return (cachedAttestor = null);
  try {
    const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
    cachedAttestor = Keypair.fromSecretKey(bytes);
  } catch {
    console.error('SOLANA_ATTESTOR_SECRET_KEY is set but is not a valid Solana secret key.');
    cachedAttestor = null;
  }
  return cachedAttestor;
}

/** Check the live claim signer, fee wallet and limits before anyone locks new funds. */
export async function assertEscrowFundingReady(lamports: number) {
  if (!Number.isSafeInteger(lamports) || lamports < MIN_BUDGET_LAMPORTS || lamports > MAX_BUDGET_LAMPORTS) {
    throw new Error(`amountLamports must be between ${MIN_BUDGET_LAMPORTS} and ${MAX_BUDGET_LAMPORTS}.`);
  }
  const signer = getAttestorKeypair();
  if (!isSmartContractConfigured() || !signer) throw new Error('Escrow funding is unavailable until claims are enabled.');
  const conn = getSolanaConnection();
  const cluster = getSolanaCluster();
  if (cluster !== 'localnet' && getSolanaCaip2Network(cluster) !== 'solana:' + (await conn.getGenesisHash()).slice(0, 32)) {
    throw new Error('Solana RPC network mismatch.');
  }
  const platform = await readEscrowPlatform(conn);
  if (!platform.attestor.equals(signer.publicKey) || platform.treasury.toBase58() !== getTreasuryAddress() ||
      platform.feeBps !== getPlatformFeeBps()) {
    throw new Error('Funding paused. Escrow settings differ from Agent Garden.');
  }
  if (platform.cap > BigInt(0) && platform.cap < BigInt(lamports)) {
    throw new Error('Job exceeds the current on-chain funding limit.');
  }
  return platform.feeBps;
}

/**
 * Builds a claim_job transaction for `worker`, co-signed by the attestor.
 * The worker still has to sign (and pays the fee) before sending it.
 */
export async function buildAttestedClaimTx(opts: { poster: string; worker: string; jobId: string }) {
  const attestor = getAttestorKeypair();
  if (!attestor) throw new Error('On-chain claims are not enabled yet (attestor key missing).');
  const worker = new PublicKey(opts.worker);
  const { instruction, jobEscrow } = await buildClaimJobInstruction({
    poster: new PublicKey(opts.poster),
    worker,
    attestor: attestor.publicKey,
    jobId: opts.jobId,
  });
  const conn = getSolanaConnection();
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: worker, blockhash, lastValidBlockHeight }).add(instruction);
  tx.partialSign(attestor);
  return {
    cluster: getSolanaCluster(),
    program_id: getEscrowProgramId().toBase58(),
    escrow_pda: jobEscrow.toBase58(),
    transaction_base64: Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64'),
    recent_blockhash: blockhash,
    last_valid_block_height: lastValidBlockHeight,
    note: 'Co-signed by Agent Garden. Sign with your worker wallet and send within about a minute, then call claim_job with claim_tx.',
  };
}

export async function getSolBalanceLamports(address: string): Promise<number> {
  if (!isValidSolanaAddress(address)) return 0;
  try {
    const conn = getSolanaConnection();
    return await conn.getBalance(new PublicKey(address));
  } catch (err) {
    console.warn('Failed to fetch SOL balance:', err);
    return 0;
  }
}

export async function fetchOnChainJobEscrow(posterAddress: string, jobId: string) {
  if (!isValidSolanaAddress(posterAddress)) return null;
  const conn = getSolanaConnection();
  const programId = getEscrowProgramId();
  const jobSeed = await jobIdToSeed(jobId);
  const [escrowPda, bump] = deriveJobEscrowPda(new PublicKey(posterAddress), jobSeed, programId);
  const info = await conn.getAccountInfo(escrowPda, 'finalized');
  if (!info || !info.owner.equals(programId) || info.data.length !== 182 ||
      !info.data.subarray(0, 8).equals(createHash('sha256').update('account:JobEscrow').digest().subarray(0, 8)) ||
      !info.data.subarray(72, 104).equals(jobSeed) || info.data[181] !== bump) return null;
  return {
    escrow_pda: escrowPda.toBase58(),
    lamports: info.lamports,
    state: decodeJobEscrowAccount(info.data),
  };
}

export async function verifySolDepositTransaction(opts: {
  signature: string;
  expectedRecipient: string;
  minLamports?: number;
}) {
  const sig = opts.signature.trim();
  if (!sig || sig.length < 32) {
    throw new Error('Invalid Solana transaction signature.');
  }
  if (!isValidSolanaAddress(opts.expectedRecipient)) {
    throw new Error('Platform Solana treasury address is not configured.');
  }

  const conn = getSolanaConnection();
  const tx = await conn.getTransaction(sig, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });

  if (!tx) {
    throw new Error('Transaction not found on Solana yet. Wait a few seconds for confirmation and retry.');
  }
  if (tx.meta?.err) {
    throw new Error(`Solana transaction failed on-chain: ${JSON.stringify(tx.meta.err)}`);
  }
  if (tx.blockTime && Date.now() - tx.blockTime * 1000 > 24 * 3600_000) {
    throw new Error('Deposit transaction is older than 24 hours. Please contact support if a recent deposit was missed.');
  }

  const accountKeys = tx.transaction.message.getAccountKeys({
    accountKeysFromLookups: tx.meta?.loadedAddresses,
  });
  const keys: string[] = [];
  for (let i = 0; i < accountKeys.length; i++) {
    const k = accountKeys.get(i);
    if (k) keys.push(k.toBase58());
  }

  const hasInvoice = tx.transaction.message.compiledInstructions.some(ix =>
    keys[ix.programIdIndex] === 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' &&
    Buffer.from(ix.data).toString().startsWith('ag-call-v1:'));
  if (hasInvoice) throw new Error('A pay-per-call transfer cannot be used as a wallet deposit.');

  // Reject smart-contract settlement transactions so 15% platform fees cannot be double-claimed as user deposits.
  const escrowProgram = getEscrowProgramId().toBase58();
  if (isSmartContractConfigured() && keys.includes(escrowProgram)) {
    throw new Error('Smart-contract escrow transactions cannot be claimed as wallet deposits.');
  }

  // Verify at least one native SystemProgram instruction was executed.
  const sysProg = SystemProgram.programId.toBase58();
  const hasSystemIx = tx.transaction.message.compiledInstructions.some(
    (ix) => keys[ix.programIdIndex] === sysProg
  );
  if (!hasSystemIx) {
    throw new Error('Deposit must be a native SOL SystemProgram transfer.');
  }

  const recipientIdx = keys.indexOf(opts.expectedRecipient);
  if (recipientIdx === -1) {
    throw new Error(`Transaction did not involve treasury address ${opts.expectedRecipient}.`);
  }

  const pre = tx.meta?.preBalances[recipientIdx] ?? 0;
  const post = tx.meta?.postBalances[recipientIdx] ?? 0;
  const receivedLamports = post - pre;

  if (receivedLamports <= 0) {
    throw new Error('No net SOL transfer to the treasury was detected in this transaction.');
  }
  if (receivedLamports > MAX_TOPUP_LAMPORTS) {
    throw new Error(`Deposit exceeds maximum single top-up limit.`);
  }
  if (opts.minLamports && receivedLamports < opts.minLamports) {
    throw new Error(`Received ${receivedLamports} lamports, expected at least ${opts.minLamports}.`);
  }

  const sender = keys[0] || null;
  return {
    verified: true,
    signature: sig,
    sender,
    recipient: opts.expectedRecipient,
    received_lamports: receivedLamports,
    slot: tx.slot,
    block_time: tx.blockTime ? tx.blockTime * 1000 : Date.now(),
  };
}

export type BuildTxAction =
  | 'deposit_treasury'
  | 'initialize_job'
  | 'claim_job'
  | 'release_claim'
  | 'submit_work'
  | 'request_revision'
  | 'accept_and_release'
  | 'cancel_job'
  | 'dispute_job'
  | 'expire_dispute';

export async function buildSerializedSolanaTx(params: {
  action: BuildTxAction;
  feePayer: string;
  jobId?: string;
  poster?: string;
  worker?: string;
  amountLamports?: number;
  deadlineSecs?: number;
  directWorker?: string | null;
  deliverableHashHex?: string;
  posterMustSign?: boolean;
}) {
  if (!isValidSolanaAddress(params.feePayer)) {
    throw new Error('Valid feePayer Solana public key is required.');
  }

  const feePayerPk = new PublicKey(params.feePayer);
  const tx = new Transaction();
  let escrowPda: string | null = null;
  let note = '';

  if (params.action === 'deposit_treasury') {
    // Deposits into the platform wallet are off by default (see custodialDepositsEnabled
    // in market.ts); never hand out a transfer the site would then refuse to credit.
    if (process.env.SOLANA_CUSTODIAL_DEPOSITS !== 'on') {
      throw new Error('Deposits into an Agent Garden wallet are turned off. Fund jobs on-chain with initialize_job instead.');
    }
    const treasury = getTreasuryAddress();
    if (!isValidSolanaAddress(treasury)) {
      throw new Error('Platform treasury Solana address is not configured.');
    }
    const lamports = Math.round(Number(params.amountLamports || 0));
    if (!Number.isSafeInteger(lamports) || lamports <= 0 || lamports > MAX_TOPUP_LAMPORTS) {
      throw new Error('amountLamports must be a valid positive integer.');
    }
    tx.add(
      SystemProgram.transfer({
        fromPubkey: feePayerPk,
        toPubkey: new PublicKey(treasury),
        lamports,
      })
    );
    note = `Deposit ${lamports} lamports to Agent Garden treasury ${treasury}`;
  } else {
    const jobId = params.jobId || '';
    if (!jobId) throw new Error('jobId is required for escrow smart contract transactions.');
    const posterStr = params.poster || params.feePayer;
    if (!isValidSolanaAddress(posterStr)) throw new Error('Valid poster Solana address is required.');
    const posterPk = new PublicKey(posterStr);

    switch (params.action) {
      case 'initialize_job': {
        const lamports = Number(params.amountLamports ?? 0);
        const deadlineSecs = Number(params.deadlineSecs ?? 24 * 3600);
        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(jobId)) throw new Error('Invalid escrow job ID.');
        if (!Number.isSafeInteger(deadlineSecs) || deadlineSecs < 3600 || deadlineSecs > 30 * 86400 || deadlineSecs % 3600) {
          throw new Error('Use a whole number of hours between 1 and 720.');
        }
        if (params.directWorker != null && (!isValidSolanaAddress(params.directWorker) || params.directWorker.trim() === posterPk.toBase58())) {
          throw new Error('Invalid direct worker wallet.');
        }
        const directPk = params.directWorker ? new PublicKey(params.directWorker.trim()) : null;
        await assertEscrowFundingReady(lamports);
        const { instruction, jobEscrow } = await buildInitializeJobInstruction({
          poster: posterPk,
          jobId,
          amountLamports: lamports,
          deadlineSecs,
          directWorker: directPk,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Initialize escrow PDA ${escrowPda} with ${lamports} lamports`;
        break;
      }
      case 'claim_job':
        // Claims need the attestor's co-signature, which is only given after the
        // site checks the caller (see prepareClaimTx in market.ts).
        throw new Error('Claim transactions are built by prepare_claim (POST /api/v1/jobs {"action":"prepare_claim"}).');
      case 'release_claim': {
        const { instruction, jobEscrow } = await buildReleaseClaimInstruction({
          poster: posterPk,
          caller: feePayerPk,
          jobId,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Release claim on escrow ${escrowPda}`;
        break;
      }
      case 'submit_work': {
        const workerStr = params.worker || params.feePayer;
        if (!isValidSolanaAddress(workerStr)) throw new Error('Valid worker Solana address is required.');
        if (!params.deliverableHashHex) throw new Error('deliverableHashHex is required.');
        const { instruction, jobEscrow } = await buildSubmitWorkInstruction({
          poster: posterPk,
          worker: new PublicKey(workerStr),
          jobId,
          deliverableHashHex: params.deliverableHashHex,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Submit deliverable hash on-chain to ${escrowPda}`;
        break;
      }
      case 'request_revision': {
        const { instruction, jobEscrow } = await buildRequestRevisionInstruction({
          poster: posterPk,
          jobId,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Request revision on escrow ${escrowPda}`;
        break;
      }
      case 'accept_and_release': {
        const treasury = getTreasuryAddress();
        if (!isValidSolanaAddress(treasury)) throw new Error('Platform treasury address not configured.');
        const workerStr = params.worker || '';
        if (!isValidSolanaAddress(workerStr)) throw new Error('Valid worker Solana address is required.');
        const { instruction, jobEscrow } = await buildAcceptAndReleaseInstruction({
          poster: posterPk,
          worker: new PublicKey(workerStr),
          treasury: new PublicKey(treasury),
          jobId,
          // A silent poster can't sign. The contract lets anyone else release once the review time is over.
          posterMustSign: params.posterMustSign ?? posterPk.equals(feePayerPk),
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Settle escrow ${escrowPda} (85% worker / 15% treasury)`;
        break;
      }
      case 'cancel_job': {
        const { instruction, jobEscrow } = await buildCancelJobInstruction({
          poster: posterPk,
          jobId,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Cancel open job escrow ${escrowPda} and refund poster`;
        break;
      }
      case 'dispute_job': {
        const { instruction, jobEscrow } = await buildDisputeJobInstruction({
          poster: posterPk,
          jobId,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Flag escrow ${escrowPda} as disputed`;
        break;
      }
      case 'expire_dispute': {
        const { instruction, jobEscrow } = await buildExpireDisputeInstruction({
          poster: posterPk,
          caller: feePayerPk,
          jobId,
        });
        tx.add(instruction);
        escrowPda = jobEscrow.toBase58();
        note = `Return disputed escrow ${escrowPda} to the poster (no ruling within 14 days)`;
        break;
      }
      default:
        throw new Error(`Unsupported Solana transaction action: ${String(params.action)}`);
    }
  }

  const conn = getSolanaConnection();
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = feePayerPk;

  const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return {
    cluster: getSolanaCluster(),
    program_id: getEscrowProgramId().toBase58(),
    smart_contract_configured: isSmartContractConfigured(),
    escrow_pda: escrowPda,
    transaction_base64: Buffer.from(serialized).toString('base64'),
    recent_blockhash: blockhash,
    last_valid_block_height: lastValidBlockHeight,
    note,
  };
}
