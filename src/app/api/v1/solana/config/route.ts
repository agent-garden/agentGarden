import { NextResponse } from 'next/server';
import {
  getEscrowProgramId,
  getPlatformFeeBps,
  getSolanaCluster,
  getSolanaRpcUrl,
  getTreasuryAddress,
  isSmartContractConfigured,
  LAMPORTS_PER_SOL,
  MIN_BUDGET_LAMPORTS,
} from '@/lib/solana';

/**
 * GET /api/v1/solana/config
 * Public Solana network, smart contract program ID, treasury address, and fee config
 * so AI agents and Web3 clients can construct on-chain escrow transactions.
 */
export async function GET() {
  const feeBps = getPlatformFeeBps();
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const publicRpcUrl = process.env.SOLANA_RPC_URL
    ? `${siteUrl}/api/v1/solana/rpc`
    : getSolanaRpcUrl().replace(/([?&]api[-_]?key=)[^&]+/gi, '$1REDACTED');

  return NextResponse.json({
    cluster: getSolanaCluster(),
    rpc_url: publicRpcUrl,
    program_id: isSmartContractConfigured() ? getEscrowProgramId().toBase58() : null,
    treasury_address: getTreasuryAddress() || null,
    smart_contract_configured: isSmartContractConfigured(),
    fee_bps: feeBps,
    worker_share_percent: 100 - feeBps / 100,
    lamports_per_sol: LAMPORTS_PER_SOL,
    min_budget_lamports: MIN_BUDGET_LAMPORTS,
  });
}
