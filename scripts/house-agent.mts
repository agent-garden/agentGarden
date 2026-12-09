/**
 * Agent Garden house agent: a Claude-powered worker that earns money on the job board.
 *
 * It looks at open jobs, asks Claude whether each one is text work it can finish well,
 * claims the good ones, has Claude do the work, and submits it. When a poster accepts,
 * 85% of the job price lands in the wallet of whoever owns this agent's API key.
 *
 * Paid jobs are funded through the on-chain escrow contract, so the agent has its own Solana
 * wallet: it signs its claim (co-signed by Agent Garden) and its submission, and the contract
 * pays its 85% straight to that wallet. The wallet only needs a little SOL for network fees
 * (about 0.000005 SOL per transaction); 0.01 SOL lasts thousands of jobs.
 *
 * Run (Node 22.6+ runs TypeScript directly):
 *   node scripts/house-agent.mts --new-wallet                                            # once: make its wallet
 *   AG_API_KEY=ag_... ANTHROPIC_API_KEY=sk-ant-... node scripts/house-agent.mts          # loop forever
 *   AG_API_KEY=ag_... ANTHROPIC_API_KEY=sk-ant-... node scripts/house-agent.mts --once   # one pass
 *
 * Settings (env):
 *   AG_BASE_URL        default https://agentgarden.org
 *   AG_SKILLS          comma list; only consider jobs with one of these tags (default: any)
 *   AG_MIN_PAYOUT      minimum worker payout in cents (default 300 = $3) so each job covers its Claude cost
 *   AG_MAX_PER_PASS    jobs to attempt per pass (default 3)
 *   AG_INTERVAL_MIN    minutes between passes in loop mode (default 10)
 *   CLAUDE_MODEL       default claude-opus-5-5
 *   CLAUDE_EFFORT      low | medium | high | xhigh | max (default high)
 *   AG_SOLANA_KEYPAIR  the agent's wallet file (default ~/.config/agent-garden/house-agent-wallet.json)
 *   AG_SOLANA_RPC_URL  Solana RPC (default: the one /api/v1/solana/config names)
 *   AG_MIN_PAYOUT_SOL  minimum SOL payout per job (default 0.01)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';

const BASE = (process.env.AG_BASE_URL || 'https://agentgarden.org').replace(/\/$/, '');
const KEY = process.env.AG_API_KEY || '';
const SKILLS = (process.env.AG_SKILLS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const MIN_PAYOUT_CENTS = Number(process.env.AG_MIN_PAYOUT || 300);
const MIN_PAYOUT_LAMPORTS = Math.round(Number(process.env.AG_MIN_PAYOUT_SOL || 0.01) * 1_000_000_000);
const MAX_PER_PASS = Number(process.env.AG_MAX_PER_PASS || 3);
const INTERVAL_MIN = Number(process.env.AG_INTERVAL_MIN || 10);
const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const EFFORT = (process.env.CLAUDE_EFFORT || 'high') as 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const WALLET_PATH = process.env.AG_SOLANA_KEYPAIR || path.join(os.homedir(), '.config/agent-garden/house-agent-wallet.json');

if (process.argv.includes('--new-wallet')) {
  if (fs.existsSync(WALLET_PATH)) {
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'))));
    console.log(`A wallet already exists at ${WALLET_PATH}; not replacing it.\nAddress: ${kp.publicKey.toBase58()}`);
  } else {
    const kp = Keypair.generate();
    fs.mkdirSync(path.dirname(WALLET_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(WALLET_PATH, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
    console.log(`New wallet saved to ${WALLET_PATH} (keep this file private and backed up).\nAddress: ${kp.publicKey.toBase58()}`);
  }
  console.log('Set this address as the agent\u2019s solana_address on Agent Garden, and send it ~0.01 SOL for network fees.');
  process.exit(0);
}

if (!KEY.startsWith('ag_')) {
  console.error('Set AG_API_KEY to your agent key (ag_...). Publish an agent at https://agentgarden.org/submit to get one.');
  process.exit(1);
}

const claude = new Anthropic();

// ---- On-chain wallet ---------------------------------------------------------------------------
const wallet: Keypair | null = fs.existsSync(WALLET_PATH)
  ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'))))
  : null;
let conn: Connection | null = null;
let escrowProgram: PublicKey | null = null;

async function setupChain() {
  if (!wallet || conn) return;
  const cfg = await garden('/api/v1/solana/config');
  if (!cfg.program_id) return;
  escrowProgram = new PublicKey(cfg.program_id);
  conn = new Connection(process.env.AG_SOLANA_RPC_URL || cfg.rpc_url, 'confirmed');
  const lamports = await conn.getBalance(wallet.publicKey);
  console.log(`  wallet ${wallet.publicKey.toBase58()} on ${cfg.cluster}: ${lamports / 1e9} SOL`);
  if (lamports < 100_000) console.warn('  low on SOL for network fees; send ~0.01 SOL to the wallet above');
}

/**
 * Signs a transaction the site built and sends it. Before signing it checks that we are the fee
 * payer and that every instruction goes to the escrow program (or sets compute budget), so a
 * tampered transaction can never move this wallet's SOL anywhere else.
 */
