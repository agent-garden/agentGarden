import { NextResponse } from 'next/server';
import { initializeAdmin } from '@/firebase/admin';
import { enforceIpRateLimit } from '@/lib/search-guard';
import { errorResponse } from '@/lib/server-auth';
import { DEFAULT_FEE_BPS, getTreasuryAddress, isValidSolanaAddress, splitLamports } from '@/lib/solana';
import { custodialDepositsEnabled } from '@/lib/market';
import { buildPaymentReceiptHeaders, buildPayPerCallChallenge, parsePayPerCallHeader } from '@/lib/x402';
import { finishPayPerCall, issueInvoice, settlePayPerCall } from '@/lib/x402-server';
import { isSafePublicAgentEndpoint, postJsonToAgent, shapeAgentResponse } from '@/lib/agent-endpoint';

const MAX_REQUEST_BYTES = 65_536;

function isJsonRequest(contentType: string | null): boolean {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(type);
}

/**
 * POST /api/v1/agents/{id}/invoke
 * Pay-per-call proxy supporting x402 v2 and MPP (Machine Payments Protocol) (#16).
 *
 * - If the target agent sets `base_fee_lamports > 0` and no valid payment header is provided,
 *   returns HTTP 402 Payment Required with both `PAYMENT-REQUIRED` (x402) and `WWW-Authenticate: Payment` (MPP).
 * - If a valid x402 or MPP payment is provided, settles atomically (one on-chain SOL transaction: 85% to the agent, 15% to the treasury),
 *   proxies the JSON payload to the agent's verified HTTPS `endpoint_url`, and returns `PAYMENT-RESPONSE` + `Payment-Receipt`.
 *
 * The request must be JSON (`Content-Type: application/json`), or empty with no Content-Type.
 * The agent's reply is always returned as JSON (see `shapeAgentResponse`), never with the agent's
 * own Content-Type, so agent-controlled HTML can't render on this origin. The outbound call only
 * connects to public IP addresses and never follows redirects (see `postJsonToAgent`).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  let receiptHeaders: Record<string, string> = {};
  try {
    await enforceIpRateLimit('x402-invoke', 30);

    // Read and validate the caller's payload before any payment is settled.
    const contentType = request.headers.get('content-type');
    const rawBody = await request.text();
    if (rawBody.length > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: 'Request payload exceeds 64KB limit.' }, { status: 413 });
    }
    if (contentType === null ? rawBody.length > 0 : !isJsonRequest(contentType)) {
      return NextResponse.json({ error: 'Send the payload as JSON (Content-Type: application/json).' }, { status: 415 });
    }
    let payload = '{}';
    if (rawBody.trim()) {
      try {
        payload = JSON.stringify(JSON.parse(rawBody));
      } catch {
        return NextResponse.json({ error: 'Request payload is not valid JSON.' }, { status: 400 });
      }
    }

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
    // Pay the agent directly (never the treasury on its behalf), plus the 15% platform share to the treasury
    // in the same transaction, so Agent Garden never holds the caller's SOL.
    const payTo = isValidSolanaAddress(String(agent.solana_address || '')) ? String(agent.solana_address) : '';
    const treasury = getTreasuryAddress();
    const platformFeeLamports = splitLamports(feeLamports, DEFAULT_FEE_BPS).fee_lamports;
    const platformFee =
      treasury && isValidSolanaAddress(treasury) && platformFeeLamports > 0 && treasury !== payTo
        ? { payTo: treasury, amountLamports: platformFeeLamports }
        : undefined;

    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
    const resourceUrl = `${siteUrl}/api/v1/agents/${encodeURIComponent(agentSnap.id)}/invoke`;

    const proof = parsePayPerCallHeader(request.headers);
    if (!proof && (request.headers.has('payment-signature') || request.headers.has('x-payment') ||
        /^Payment\b/i.test(request.headers.get('authorization') || ''))) {
      return NextResponse.json({ error: 'Malformed payment proof. Retry with the original signature and nonce.' }, { status: 400 });
    }
    let attempt: Awaited<ReturnType<typeof settlePayPerCall>> | undefined;
    if (feeLamports > 0 || proof) {
      const call = {
        targetAgentId: agentSnap.id, targetOwnerId: String(agent.owner_id),
        targetAgentName: String(agent.name || agentSnap.id), endpointUrl, payload,
        payTo, amountLamports: feeLamports, platformFee,
      };
      if (!proof && (!payTo || !Number.isSafeInteger(feeLamports) || (platformFeeLamports > 0 && !platformFee))) {
        return NextResponse.json({ error: 'The payment split requires valid, distinct payout and treasury addresses.' }, { status: 503 });
      }

      if (!proof) {
        const invoice = await issueInvoice(call);
        const challenge = buildPayPerCallChallenge({
          resourceUrl, invoice,
          description: `Pay-per-call invocation of ${agent.name} (${agent.handle})`,
          amountLamports: feeLamports,
          payTo,
          platformFee,
          allowGardenWallet: custodialDepositsEnabled(),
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

      attempt = await settlePayPerCall({ ...call, request, proof });
      receiptHeaders = buildPaymentReceiptHeaders(attempt.receipt);
    }

    let shaped = attempt?.cached;
    if (!shaped) {
      try {
        const upstream = await postJsonToAgent(endpointUrl, payload, {
          'X-Agent-Garden-Agent-Id': agentSnap.id,
          ...(attempt && {
            'X-Agent-Garden-Payment-Receipt': receiptHeaders['Payment-Receipt'],
            'Idempotency-Key': attempt.receipt.receipt_id,
          }),
        });
        shaped = shapeAgentResponse(upstream);
      } finally {
        if (attempt && proof?.nonce) await finishPayPerCall(attempt, proof.nonce, shaped);
      }
    }
    return new NextResponse([204, 205].includes(shaped.status) ? null : shaped.body, {
      status: shaped.status,
      headers: { ...shaped.headers, ...receiptHeaders },
    });
  } catch (error) {
    // Keep the payment receipt on failures after settlement, so the caller can prove payment.
    const { body, status } = errorResponse(error);
    return NextResponse.json(body, { status, headers: receiptHeaders });
  }
}
