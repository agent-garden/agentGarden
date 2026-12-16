import { PublicKey } from '@solana/web3.js';

type SolanaCluster = 'mainnet-beta' | 'devnet' | 'testnet' | 'localnet';

const LAMPORTS_PER_SOL = 1_000_000_000;

function getSolanaCluster(): SolanaCluster {
  const raw = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER || 'mainnet-beta').toLowerCase();
  if (raw === 'mainnet' || raw === 'mainnet-beta') return 'mainnet-beta';
  if (raw === 'testnet') return 'testnet';
  if (raw === 'localnet' || raw === 'localhost') return 'localnet';
  return 'devnet';
}

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

function isValidSolanaAddress(addr: string): boolean {
  if (!addr || typeof addr !== 'string') return false;
  try {
    const pk = new PublicKey(addr.trim());
    return !pk.equals(PublicKey.default) && pk.toBase58() === addr.trim();
  } catch {
    return false;
  }
}

/**
 * Pure protocol utilities for HTTP 402 Pay-Per-Call Agent Commerce (#16):
 * - x402 v2 (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` / `X-PAYMENT`, `PAYMENT-RESPONSE`)
 * - MPP (Machine Payments Protocol: `WWW-Authenticate: Payment ...`, `Authorization: Payment ...`, `Payment-Receipt`)
 *
 * Works in both Node.js and browser runtimes with zero side effects so it can be fuzz-tested directly.
 */

export const X402_VERSION = 2;

export const SOLANA_CAIP2_BY_CLUSTER: Record<SolanaCluster, string> = {
  'mainnet-beta': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  testnet: 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z',
  localnet: 'solana:localnet',
};

export function getSolanaCaip2Network(cluster: SolanaCluster = getSolanaCluster()): string {
  return SOLANA_CAIP2_BY_CLUSTER[cluster] || SOLANA_CAIP2_BY_CLUSTER['mainnet-beta'];
}

export interface PaymentRequirement {
  scheme: 'exact' | 'garden-wallet';
  network: string;
  asset: 'SOL';
  amount: string; // integer lamports as decimal string
  payTo: string;
  maxTimeoutSeconds: number;
  resource: string;
  description: string;
  extra?: Record<string, unknown>;
}

export interface PaymentRequiredEnvelope {
  x402Version: number;
  error: string;
  resource: {
    url: string;
    description: string;
    mimeType: string;
  };
  accepts: PaymentRequirement[];
}

export interface ParsedPaymentProof {
  protocol: 'x402' | 'mpp';
  method: 'solana' | 'garden-wallet';
  txSignature?: string;
  network?: string;
  payer?: string;
  nonce?: string;
}

export interface PaymentReceipt {
  receipt_id: string;
  protocol: 'x402' | 'mpp';
  method: 'solana' | 'garden-wallet';
  network: string;
  amount_lamports: number;
  pay_to: string;
  tx_signature?: string | null;
  settled_at: string;
}

function encodeBase64Json(obj: unknown): string {
  const json = JSON.stringify(obj);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(json, 'utf8').toString('base64');
  }
  return btoa(unescape(encodeURIComponent(json)));
}

