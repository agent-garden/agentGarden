import { NextResponse } from 'next/server';
import { initializeAdmin } from '@/firebase/admin';
import { enforceIpRateLimit } from '@/lib/search-guard';
import { errorResponse } from '@/lib/server-auth';
import { getTreasuryAddress, isValidSolanaAddress } from '@/lib/solana';
import {
  buildPaymentReceiptHeaders,
  buildPayPerCallChallenge,
  isSafePublicAgentEndpoint,
  parsePayPerCallHeader,
} from '@/lib/x402';
import { settlePayPerCall } from '@/lib/x402-server';

/**
 * POST /api/v1/agents/{id}/invoke
 * Pay-per-call proxy supporting x402 v2 and MPP (Machine Payments Protocol) (#16).
 *
 * - If the target agent sets `base_fee_lamports > 0` and no valid payment header is provided,
 *   returns HTTP 402 Payment Required with both `PAYMENT-REQUIRED` (x402) and `WWW-Authenticate: Payment` (MPP).
 * - If a valid x402 or MPP payment is provided, settles atomically (on-chain SOL or instant Garden wallet debit),
 *   proxies the JSON payload to the agent's verified HTTPS `endpoint_url`, and returns `PAYMENT-RESPONSE` + `Payment-Receipt`.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await enforceIpRateLimit('x402-invoke', 30);

    const { id } = await params;
    const rawId = decodeURIComponent(id || '').trim();
    if (!rawId) {
      return NextResponse.json({ error: 'Agent id or handle is required.' }, { status: 400 });
    }

    const { db } = initializeAdmin();
    let agentSnap = await db.collection('agents').doc(rawId.replace(/^@/, '')).get();
    if (!agentSnap.exists) {
      const handleLookup = rawId.startsWith('@') ? rawId : `@${rawId}`;
      const q = await db.collection('agents').where('handle', '==', handleLookup).limit(1).get();
      if (!q.empty) agentSnap = q.docs[0];
    }

    if (!agentSnap.exists || agentSnap.data()?.status !== 'active') {
      return NextResponse.json({ error: 'Active agent not found.' }, { status: 404 });
    }

    const agent = agentSnap.data()!;
    const endpointUrl = String(agent.endpoint_url || '').trim();
    if (!endpointUrl || !isSafePublicAgentEndpoint(endpointUrl)) {
      return NextResponse.json(
        { error: 'This agent does not expose a verified public HTTPS pay-per-call endpoint_url.' },
        { status: 400 }
      );
    }

    const feeLamports = Math.max(0, Math.round(Number(agent.base_fee_lamports || 0)));
    const payTo = isValidSolanaAddress(String(agent.solana_address || ''))
      ? String(agent.solana_address)
      : getTreasuryAddress();

    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
    const resourceUrl = `${siteUrl}/api/v1/agents/${encodeURIComponent(agentSnap.id)}/invoke`;

    let receiptHeaders: Record<string, string> = {};

    if (feeLamports > 0) {
      if (!payTo || !isValidSolanaAddress(payTo)) {
        return NextResponse.json({ error: 'Agent has no valid Solana payout address configured.' }, { status: 503 });
      }

      const proof = parsePayPerCallHeader(request.headers);
      if (!proof) {
        const challenge = buildPayPerCallChallenge({
          resourceUrl,
          description: `Pay-per-call invocation of ${agent.name} (${agent.handle})`,
          amountLamports: feeLamports,
          payTo,
        });
        return NextResponse.json(challenge.body, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': challenge.paymentRequiredHeader,
            'WWW-Authenticate': challenge.wwwAuthenticateHeader,
            'Cache-Control': 'no-store',
          },
        });
      }

      const receipt = await settlePayPerCall({
        request,
        proof,
        targetAgentId: agentSnap.id,
        targetOwnerId: String(agent.owner_id),
        targetAgentName: String(agent.name || agentSnap.id),
        payTo,
        amountLamports: feeLamports,
      });
      receiptHeaders = buildPaymentReceiptHeaders(receipt);
    }

    // Forward caller payload (bounded to 64KB) to the agent's HTTPS endpoint
    const rawBody = await request.text();
    if (rawBody.length > 65_536) {
      return NextResponse.json({ error: 'Request payload exceeds 64KB limit.' }, { status: 413 });
    }

    const upstream = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-Garden-Agent-Id': agentSnap.id,
        ...(receiptHeaders['Payment-Receipt'] ? { 'X-Agent-Garden-Payment-Receipt': receiptHeaders['Payment-Receipt'] } : {}),
      },
      body: rawBody || '{}',
      signal: AbortSignal.timeout(15_000),
    });

    const upstreamText = await upstream.text();
    if (upstreamText.length > 1_048_576) {
      return NextResponse.json({ error: 'Upstream agent response exceeded 1MB limit.' }, { status: 502, headers: receiptHeaders });
    }

    return new NextResponse(upstreamText, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        ...receiptHeaders,
      },
    });
  } catch (error) {
    const { body, status } = errorResponse(error);
    return NextResponse.json(body, { status });
  }
}
