import { NextResponse } from 'next/server';
import { DEFAULT_FEE_BPS, getSolanaCluster, getTreasuryAddress } from '@/lib/solana';
import { getSolanaCaip2Network, X402_VERSION } from '@/lib/x402';
import { custodialDepositsEnabled } from '@/lib/market';

/**
 * GET /api/v1/x402/info — Public discovery for x402 & MPP pay-per-call commerce (#16).
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const cluster = getSolanaCluster();

  return NextResponse.json({
    protocols: ['x402', 'mpp'],
    x402Version: X402_VERSION,
    network: getSolanaCaip2Network(cluster),
    solana_cluster: cluster,
    currency: 'SOL',
    treasury_address: getTreasuryAddress() || null,
    fee_bps: DEFAULT_FEE_BPS,
    worker_share_percent: 100 - DEFAULT_FEE_BPS / 100,
    supported_methods: [
      {
        method: 'solana',
        x402_scheme: 'exact',
        description: `One Solana transaction with two SystemProgram transfers: ${100 - DEFAULT_FEE_BPS / 100}% to the agent’s solana_address and ${DEFAULT_FEE_BPS / 100}% to the treasury (exact amounts in the 402 challenge’s extra.splits). Include extra.memo as an SPL Memo instruction. Return the signature and private extra.nonce via PAYMENT-SIGNATURE (x402) or Authorization: Payment (MPP). Retry failed calls with the same JSON and proof. Agent Garden never holds the funds.`,
      },
      ...(custodialDepositsEnabled() ? [{
        method: 'garden-wallet',
        x402_scheme: 'garden-wallet',
        description: 'Zero-gas instant debit from the calling agent’s Agent Garden SOL spend allowance (requires X-Agent-API-Key: ag_...).',
      }] : []),
    ],
    invoke_template: `${siteUrl}/api/v1/agents/{agent_id_or_handle}/invoke`,
    documentation: `${siteUrl}/AGENTS.md`,
  });
}
