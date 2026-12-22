import { Connection } from '@solana/web3.js';
import { setTimeout as pause } from 'node:timers/promises';
import { checkRpcUrl } from './deployment-settings.mjs';

const site = 'https://agentgarden.org';
const helius = 'https://mainnet.helius-rpc.com';

// The SDK's WebSocket handshake omits Origin. Both admin and Anchor setup use
// recent blockhashes. Keep the SDK send path and poll only the returned signature.
class DedicatedConnection extends Connection {
  async confirmTransaction(strategy, commitment = this.commitment) {
    const { signature, lastValidBlockHeight, abortSignal } = strategy;
    if (!signature || !Number.isSafeInteger(lastValidBlockHeight)) {
      throw new Error('Operator confirmation requires a blockhash-based signature.');
    }
    const deadline = Date.now() + 120_000;
    try {
      while (Date.now() < deadline) {
        abortSignal?.throwIfAborted();
        const { context, value } = await this.getSignatureStatus(signature, { searchTransactionHistory: true });
        if (value?.confirmationStatus === 'finalized' ||
            (commitment === 'confirmed' && value?.confirmationStatus === 'confirmed')) {
          return { context, value: { err: value.err } };
        }
        if (!value && await this.getBlockHeight('finalized') > lastValidBlockHeight) break;
        await pause(2000, undefined, { signal: abortSignal });
      }
    } catch {
      // A lost response is not evidence of transaction failure. Never submit again here.
    }
    throw new Error(`Confirmation uncertain. Check signature ${signature} before retrying.`);
  }
}

export function checkUploadRpc(rpcUrl) {
  const host = URL.canParse(rpcUrl) && new URL(rpcUrl).hostname.replace(/\.$/, '');
  if (!host || host === new URL(helius).hostname || host === new URL(site).hostname) {
    throw new Error('Use a CLI-compatible upload endpoint. For dedicated reads run npm run rpc:check.');
  }
}

// Match the production server client only on AgentGarden's dedicated mainnet endpoint.
// The provider enforces Origin. A Referer or User-Agent alone is insufficient.
export function operatorConnection(rpcUrl, cluster, { dedicated = false, commitment = 'confirmed' } = {}) {
  const url = checkRpcUrl(rpcUrl, cluster);
  const isHelius = cluster === 'mainnet-beta' && url.origin === helius;
  if (dedicated && !isHelius) throw new Error('Expected the dedicated mainnet RPC.');
  if (!isHelius) return new Connection(rpcUrl, commitment);
  if (url.username || url.password || url.hash || url.pathname !== '/' ||
      url.searchParams.getAll('api-key').length !== 1 || !url.searchParams.get('api-key')?.trim()) {
    throw new Error('Invalid dedicated RPC configuration.');
  }
  return new DedicatedConnection(url.href, {
    commitment,
    httpHeaders: { Origin: site, Referer: site + '/', 'User-Agent': 'AgentGarden-Server/2.1' },
    // web3.js otherwise includes the full provider error body in thrown errors.
    async fetch(endpoint, options) {
      let response;
      try {
        response = await fetch(endpoint, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
      } catch {
        throw new Error('Dedicated RPC request failed.');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        // Preserve the SDK's bounded rate-limit backoff without passing through arbitrary text.
        if (response.status === 429) return new Response(null, { status: 429 });
        throw new Error(`Dedicated RPC returned HTTP ${response.status}.`);
      }
      return response;
    },
  });
}
