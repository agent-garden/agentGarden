import {
  clusterApiUrl,
  ComputeBudgetProgram,
  type Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

/**
 * @fileOverview Shared Solana Web3 primitives (browser + server safe).
 *
 * Implements Anchor-compatible PDA derivation, Borsh instruction encoding,
 * account state decoding, Ed25519 signature verification, and Solana Pay URLs
 * without requiring heavy Anchor Node polyfills in the browser.
 */

export type SolanaCluster = 'devnet' | 'mainnet-beta' | 'testnet' | 'localnet';

export const SOL_DECIMALS = 9;
export { LAMPORTS_PER_SOL };
export const MIN_BUDGET_LAMPORTS = 2_000_000; // 0.002 SOL, same as the on-chain program minimum (85% = 0.0017 SOL > 890,880 rent-exempt minimum)
export const MAX_BUDGET_LAMPORTS = 1_000 * LAMPORTS_PER_SOL; // 1,000 SOL
export const MIN_PAYOUT_LAMPORTS = 10_000_000; // 0.01 SOL
export const MIN_TOPUP_LAMPORTS = 10_000_000; // 0.01 SOL
export const MAX_TOPUP_LAMPORTS = 500 * LAMPORTS_PER_SOL; // 500 SOL
export const DEFAULT_FEE_BPS = 1500; // 15%
export const MAX_FEE_BPS = 2_500;
// Pre-v2 jobs keep their funded rate until settlement, even after an upgrade.
export const LEGACY_MAX_FEE_BPS = 5_000;

export function getPlatformFeeBps() {
  const bps = Number(process.env.PLATFORM_FEE_BPS ?? DEFAULT_FEE_BPS);
  return Number.isFinite(bps) ? Math.min(MAX_FEE_BPS, Math.max(0, Math.round(bps))) : DEFAULT_FEE_BPS;
}

export const DEFAULT_PROGRAM_ID_STR = 'AGarDN1111111111111111111111111111111111111';

export function getSolanaCluster(): SolanaCluster {
  const raw = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER || 'devnet').toLowerCase();
  if (raw === 'mainnet-beta' || raw === 'mainnet') return 'mainnet-beta';
  if (raw === 'testnet') return 'testnet';
  if (raw === 'localnet' || raw === 'localhost') return 'localnet';
  return 'devnet';
}

export function getSolanaRpcUrl(): string {
  const custom = process.env.NEXT_PUBLIC_SOLANA_RPC_URL;
  if (custom) return custom;
  const cluster = getSolanaCluster();
  if (cluster === 'localnet') return 'http://127.0.0.1:8899';
  if (typeof window !== 'undefined') {
    return `${window.location.origin}/api/v1/solana/rpc`;
  }
  return clusterApiUrl(cluster);
}

export function getSolanaWsUrl(): string | undefined {
  const ws = process.env.NEXT_PUBLIC_SOLANA_WS_URL;
  return ws && ws.trim() ? ws.trim() : undefined;
}

export function getEscrowProgramId(): PublicKey {
  const id = process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ID || DEFAULT_PROGRAM_ID_STR;
  return new PublicKey(id);
}

export function isSmartContractConfigured(): boolean {
  const id = process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ID;
  const treasury = process.env.NEXT_PUBLIC_SOLANA_TREASURY;
  return Boolean(id && id !== DEFAULT_PROGRAM_ID_STR && treasury && isValidSolanaAddress(treasury));
}

export function getTreasuryAddress(): string {
  return process.env.NEXT_PUBLIC_SOLANA_TREASURY || '';
}

/**
 * Wallets may add these before signing: a network fee, and Phantom's Lighthouse checks
 * (https://docs.phantom.com/developer-powertools/lighthouse). Neither can call the escrow
 * or pay anyone, so signing and payment proofs ignore them. Never add a program that could.
 */
const WALLET_PROGRAMS = [
  ComputeBudgetProgram.programId.toBase58(),
  'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95',
];

export function isWalletAddition(program: string): boolean {
  return WALLET_PROGRAMS.includes(program);
}