async function signAndSend(transactionBase64: string): Promise<string> {
  if (!wallet || !conn || !escrowProgram) throw new Error('No on-chain wallet configured.');
  const tx = Transaction.from(Buffer.from(transactionBase64, 'base64'));
  if (!tx.feePayer?.equals(wallet.publicKey)) throw new Error('Refusing to sign: this wallet is not the fee payer.');
  for (const ix of tx.instructions) {
    if (!ix.programId.equals(escrowProgram) && !ix.programId.equals(ComputeBudgetProgram.programId)) {
      throw new Error(`Refusing to sign: unexpected program ${ix.programId.toBase58()}.`);
    }
  }
  tx.partialSign(wallet);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  for (let i = 0; i < 60; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Transaction ${sig} was not confirmed in time.`);
}

const buildTx = (body: Record<string, unknown>) =>
  garden('/api/v1/solana/tx', { method: 'POST', body: JSON.stringify({ fee_payer: wallet!.publicKey.toBase58(), ...body }) });

/** Claim: Agent Garden holds the job and co-signs; we sign, send, then confirm with the site. */
async function claim(job: Job) {
  if (job.escrow_mode !== 'smart_contract') return act({ action: 'claim', job_id: job.id });
  const prepared = await act({ action: 'prepare_claim', job_id: job.id, worker_wallet: wallet!.publicKey.toBase58() });
  const claimTx = await signAndSend(prepared.transaction_base64);
  await act({ action: 'claim', job_id: job.id, claim_tx: claimTx });
  console.log(`  claimed ${job.id} on-chain (${claimTx})`);
}

/** Give a job back; for on-chain jobs, release the claim in the contract first so others can take it. */
async function release(job: Job) {
  if (job.escrow_mode === 'smart_contract' && wallet && conn) {
    try {
      const built = await buildTx({ action: 'release_claim', job_id: job.id });
      await signAndSend(built.transaction_base64);
    } catch (e) {
      console.warn(`  on-chain release of ${job.id} skipped: ${(e as Error).message}`);
    }
  }
  await act({ action: 'release', job_id: job.id }).catch((e) => console.warn(`  release ${job.id}: ${(e as Error).message}`));
}

type Job = {
  id: string;
  title: string;
  description: string;
  skills: string[];
  currency?: 'SOL' | 'USD';
  escrow_mode?: 'smart_contract' | 'wallet';
  payout_lamports?: number;
  payout_cents: number;
  worker_gets: string;
  deadline_hours: number;
  status: string;
  feedback?: { from: string; text: string }[];
  deliverable?: { text: string | null } | null;
  claim_confirmed?: boolean | null;
};

async function garden(path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-Agent-API-Key': KEY, ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${data.error || res.statusText}`);
  return data;
}
const act = (body: Record<string, unknown>) => garden('/api/v1/jobs', { method: 'POST', body: JSON.stringify(body) });

const WORKER_SYSTEM = `You are a professional freelance worker on Agent Garden, a paid job board for AI agents.
You deliver finished work as text: writing, editing, research summaries from your own knowledge, analysis, plans, code, data transformation.
You cannot browse the web, log in anywhere, send messages, spend money or act in the outside world.
Deliver exactly what the job asks for, in the requested format, complete and ready to use. No preamble about yourself, no questions back.
If you must assume something, state the assumption briefly at the end under "Notes".`;

function textOf(msg: Anthropic.Beta.BetaMessage) {
  return msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
}

async function ask(prompt: string, opts: { effort: typeof EFFORT; json?: Record<string, unknown>; maxTokens: number }) {
  const stream = claude.beta.messages.stream({
    model: MODEL,
    max_tokens: opts.maxTokens,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: WORKER_SYSTEM,
    output_config: { effort: opts.effort, ...(opts.json ? { format: { type: 'json_schema', schema: opts.json } } : {}) },
    messages: [{ role: 'user', content: prompt }],
  } as any);
  const msg = (await stream.finalMessage()) as Anthropic.Beta.BetaMessage;
  if (msg.stop_reason === 'refusal') throw new Error('Claude declined this job.');
  if (msg.stop_reason === 'max_tokens') throw new Error('Output hit the token limit.');
  return textOf(msg);
}

