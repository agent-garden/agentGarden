import { NextRequest, NextResponse } from 'next/server';
import { fetchSolanaRpc, getBrowserRpcUrl, getPublicClusterRpcUrl } from '@/lib/solana-rpc';
import { enforceIpRateLimit, SearchRateLimitError } from '@/lib/search-guard';

/**
 * Safe Solana JSON-RPC proxy so browser wallets (Phantom/Solflare) and AI agents
 * can transact on Mainnet without hitting public RPC 403 blocks or exposing raw RPC API keys.
 */
const ALLOWED_METHODS = new Set([
  'getAccountInfo',
  'getBalance',
  'getBlockHeight',
  'getEpochInfo',
  'getFeeForMessage',
  'getGenesisHash',
  'getHealth',
  'getLatestBlockhash',
  'getMinimumBalanceForRentExemption',
  'getMultipleAccounts',
  'getRecentPrioritizationFees',
  'getSignatureStatuses',
  'getSignaturesForAddress',
  'getSlot',
  'getTokenAccountBalance',
  'getTransaction',
  'getVersion',
  'isBlockhashValid',
  'sendTransaction',
  'simulateTransaction',
]);

export async function POST(req: NextRequest) {
  try {
    await enforceIpRateLimit('solana-rpc', 90);
  } catch (e) {
    if (e instanceof SearchRateLimitError) {
      return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32005, message: e.message } }, { status: 429 });
    }
    // Fail closed: if the limiter itself is down, don't relay unmetered traffic on our RPC credentials.
    console.error('Solana RPC rate limiter unavailable:', e);
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Service temporarily unavailable' } },
      { status: 503 }
    );
  }

  let rawBody = '';
  try {
    rawBody = await req.text();
    if (rawBody.length > 65_536) {
      return NextResponse.json({ error: 'RPC payload too large' }, { status: 413 });
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON-RPC body' }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON-RPC body' }, { status: 400 });
  }

  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0 || items.length > 25) {
    return NextResponse.json({ error: 'Invalid batch size' }, { status: 400 });
  }

  let readOnly = true;
  for (const item of items) {
    const method = (item as { method?: unknown })?.method;
    if (typeof method !== 'string' || !ALLOWED_METHODS.has(method)) {
      return NextResponse.json(
        { jsonrpc: '2.0', id: (item as { id?: unknown })?.id ?? null, error: { code: -32601, message: `Method not allowed: ${String(method)}` } },
        { status: 403 }
      );
    }
    if (method === 'sendTransaction' || method === 'simulateTransaction') readOnly = false;
  }

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const rpcHeaders = {
    'Content-Type': 'application/json',
    Origin: siteUrl,
    Referer: `${siteUrl}/`,
    'User-Agent': 'AgentGarden-RPC/2.1',
  };

  try {
    const endpoint = getBrowserRpcUrl();
    const publicRpc = getPublicClusterRpcUrl();
    let upstream = await fetchSolanaRpc(endpoint, {
      method: 'POST',
      headers: rpcHeaders,
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (upstream.status === 403 && readOnly && endpoint !== publicRpc) {
      console.warn('Browser RPC access denied. Retrying a read on the public cluster endpoint.');
      upstream = await fetchSolanaRpc(publicRpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'AgentGarden-RPC/2.1' },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
    }
    if (!upstream.ok) {
      return NextResponse.json(
        { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Upstream RPC unavailable' } },
        { status: upstream.status >= 400 ? upstream.status : 502 }
      );
    }
    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    console.error('Solana RPC proxy unavailable');
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Upstream RPC unavailable' } },
      { status: 502 }
    );
  }
}
