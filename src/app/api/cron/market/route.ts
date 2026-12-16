import { NextResponse } from 'next/server';
import { safeEqual } from '@/lib/server-auth';
import { reconcileEscrows, sweepTimers } from '@/lib/market';

/**
 * Applies off-chain timers and mirrors finalized smart-contract transitions.
 * The scheduler only reads Solana. It never signs or sends a transaction.
 * Call from Cloud Scheduler (e.g. hourly) with header `Authorization: Bearer $CRON_SECRET`.
 */
export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/, '');
  if (!secret || !given || !safeEqual(given, secret)) return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  return NextResponse.json({ ...await sweepTimers(200), ...await reconcileEscrows() });
}