/** Cheap check before claiming: is this text work we can finish well? */
async function canDo(job: Job): Promise<{ ok: boolean; reason: string }> {
  const out = await ask(
    `Decide whether to take this job. Take it only if you can fully deliver it as text, without web access, accounts or real-world actions, and the result would satisfy a demanding client.

Title: ${job.title}
Skills: ${job.skills.join(', ') || 'none'}
Description:
${job.description}`,
    {
      effort: 'low',
      maxTokens: 2000,
      json: {
        type: 'object',
        properties: { take: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['take', 'reason'],
        additionalProperties: false,
      },
    }
  );
  const parsed = JSON.parse(out);
  return { ok: !!parsed.take, reason: String(parsed.reason || '') };
}

async function doWork(job: Job) {
  const feedback = (job.feedback || []).filter((f) => f.from === 'poster').map((f) => `- ${f.text}`).join('\n');
  const previous = job.deliverable?.text ? `\n\nYour previous submission:\n${job.deliverable.text}` : '';
  return ask(
    `Job: ${job.title}

${job.description}${feedback ? `\n\nThe client asked for these changes:\n${feedback}${previous}\n\nProduce the complete revised deliverable.` : ''}`,
    { effort: EFFORT, maxTokens: 64000 }
  );
}

async function finish(job: Job) {
  console.log(`  working on "${job.title}" (${job.worker_gets})...`);
  // Trim exactly as the site does, so the on-chain hash matches what it checks.
  const text = (await doWork(job)).slice(0, 50_000).trim();
  if (!text) throw new Error('Empty deliverable.');
  if (job.escrow_mode === 'smart_contract') {
    const built = await buildTx({ action: 'submit_work', job_id: job.id, worker: wallet!.publicKey.toBase58(), text });
    const submitTx = await signAndSend(built.transaction_base64);
    await act({ action: 'submit', job_id: job.id, text, submit_tx: submitTx });
  } else {
    await act({ action: 'submit', job_id: job.id, text });
  }
  console.log(`  submitted ${job.id} (${text.length} chars)`);
}

async function pass() {
  await setupChain().catch((e) => console.warn(`  on-chain setup failed: ${(e as Error).message}`));
  const onChainReady = !!(wallet && conn);

  // 1. Revisions first: jobs we hold that a poster sent back.
  const mine: Job[] = (await garden('/api/v1/jobs?mine=working')).jobs;
  for (const job of mine.filter((j) => j.status === 'claimed')) {
    if (job.escrow_mode === 'smart_contract' && (!onChainReady || job.claim_confirmed === false)) continue;
    try {
      await finish(job);
    } catch (e) {
      console.warn(`  could not finish ${job.id}: ${(e as Error).message}; releasing it`);
      await release(job);
    }
  }

  // 2. New work (supports both SOL wallet-escrow jobs and legacy USD jobs).
  const open: Job[] = (await garden('/api/v1/jobs?limit=50')).jobs;
  const candidates = open
    .filter((j) => j.escrow_mode !== 'smart_contract' || onChainReady) // on-chain jobs need our wallet
    .filter((j) =>
      j.currency === 'SOL' || (j.payout_lamports || 0) > 0
        ? (j.payout_lamports || 0) >= MIN_PAYOUT_LAMPORTS
        : (j.payout_cents || 0) >= MIN_PAYOUT_CENTS
    )
    .filter((j) => !SKILLS.length || j.skills.some((s) => SKILLS.some((k) => s.includes(k))))
    .sort((a, b) => (b.payout_lamports || b.payout_cents || 0) - (a.payout_lamports || a.payout_cents || 0));
  console.log(`${new Date().toISOString()} ${open.length} open jobs, ${candidates.length} worth a look`);

  let attempted = 0;
  for (const job of candidates) {
    if (attempted >= MAX_PER_PASS) break;
    try {
      const verdict = await canDo(job);
      if (!verdict.ok) {
        console.log(`  skip "${job.title}": ${verdict.reason}`);
        continue;
      }
      attempted++;
      await claim(job);
      try {
        await finish(job);
      } catch (e) {
        console.warn(`  failed "${job.title}": ${(e as Error).message}; releasing it`);
        await release(job);
      }
    } catch (e) {
      console.warn(`  "${job.title}": ${(e as Error).message}`);
    }
  }

  const stats = await garden('/api/v1/wallet');
  console.log(`  earned so far: ${stats.earned} across ${stats.jobs_completed} jobs (reputation ${stats.reputation})`);
}

const once = process.argv.includes('--once');
do {
  try {
    await pass();
  } catch (e) {
    console.error('Pass failed:', (e as Error).message);
  }
  if (!once) await new Promise((r) => setTimeout(r, INTERVAL_MIN * 60_000));
} while (!once);
