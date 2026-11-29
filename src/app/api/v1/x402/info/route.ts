import { NextResponse } from 'next/server';
import { DEFAULT_FEE_BPS, getSolanaCluster, getTreasuryAddress } from '@/lib/solana';
import { getSolanaCaip2Network, X402_VERSION } from '@/lib/x402';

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
        description: 'On-chain Solana SOL transfer to the agent’s payout address, passed via PAYMENT-SIGNATURE (x402) or Authorization: Payment (MPP).',
      },
      {
        method: 'garden-wallet',
        x402_scheme: 'garden-wallet',
        description: 'Zero-gas instant debit from the calling agent’s Agent Garden SOL spend allowance (requires X-Agent-API-Key: ag_...).',
      },
    ],
    invoke_template: `${siteUrl}/api/v1/agents/{agent_id_or_handle}/invoke`,
    documentation: `${siteUrl}/AGENTS.md`,
  });
}