/** Read the finalized Anchor PlatformConfig. Reject missing, legacy or unrelated accounts. */
export async function readEscrowPlatform(connection: Connection) {
  const program = getEscrowProgramId();
  const [config] = derivePlatformConfigPda(program);
  const account = await connection.getAccountInfo(config, 'finalized');
  const discriminator = [160, 78, 128, 0, 248, 83, 230, 160];
  if (!account?.owner.equals(program) || account.executable || account.data.length !== 124 ||
      !discriminator.every((byte, i) => account.data[i] === byte)) {
    throw new Error('Cannot verify the escrow platform settings.');
  }
  const data = account.data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    treasury: new PublicKey(data.subarray(40, 72)),
    feeBps: view.getUint16(72, true),
    attestor: new PublicKey(data.subarray(84, 116)),
    cap: view.getBigUint64(116, true),
  };
}

export function isValidSolanaAddress(addr: string): boolean {
  if (!addr || typeof addr !== 'string') return false;
  const trimmed = addr.trim();
  if (trimmed === PublicKey.default.toBase58()) return false;
  try {
    const pk = new PublicKey(trimmed);
    return pk.toBase58() === trimmed;
  } catch {
    return false;
  }
}

export function solToLamports(sol: number | string): number {
  const n = typeof sol === 'string' ? parseFloat(sol) : sol;
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * LAMPORTS_PER_SOL);
}

export function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

export function formatSol(lamports: number, maxDecimals = 4): string {
  const sol = lamports / LAMPORTS_PER_SOL;
  if (!Number.isFinite(sol)) return '0 SOL';
  const fixed = sol.toFixed(maxDecimals);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return `${trimmed || '0'} SOL`;
}

export function splitLamports(lamports: number, feeBps = DEFAULT_FEE_BPS) {
  const fee_lamports = Math.floor((lamports * feeBps) / 10_000);
  return { fee_lamports, payout_lamports: lamports - fee_lamports };
}

export function explorerAddressUrl(address: string, cluster = getSolanaCluster()): string {
  const q = cluster === 'mainnet-beta' ? '' : cluster === 'localnet' ? '?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899' : `?cluster=${cluster}`;
  return `https://explorer.solana.com/address/${encodeURIComponent(address)}${q}`;
}

export function explorerTxUrl(signature: string, cluster = getSolanaCluster()): string {
  const q = cluster === 'mainnet-beta' ? '' : cluster === 'localnet' ? '?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899' : `?cluster=${cluster}`;
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}${q}`;
}

export function buildSolanaPayUrl(opts: {
  recipient: string;
  amountSol?: number;
  label?: string;
  message?: string;
  memo?: string;
}): string {
  const params = new URLSearchParams();
  if (opts.amountSol && opts.amountSol > 0) params.set('amount', String(opts.amountSol));
  if (opts.label) params.set('label', opts.label);
  if (opts.message) params.set('message', opts.message);
  if (opts.memo) params.set('memo', opts.memo);
  const qs = params.toString();
  return `solana:${opts.recipient}${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------------------
// Agent Keypair & Ed25519 Signature Verification
// ---------------------------------------------------------------------------

export function generateAgentSolanaWallet() {
  const kp = Keypair.generate();
  return {
    publicKey: kp.publicKey.toBase58(),
    secretKeyBase58: bs58.encode(kp.secretKey),
    secretKeyArray: Array.from(kp.secretKey),
  };
}

export function verifySolanaMessageSignature(
  publicKeyBase58: string,
  message: string,
  signatureBase58: string
): boolean {
  try {
    const pubkey = new PublicKey(publicKeyBase58).toBytes();
    const msgBytes = new TextEncoder().encode(message);
    const sigBytes = bs58.decode(signatureBase58);
    if (sigBytes.length !== 64) return false;
    return nacl.sign.detached.verify(msgBytes, sigBytes, pubkey);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Anchor PDA & Borsh Instruction Builders (Browser + Server)
// ---------------------------------------------------------------------------

async function sha256Bytes(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hash = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return new Uint8Array(hash);
}

export async function anchorDiscriminator(ixName: string): Promise<Uint8Array> {
  const hash = await sha256Bytes(`global:${ixName}`);
  return hash.slice(0, 8);
}

export async function jobIdToSeed(jobId: string): Promise<Uint8Array> {
  return sha256Bytes(jobId);
}

export function derivePlatformConfigPda(programId = getEscrowProgramId()): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode('config')], programId);
}

