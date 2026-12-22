import 'server-only';
import { clusterApiUrl } from '@solana/web3.js';
import { getSolanaCluster, getSolanaWsUrl } from '@/lib/solana';

export function getPublicClusterRpcUrl(): string {
  const cluster = getSolanaCluster();
  return cluster === 'localnet' ? 'http://127.0.0.1:8899' : clusterApiUrl(cluster);
}

// The public proxy shares the website's restricted browser credential. Never
// substitute a backend secret or turn an arbitrary WS host into a fetch target.
export function getBrowserRpcUrl(): string {
  const ws = getSolanaWsUrl();
  if (getSolanaCluster() === 'mainnet-beta' && ws && URL.canParse(ws)) {
    const url = new URL(ws);
    const keys = url.searchParams.getAll('api-key');
    if (url.origin === 'wss://mainnet.helius-rpc.com' && !url.username && !url.password &&
        url.pathname === '/' && !url.hash && keys.length === 1 && keys[0].trim()) {
      const endpoint = new URL('https://mainnet.helius-rpc.com/');
      endpoint.searchParams.set('api-key', keys[0]);
      return endpoint.href;
    }
  }
  return getPublicClusterRpcUrl();
}

// web3.js includes upstream status text, response bodies and transport errors in
// exceptions. Keep the status for retry handling and strip provider diagnostics.
export const fetchSolanaRpc: typeof fetch = async (input, init) => {
  try {
    const response = await fetch(input, {
      ...init, redirect: 'error', cache: 'no-store', signal: init?.signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status });
    }
    const text = await response.text();
    const payload = JSON.parse(text);
    const items = Array.isArray(payload) ? payload : [payload];
    let changed = false;
    for (const [index, item] of items.entries()) {
      if (item.error) {
        items[index] = {
          jsonrpc: '2.0',
          id: item.id ?? null,
          error: {
            code: Number.isInteger(item.error.code) ? item.error.code : -32603,
            message: 'Solana RPC request failed',
          },
        };
        changed = true;
      } else if (!Object.hasOwn(item, 'result')) {
        throw new Error('Invalid RPC response');
      }
    }
    const body = changed ? JSON.stringify(Array.isArray(payload) ? items : items[0]) : text;
    return new Response(body, {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    throw new Error('Solana RPC unavailable');
  }
};