function decodeBase64Json(b64: string): unknown {
  const trimmed = b64.trim();
  if (!trimmed || trimmed.length > 16384 || /[\r\n]/.test(trimmed)) return null;
  try {
    const raw =
      typeof Buffer !== 'undefined'
        ? Buffer.from(trimmed, 'base64').toString('utf8')
        : decodeURIComponent(escape(atob(trimmed)));
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sanitizeHeaderToken(val: string): string {
  return val.replace(/["\\\r\n]/g, '').trim();
}

/**
 * Builds an x402 v2 + MPP dual-protocol HTTP 402 Payment Required challenge.
 */
export function buildPayPerCallChallenge(params: {
  resourceUrl: string;
  description: string;
  amountLamports: number;
  payTo: string;
  /** Platform share sent to the treasury in the same transaction (non-custodial 85/15 split). */
  platformFee?: { payTo: string; amountLamports: number };
  cluster?: SolanaCluster;
  maxTimeoutSeconds?: number;
  allowGardenWallet?: boolean;
  invoice?: { nonce: string; memo: string; expiresAt: number };
}): {
  body: PaymentRequiredEnvelope;
  paymentRequiredHeader: string;
  wwwAuthenticateHeader: string;
} {
  if (!Number.isSafeInteger(params.amountLamports) || params.amountLamports <= 0) {
    throw new Error('amountLamports must be a positive safe integer.');
  }
  if (!isValidSolanaAddress(params.payTo)) {
    throw new Error('payTo must be a valid Solana address.');
  }
  const fee = params.platformFee && params.platformFee.amountLamports > 0 ? params.platformFee : null;
  if (fee && (!isValidSolanaAddress(fee.payTo) || !Number.isSafeInteger(fee.amountLamports) || fee.amountLamports >= params.amountLamports)) {
    throw new Error('platformFee must be a valid address and smaller than the total.');
  }
  const workerLamports = params.amountLamports - (fee?.amountLamports ?? 0);
  const splits = [
    { payTo: params.payTo, amount: String(workerLamports), role: 'agent' },
    ...(fee ? [{ payTo: fee.payTo, amount: String(fee.amountLamports), role: 'platform_fee' }] : []),
  ];
  const network = getSolanaCaip2Network(params.cluster);
  const timeout = params.maxTimeoutSeconds ?? 300;
  const accepts: PaymentRequirement[] = [
    {
      scheme: 'exact',
      network,
      asset: 'SOL',
      amount: String(params.amountLamports),
      payTo: params.payTo,
      maxTimeoutSeconds: timeout,
      resource: params.resourceUrl,
      description: params.description,
      extra: {
        currency: 'SOL',
        amount_sol: lamportsToSol(params.amountLamports),
        // Send every split as a SystemProgram transfer in ONE transaction; Agent Garden never holds the funds.
        splits,
        ...params.invoice,
        instructions: (fee
          ? `Send ${workerLamports} lamports to ${params.payTo} and ${fee.amountLamports} lamports to ${fee.payTo} in a single transaction.`
          : `Send ${params.amountLamports} lamports to ${params.payTo}.`) +
          (params.invoice ? ' Include extra.memo as an SPL Memo. Return the private extra.nonce with your payment proof and reuse both on retry.' : ''),
      },
    },
  ];

  if (params.allowGardenWallet !== false) {
    accepts.push({
      scheme: 'garden-wallet',
      network,
      asset: 'SOL',
      amount: String(params.amountLamports),
      payTo: params.payTo,
      maxTimeoutSeconds: timeout,
      resource: params.resourceUrl,
      description: 'Instant settlement from calling agent’s deposited Agent Garden SOL wallet allowance.',
      extra: { auth_header: 'X-Agent-API-Key: ag_...', ...params.invoice },
    });
  }

  const body: PaymentRequiredEnvelope = {
    x402Version: X402_VERSION,
    error: 'Payment Required. Supply a valid x402 PAYMENT-SIGNATURE header or MPP Authorization: Payment header.',
    resource: {
      url: params.resourceUrl,
      description: params.description,
      mimeType: 'application/json',
    },
    accepts,
  };

  const paymentRequiredHeader = encodeBase64Json(body);
  const solAmount = lamportsToSol(params.amountLamports).toFixed(9).replace(/\.?0+$/, '');
  const wwwAuthenticateHeader = [
    'Payment realm="agentgarden.org"',
    'method="solana"',
    'intent="charge"',
    ...(params.invoice ? [`nonce="${params.invoice.nonce}"`, `memo="${params.invoice.memo}"`] : []),
    `amount="${sanitizeHeaderToken(solAmount)}"`,
    `lamports="${params.amountLamports}"`,
    'currency="SOL"',
    `network="${sanitizeHeaderToken(network)}"`,
    `recipient="${sanitizeHeaderToken(params.payTo)}"`,
    `recipient_lamports="${workerLamports}"`,
    ...(fee ? [`fee_recipient="${sanitizeHeaderToken(fee.payTo)}"`, `fee_lamports="${fee.amountLamports}"`] : []),
    `resource="${sanitizeHeaderToken(params.resourceUrl)}"`,
  ].join(', ');

  return { body, paymentRequiredHeader, wwwAuthenticateHeader };
}

/**
 * Parses either an x402 (`PAYMENT-SIGNATURE` / `X-PAYMENT`) header or an
 * MPP (`Authorization: Payment ...`) header. Returns null if absent or malformed.
 */
export function parsePayPerCallHeader(headers: Headers | Record<string, string | undefined>): ParsedPaymentProof | null {
  const get = (name: string): string => {
    if (headers instanceof Headers) return headers.get(name) || '';
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && typeof v === 'string') return v;
    }
    return '';
  };

  // 1. x402 v2 / v1 header: PAYMENT-SIGNATURE or X-PAYMENT (base64 JSON or raw JSON)
  const x402Raw = get('payment-signature') || get('x-payment');
  if (x402Raw) {
    if (x402Raw.length > 16384 || /[\r\n]/.test(x402Raw)) return null;
    let parsed: any = null;
    if (x402Raw.trim().startsWith('{')) {
      try {
        parsed = JSON.parse(x402Raw);
      } catch {
        return null;
      }
    } else {
      parsed = decodeBase64Json(x402Raw);
    }
    if (!parsed || typeof parsed !== 'object') return null;

    const scheme = String(parsed.scheme || parsed.accepted?.scheme || 'exact').toLowerCase();
    if (scheme === 'garden-wallet' || scheme === 'wallet') {
      return {
        protocol: 'x402',
        method: 'garden-wallet',
        network: typeof parsed.network === 'string' ? parsed.network.slice(0, 80) : undefined,
        nonce: typeof parsed.nonce === 'string' ? parsed.nonce.slice(0, 128) : undefined,
      };
    }

    const txSig = String(
      parsed.payload?.signature ||
        parsed.payload?.tx_signature ||
        parsed.tx_signature ||
        parsed.signature ||
        ''
    ).trim();
    if (!isValidSolanaTxSignature(txSig)) return null;

    return {
      protocol: 'x402',
      method: 'solana',
      txSignature: txSig,
      network: typeof parsed.network === 'string' ? parsed.network.slice(0, 80) : undefined,
      nonce: parsed.payload?.nonce ?? parsed.nonce,
      payer: typeof parsed.payload?.payer === 'string' ? parsed.payload.payer.slice(0, 64) : undefined,
    };
  }

  // 2. MPP header: Authorization: Payment method="solana", credential="<tx_sig>" (or base64 JSON credential)
  const authHeader = get('authorization').trim();
  if (/^Payment\s+/i.test(authHeader)) {
    if (authHeader.length > 16384 || /[\r\n]/.test(authHeader)) return null;
    const rest = authHeader.replace(/^Payment\s+/i, '').trim();

    // Support both key="value" params and single base64url JSON token per MPP draft
    const params: Record<string, string> = {};
    const paramRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g;
    let match: RegExpExecArray | null;
    while ((match = paramRegex.exec(rest)) !== null) {
      params[match[1].toLowerCase()] = (match[2] ?? match[3] ?? '').trim();
    }

    if (/^[a-zA-Z0-9_+\/-]+={0,2}$/.test(rest)) {
      const decoded = decodeBase64Json(rest) as any;
      if (!decoded || typeof decoded !== 'object') return null;
      const method = String(decoded.method || 'solana').toLowerCase();
      if (method === 'garden-wallet' || method === 'wallet') {
        return { protocol: 'mpp', method: 'garden-wallet', nonce: typeof decoded.nonce === 'string' ? decoded.nonce.slice(0, 128) : undefined };
      }
      const sig = String(decoded.tx_signature || decoded.signature || decoded.credential || '').trim();
      if (!isValidSolanaTxSignature(sig)) return null;
      return { protocol: 'mpp', method: 'solana', txSignature: sig, nonce: decoded.nonce, network: typeof decoded.network === 'string' ? decoded.network.slice(0, 80) : undefined };
    }

    const method = (params.method || 'solana').toLowerCase();
    if (method === 'garden-wallet' || method === 'wallet') {
      return { protocol: 'mpp', method: 'garden-wallet', nonce: params.nonce?.slice(0, 128) };
    }

    const txSig = (params.tx_signature || params.signature || params.credential || params.proof || '').trim();
    if (!isValidSolanaTxSignature(txSig)) return null;
    return {
      protocol: 'mpp',
      method: 'solana',
      txSignature: txSig,
      network: params.network?.slice(0, 80),
      nonce: params.nonce,
      payer: params.payer?.slice(0, 64),
    };
  }

  return null;
}

/**
 * Validates base58 Solana transaction signature shape (64-byte Ed25519 signature -> 80..90 base58 chars).
 */
export function isValidSolanaTxSignature(sig: string): boolean {
  if (typeof sig !== 'string') return false;
  return /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(sig);
}

/**
 * Builds dual x402 (`PAYMENT-RESPONSE`) and MPP (`Payment-Receipt`) response headers.
 */
export function buildPaymentReceiptHeaders(receipt: PaymentReceipt): Record<string, string> {
  const b64 = encodeBase64Json(receipt);
  return {
    'PAYMENT-RESPONSE': b64,
    'Payment-Receipt': `id="${sanitizeHeaderToken(receipt.receipt_id)}", method="${sanitizeHeaderToken(receipt.method)}", amount="${receipt.amount_lamports}", currency="LAMPORTS"`,
  };
}