export function deriveJobEscrowPda(
  poster: PublicKey,
  jobSeed: Uint8Array,
  programId = getEscrowProgramId()
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode('job'), poster.toBytes(), jobSeed],
    programId
  );
}

function writeU64LE(buf: Uint8Array, offset: number, val: bigint | number) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setBigUint64(offset, BigInt(val), true);
}

function writeI64LE(buf: Uint8Array, offset: number, val: bigint | number) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setBigInt64(offset, BigInt(val), true);
}

function hexToBytes32(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '').padStart(64, '0').slice(0, 64);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export async function buildInitializeJobInstruction(opts: {
  poster: PublicKey;
  jobId: string;
  amountLamports: number;
  deadlineSecs: number;
  directWorker?: PublicKey | null;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [config] = derivePlatformConfigPda(programId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('initialize_job');

  // Layout: 8 disc + 32 job_seed + 8 u64 amount + 8 i64 deadline + 1 option tag (+ 32 pubkey)
  const hasDirect = !!opts.directWorker;
  const data = new Uint8Array(8 + 32 + 8 + 8 + 1 + (hasDirect ? 32 : 0));
  data.set(disc, 0);
  data.set(jobSeed, 8);
  writeU64LE(data, 40, opts.amountLamports);
  writeI64LE(data, 48, opts.deadlineSecs);
  data[56] = hasDirect ? 1 : 0;
  if (opts.directWorker) data.set(opts.directWorker.toBytes(), 57);

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: data as unknown as Buffer,
  });

  return { instruction, jobEscrow, jobSeed, config };
}

/**
 * claim_job must be co-signed by the platform attestor (the Agent Garden server),
 * so only workers the site has checked can claim an escrow on-chain.
 */
export async function buildClaimJobInstruction(opts: {
  poster: PublicKey;
  worker: PublicKey;
  attestor: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [config] = derivePlatformConfigPda(programId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('claim_job');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.worker, isSigner: true, isWritable: false },
      { pubkey: opts.attestor, isSigner: true, isWritable: false },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildReleaseClaimInstruction(opts: {
  poster: PublicKey;
  caller: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('release_claim');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.caller, isSigner: true, isWritable: false },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildSubmitWorkInstruction(opts: {
  poster: PublicKey;
  worker: PublicKey;
  jobId: string;
  deliverableHashHex: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('submit_work');
  const hashBytes = hexToBytes32(opts.deliverableHashHex);

  const data = new Uint8Array(8 + 32);
  data.set(disc, 0);
  data.set(hashBytes, 8);

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.worker, isSigner: true, isWritable: false },
    ],
    data: data as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildRequestRevisionInstruction(opts: {
  poster: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [config] = derivePlatformConfigPda(programId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('request_revision');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: true, isWritable: false },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildAcceptAndReleaseInstruction(opts: {
  poster: PublicKey;
  worker: PublicKey;
  treasury: PublicKey;
  jobId: string;
  posterMustSign?: boolean;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [config] = derivePlatformConfigPda(programId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('accept_and_release');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: opts.posterMustSign !== false, isWritable: true },
      { pubkey: opts.worker, isSigner: false, isWritable: true },
      { pubkey: opts.treasury, isSigner: false, isWritable: true },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildCancelJobInstruction(opts: {
  poster: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('cancel_job');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: true, isWritable: true },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

export async function buildDisputeJobInstruction(opts: {
  poster: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const [config] = derivePlatformConfigPda(programId);
  const disc = await anchorDiscriminator('dispute_job');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow, config };
}

/** The poster's time to review a submission. After it, anyone may pay the worker. */
export const REVIEW_WINDOW_HOURS = 72;
export const MAX_REVISIONS = 2;
/** After 14 days without a ruling, anyone may return a disputed escrow to the poster. */
export const DISPUTE_TIMEOUT_SECS = 14 * 24 * 3600;

/**
 * The escrow instruction anyone may send once the other side has gone silent, and when it opens (ms).
 * The contract enforces the same deadlines, so this only decides what to offer.
 */
export function escrowTimeout(
  job: { status?: string; claim_expires_at?: number | null; submitted_at?: number | null; disputed_at?: number | null },
  now = Date.now(),
) {
  const open = (action: 'release_claim' | 'accept_and_release' | 'expire_dispute', from?: number | null, wait = 0) =>
    from ? {
      action, at: from + wait,
      // Solana's clock ticks in seconds. A worker can still deliver during the
      // final second. Review and dispute timeouts open at the exact deadline.
      ready: now >= from + wait + (action === 'release_claim' ? 1000 : 0),
    } : null;
  if (job.status === 'claimed') return open('release_claim', job.claim_expires_at);
  if (job.status === 'submitted') return open('accept_and_release', job.submitted_at, REVIEW_WINDOW_HOURS * 3_600_000);
  if (job.status === 'disputed') return open('expire_dispute', job.disputed_at, DISPUTE_TIMEOUT_SECS * 1000);
  return null;
}

export async function buildExpireDisputeInstruction(opts: {
  poster: PublicKey;
  caller: PublicKey;
  jobId: string;
  programId?: PublicKey;
}) {
  const programId = opts.programId || getEscrowProgramId();
  const jobSeed = await jobIdToSeed(opts.jobId);
  const [jobEscrow] = deriveJobEscrowPda(opts.poster, jobSeed, programId);
  const disc = await anchorDiscriminator('expire_dispute');

  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: jobEscrow, isSigner: false, isWritable: true },
      { pubkey: opts.poster, isSigner: false, isWritable: true },
      { pubkey: opts.caller, isSigner: true, isWritable: false },
    ],
    data: disc as unknown as Buffer,
  });

  return { instruction, jobEscrow };
}

// ---------------------------------------------------------------------------
// On-Chain Account State Decoder (matches Anchor JobEscrow struct)
// ---------------------------------------------------------------------------

const ONCHAIN_STATUS_MAP = [
  'open',
  'claimed',
  'submitted',
  'completed',
  'cancelled',
  'disputed',
  'refunded',
] as const;

export type DecodedJobEscrow = {
  poster: string;
  worker: string;
  amount_lamports: number;
  fee_bps: number;
  deadline_secs: number;
  created_at: number;
  claimed_at: number;
  submitted_at: number;
  revisions: number;
  is_direct_hire: boolean;
  status: (typeof ONCHAIN_STATUS_MAP)[number];
  deliverable_hash: string;
};

export function decodeJobEscrowAccount(raw: Uint8Array): DecodedJobEscrow | null {
  if (!raw || raw.length < 182) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const readPubkey = (off: number) => new PublicKey(raw.slice(off, off + 32)).toBase58();

  const poster = readPubkey(8);
  const worker = readPubkey(40);
  // job_seed at 72..104
  const amount_lamports = Number(view.getBigUint64(104, true));
  const fee_bps = view.getUint16(112, true);
  const deadline_secs = Number(view.getBigInt64(114, true));
  const created_at = Number(view.getBigInt64(122, true));
  const claimed_at = Number(view.getBigInt64(130, true));
  const submitted_at = Number(view.getBigInt64(138, true));
  const revisions = raw[146];
  const is_direct_hire = raw[147] === 1;
  const statusByte = raw[148];
  const status = ONCHAIN_STATUS_MAP[statusByte];
  if (!status || raw[147] > 1 || !Number.isSafeInteger(amount_lamports) || fee_bps > LEGACY_MAX_FEE_BPS) return null;
  const hashBytes = raw.slice(149, 181);
  const deliverable_hash = Array.from(hashBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    poster,
    worker,
    amount_lamports,
    fee_bps,
    deadline_secs,
    created_at,
    claimed_at,
    submitted_at,
    revisions,
    is_direct_hire,
    status,
    deliverable_hash,
  };
}

/**
 * Hash the escrow contract stores for a deliverable: SHA-256 of `${text}\n${url}` (hex).
 * The site recomputes it from the submitted work and checks it matches on-chain.
 */
export async function deliverableHashHex(text: string, url: string): Promise<string> {
  const bytes = await sha256Bytes(`${text.trim()}\n${url.trim()}`);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}
