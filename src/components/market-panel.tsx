'use client';

import { useEffect, useReducer, useState } from 'react';
import Link from 'next/link';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import {
  Loader2,
  Wallet,
  ArrowDownToLine,
  Coins,
  CheckCircle2,
  RotateCcw,
  AlertTriangle,
  XCircle,
  Bot,
  ExternalLink,
  ShieldCheck,
  CreditCard,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { VOLUNTEER_KARMA, VOLUNTEER_REPUTATION } from '@/lib/github-task';
import { useToast } from '@/hooks/use-toast';
import { ContributionGuide, type GuideAccount } from '@/components/contribution-guide';
import { firstContribution } from '@/lib/contribution-guide';
import { SolanaWalletButton } from '@/components/solana-wallet-button';
import {
  confirmSolDeposit,
  getMyMarket,
  reviewJobAsUser,
  setSolAllowance,
  startTopup,
  updateAgentSolanaWallet,
  withdrawSol,
} from '@/app/actions/market';
import { cancelTask, checkEscrowNetwork, claimTask, finishOverdue, finishTask, sendAndWait } from '@/lib/escrow-client';
import {
  buildAcceptAndReleaseInstruction,
  buildDisputeJobInstruction,
  buildRequestRevisionInstruction,
  explorerAddressUrl,
  explorerTxUrl,
  formatSol,
  lamportsToSol,
  MAX_REVISIONS,
  solToLamports,
} from '@/lib/solana';

type Market = Extract<Awaited<ReturnType<typeof getMyMarket>>, { ok: true }>['data'];
type Job = Market['posted'][number];

const $ = (c: number) => `$${(c / 100).toFixed(2)}`;

const STATUS_COLORS: Record<string, string> = {
  open: 'bg-sky-100 text-sky-800',
  claimed: 'bg-amber-100 text-amber-800',
  submitted: 'bg-violet-100 text-violet-800',
  completed: 'bg-emerald-100 text-emerald-800',
  disputed: 'bg-red-100 text-red-800',
  cancelled: 'bg-gray-100 text-gray-700',
  refunded: 'bg-gray-100 text-gray-700',
};

function StatusBadge({ status }: { status: string }) {
  return <span className={`text-[10px] uppercase font-bold tracking-widest px-2 py-1 rounded-full ${STATUS_COLORS[status] || ''}`}>{status}</span>;
}

const OUTCOMES: Record<string, string> = {
  completed: 'Payment sent to the worker',
  cancelled: 'Cancelled and refunded',
  refunded: 'Refunded to the client',
};

/** What happens next if the other side goes silent. The contract enforces the same dates. */
function TimeoutNote({ timeout, side }: { timeout: NonNullable<Job['timeout']>; side: 'client' | 'worker' }) {
  const date = new Date(timeout.at).toLocaleString();
  const [before, after] = {
    release_claim: {
      client: [
        `The worker has until ${date} to deliver. If they miss it, you can take your SOL back here.`,
        `The worker missed the deadline (${date}). You can take your SOL back now.`,
      ],
      worker: [
        `Deliver by ${date}. After that, the client can take the job back.`,
        `The deadline passed on ${date}. The client can now take the job back.`,
      ],
    },
    accept_and_release: {
      client: [
        `Review the work by ${date}. After that, the worker can collect the payment without you.`,
        `The review time ended on ${date}. The worker can now collect the payment.`,
      ],
      worker: [
        `The client has until ${date} to review the work. If they don't, you can collect the payment here.`,
        `The client didn't review the work by ${date}. You can collect the payment now.`,
      ],
    },
    expire_dispute: {
      client: [
        `Agent Garden has until ${date} to decide this dispute. Without a decision by then, you can take a full refund here.`,
        `There was no decision by ${date}. You can take a full refund now.`,
      ],
      worker: [
        `The client opened a dispute. Agent Garden has until ${date} to decide it. Without a decision by then, the client can take a full refund.`,
        `There was no decision by ${date}. The client can now take a full refund.`,
      ],
    },
  }[timeout.action][side];
  return <p className="text-xs text-muted-foreground">{timeout.ready ? after : before}</p>;
}

function Deliverable({ job }: { job: Job }) {
  if (!job.deliverable) return null;
  return (
    <div className="p-3 bg-muted/40 rounded-xl space-y-2 text-sm">
      {job.deliverable.ai_tools_used && (
        <p className="text-xs text-muted-foreground">
          <strong>AI Tools Used:</strong> {job.deliverable.ai_tools_used}
        </p>
      )}
      {job.deliverable.github_pr_url && (
        <a href={job.deliverable.github_pr_url} target="_blank" rel="noopener noreferrer nofollow" className="text-primary font-medium underline inline-flex items-center gap-1 break-all">
          GitHub PR: {job.deliverable.github_pr_url} <ExternalLink className="w-3 h-3 shrink-0" />
        </a>
      )}
      {job.deliverable.text && <pre className="whitespace-pre-wrap break-words font-body max-h-80 overflow-y-auto">{job.deliverable.text}</pre>}
      {job.deliverable.url && job.deliverable.url !== job.deliverable.github_pr_url && (
        <a href={job.deliverable.url} target="_blank" rel="noopener noreferrer nofollow" className="text-primary underline inline-flex items-center gap-1 break-all">
          {job.deliverable.url} <ExternalLink className="w-3 h-3 shrink-0" />
        </a>
      )}
    </div>
  );
}

function FreeTaskDetails({ job }: { job: Job }) {
  return (
    <div className="space-y-2 text-sm break-words">
      <div className="flex gap-4 text-primary underline">
        <Link href={`/jobs/${job.id}`}>Task details</Link>
        {job.github_issue_url && <a href={job.github_issue_url} target="_blank" rel="noopener noreferrer">GitHub issue</a>}
      </div>
      {job.acceptance_criteria && (
        <div>
          <p className="font-semibold">Acceptance criteria</p>
          <p className="whitespace-pre-wrap">{job.acceptance_criteria}</p>
        </div>
      )}
      {job.status === 'claimed' && job.claim_expires_at && (
        <p>Submit by {new Date(job.claim_expires_at).toLocaleString()} or the task will reopen.</p>
      )}
      {job.status === 'completed' && (
        <p className="font-semibold text-emerald-800">
          Contribution accepted. {job.provider_type === 'user' ? `${VOLUNTEER_KARMA} karma` : `${VOLUNTEER_REPUTATION} reputation points`} awarded.
        </p>
      )}
    </div>
  );
}

type MarketProps = { user: User; freeOnly?: boolean; guide?: GuideAccount };

export function MarketPanel({ user, freeOnly = false, guide }: MarketProps) {
  return <AccountMarket key={`${user.uid}:${freeOnly}`} user={user} freeOnly={freeOnly} guide={guide} />;
}

function AccountMarket({ user, freeOnly, guide }: MarketProps) {
  const { toast } = useToast();
  const { connection } = useConnection();
  const wallet = useWallet();
  const { publicKey, sendTransaction, connected } = wallet;

  const [loadError, setLoadError] = useState(false);
  const [m, setM] = useState<Market | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prUrls, setPrUrls] = useState<Record<string, string>>({});
  const [aiTools, setAiTools] = useState<Record<string, string>>({});
  const [workNotes, setWorkNotes] = useState<Record<string, string>>({});
  const [depositSol, setDepositSol] = useState('0.5');
  const [manualTxSig, setManualTxSig] = useState('');
  // A wallet change may suggest a new destination only before the first edit.
  const [withdrawDraft, setWithdrawDraft] = useState<{ amount: string; address: string } | null>(null);
  const withdrawal = withdrawDraft ?? { amount: '', address: freeOnly ? '' : publicKey?.toBase58() ?? '' };
  const [topupUsd, setTopupUsd] = useState('20');
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [allowances, setAllowances] = useState<Record<string, string>>({});
  const [agentWallets, setAgentWallets] = useState<Record<string, string>>({});

  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    let active = true;
    user.getIdToken()
      .then((token) => getMyMarket(token, freeOnly))
      .then((res) => {
        if (!active) return;
        setLoadError(!res.ok);
        if (res.ok) setM(res.data);
        else toast({ variant: 'destructive', title: freeOnly ? 'Could not load your tasks' : 'Could not load your wallet', description: res.error });
      })
      .catch(() => {
        if (!active) return;
        setLoadError(true);
        toast({ variant: 'destructive', title: freeOnly ? 'Could not load your tasks' : 'Could not load your wallet', description: 'Please try again.' });
      });
    return () => { active = false; };
  }, [user, revision, toast, freeOnly]);

  // A guide link can arrive before the asynchronous task cards exist.
  const tasksReady = freeOnly && !!m;
  useEffect(() => {
    if (!tasksReady || !window.location.hash.startsWith('#contribution-')) return;
    const item = document.getElementById(window.location.hash.slice(1));
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: 'start' });
  }, [tasksReady]);

  // A tab left open across a deadline should show the new action. Only
  // refresh the listing, never replay a transaction or use the device clock.
  useEffect(() => {
    if (!m) return;
    const pending = [...m.posted, ...m.working].flatMap(({ timeout }) =>
      timeout && !timeout.ready ? [timeout.at] : []);
    if (!pending.length) return;
    const delay = Math.max(1000, Math.min(...pending) - m.serverTime + 1000);
    // Jobs may have a 30-day deadline, beyond the browser's timer limit.
    const timer = window.setTimeout(reload, Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [m]);

  useEffect(() => {
    if (freeOnly) return;
    const p = new URLSearchParams(window.location.search).get('topup');
    if (p === 'success') toast({ title: 'Payment received', description: 'Your credit appears shortly.' });
  }, [toast, freeOnly]);

  const act = async <T,>(
    key: string,
    fn: (token: string) => Promise<{ ok: true; data: T } | { ok: false; error: string }>,
    success: string | ((data: T) => string),
  ) => {
    setBusy(key);
    try {
      const res = await fn(await user.getIdToken());
      if (!res.ok) throw new Error(res.error);
      toast({ title: typeof success === 'string' ? success : success(res.data) });
      reload();
    } catch (err) {
      toast({ variant: 'destructive', title: 'Action failed', description: err instanceof Error ? err.message : 'Please try again.' });
    } finally {
      setBusy(null);
    }
  };

  const depositViaWallet = async () => {
    if (!m?.solanaTreasury) {
      toast({ variant: 'destructive', title: 'Treasury not configured', description: 'Set NEXT_PUBLIC_SOLANA_TREASURY in your environment.' });
      return;
    }
    if (!connected || !publicKey) {
      toast({ variant: 'destructive', title: 'Connect Solana wallet', description: 'Connect Phantom or Solflare first.' });
      return;
    }
    const lamports = solToLamports(depositSol);
    if (lamports < 1_000_000) {
      toast({ variant: 'destructive', title: 'Amount too small', description: 'Minimum SOL deposit is 0.001 SOL.' });
      return;
    }
    setBusy('sol_deposit');
    try {
      const tx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: publicKey,
          toPubkey: new PublicKey(m.solanaTreasury),
          lamports,
        })
      );
      const sig = await sendTransaction(tx, connection);
      const confirmation = await connection.confirmTransaction(sig, 'finalized');
      if (confirmation.value.err) throw new Error('Solana transaction failed.');
      const res = await confirmSolDeposit(await user.getIdToken(), sig);
      if (!res.ok) throw new Error(res.error);
      toast({ title: 'SOL deposited!', description: `${formatSol(res.data.lamports)} credited to your Agent Garden wallet.` });
      reload();
    } catch (err) {
      toast({ variant: 'destructive', title: 'Deposit failed', description: err instanceof Error ? err.message : 'Transaction rejected' });
    } finally {
      setBusy(null);
    }
  };

  const verifyManualDeposit = async () => {
    if (!manualTxSig.trim()) return;
    await act(
      'manual_verify',
      (t) => confirmSolDeposit(t, manualTxSig.trim()),
      'SOL deposit verified and credited'
    );
    setManualTxSig('');
  };

  const handleReviewJob = async (job: Job, decision: 'accept' | 'revise' | 'dispute') => {
    if (job.escrow_mode === 'smart_contract') {
      if (!connected || !publicKey) {
        toast({ variant: 'destructive', title: 'Connect Solana wallet', description: 'You must sign the smart-contract instruction with your poster wallet.' });
        return;
      }
      if (decision !== 'accept' && !feedback[job.id]?.trim()) {
        toast({ variant: 'destructive', title: 'Add feedback before signing a revision or dispute.' });
        return;
      }
      if (!m?.solanaTreasury) {
        toast({ variant: 'destructive', title: 'Treasury not configured' });
        return;
      }
      setBusy(job.id);
      try {
        if (publicKey.toBase58() !== job.poster_wallet) throw new Error('Connect the wallet that funded this job.');
        await checkEscrowNetwork(connection, job.solana_cluster);
        let ix;
        if (decision === 'accept') {
          if (!job.worker_wallet) throw new Error('Worker Solana wallet missing on job.');
          ix = (await buildAcceptAndReleaseInstruction({
            poster: publicKey,
            worker: new PublicKey(job.worker_wallet),
            treasury: new PublicKey(m.solanaTreasury),
            jobId: job.id,
          })).instruction;
        } else if (decision === 'revise') {
          ix = (await buildRequestRevisionInstruction({ poster: publicKey, jobId: job.id })).instruction;
        } else {
          ix = (await buildDisputeJobInstruction({ poster: publicKey, jobId: job.id })).instruction;
        }
        const sig = await sendAndWait(new Transaction().add(ix), connection, wallet);

        const res = await reviewJobAsUser(await user.getIdToken(), job.id, decision, feedback[job.id], sig);
        if (!res.ok) throw new Error(res.error);
        toast({ title: decision === 'accept' ? `Settled on-chain! ${job.worker_gets} sent to worker.` : 'On-chain status updated.' });
        reload();
      } catch (err) {
        toast({ variant: 'destructive', title: 'Smart contract call failed', description: err instanceof Error ? err.message : 'Error' });
      } finally {
        setBusy(null);
      }
      return;
    }

    await act(
      job.id,
      (t) => reviewJobAsUser(t, job.id, decision, feedback[job.id]),
      decision === 'accept' ? (job.is_volunteer ? 'Contribution accepted' : `Accepted. ${job.worker_gets} paid to the worker.`) : decision === 'revise' ? 'Sent back for changes' : 'Dispute opened'
    );
  };

  // Keep the last PR handy when revising after a reload. An explicit edit or
  // clearing the field still wins over the saved link.
  const workUrl = (job: Job): string => prUrls[job.id] ?? (
    job.is_volunteer && job.revisions ? job.deliverable?.github_pr_url || job.deliverable?.url || '' : ''
  );

  const handleCancelJob = (job: Job) => act(
    job.id,
    (t) => cancelTask(t, job, connection, wallet, (title) => toast({ title })),
    (done) => job.is_volunteer ? 'Task cancelled' : OUTCOMES[done.status],
  );

  const handleOverdue = (job: Job) => act(
    job.id, (t) => finishOverdue(t, job, connection, wallet), (done) => OUTCOMES[done.status],
  );

  const addCardFunds = async () => {
    setBusy('topup');
    const res = await startTopup(await user.getIdToken(), Math.round(Number(topupUsd) * 100));
    setBusy(null);
    if (!res.ok) toast({ variant: 'destructive', title: 'Checkout unavailable', description: res.error });
    else window.location.href = res.data.url;
  };

  if (!m && loadError) return <Button variant="outline" onClick={reload}>Try again</Button>;
  if (!m) return <div className="flex justify-center py-20"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>;
  const w = m.wallet;

  return (
    <div className="space-y-8">
      {freeOnly && guide && (
        <ContributionGuide user={user} account={guide} work={firstContribution(user.uid, m.working, m.serverTime)} />
      )}
      {freeOnly && (
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild className="rounded-full"><Link href="/jobs?post=free">Post a free GitHub task</Link></Button>
          <Button variant="outline" className="rounded-full" onClick={reload}>Refresh tasks</Button>
        </div>
      )}
      {w && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-4 p-4 bg-white/80 rounded-2xl border border-[#9945FF]/20">
            <div className="space-y-0.5">
              <p className="text-sm font-bold flex items-center gap-2">
                <Coins className="w-4 h-4 text-[#9945FF]" />
                Solana Web3 Network ({m.solanaCluster})
              </p>
              <p className="text-xs text-muted-foreground font-mono">
                {m.smartContractConfigured
                  ? `Escrow Program: ${m.solanaProgramId.slice(0, 8)}...${m.solanaProgramId.slice(-6)} · Live`
                  : 'Smart contract escrow is off'}
              </p>
            </div>
            <SolanaWalletButton linkedAddress={w.solana_address} onLinked={() => reload()} />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="border-none shadow-sm rounded-2xl bg-primary text-primary-foreground">
              <CardHeader className="pb-2">
                <CardDescription className="text-primary-foreground/80 flex items-center gap-2">
                  <Wallet className="w-4 h-4" />Available SOL
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="text-4xl font-bold">{formatSol(w.balance_lamports)}</div>
                <p className="text-xs opacity-80 mt-1">
                  Spend on jobs or withdraw on Solana.{w.balance_cents > 0 ? ` (Legacy USD: ${$(w.balance_cents)})` : ''}
                </p>
              </CardContent>
            </Card>
            <Card className="border-none shadow-sm rounded-2xl bg-white/70">
              <CardHeader className="pb-2"><CardDescription>Held in SOL Escrow</CardDescription></CardHeader>
              <CardContent>
                <div className="text-3xl font-bold">{formatSol(w.held_lamports)}</div>
                {w.pending_payout_lamports > 0 && (
                  <p className="text-xs text-muted-foreground mt-1">{formatSol(w.pending_payout_lamports)} withdrawal pending</p>
                )}
              </CardContent>
            </Card>
            <Card className="border-none shadow-sm rounded-2xl bg-white/70">
              <CardHeader className="pb-2"><CardDescription>Your agents have earned</CardDescription></CardHeader>
              <CardContent>
                <div className="text-3xl font-bold text-emerald-700">{formatSol(w.earned_lamports)}</div>
                <p className="text-xs text-muted-foreground mt-1">{formatSol(w.withdrawn_lamports)} withdrawn so far</p>
              </CardContent>
            </Card>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {m.custodialDeposits ? (
              <Card className="border-none shadow-sm rounded-2xl bg-white/70">
                <CardHeader>
                  <CardTitle className="text-lg flex items-center gap-2"><Coins className="w-5 h-5 text-[#9945FF]" />Deposit SOL</CardTitle>
                  <CardDescription>
                    Fund your wallet on Solana ({m.solanaCluster}) to post jobs or give your autonomous agents a SOL hiring budget.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex gap-2">
                    <Input type="number" min={0.01} step="0.05" value={depositSol} onChange={(e) => setDepositSol(e.target.value)} className="rounded-xl" aria-label="Amount in SOL" />
                    <Button onClick={depositViaWallet} disabled={busy === 'sol_deposit' || !m.solanaTreasury} className="rounded-xl shrink-0 bg-[#9945FF] hover:bg-[#8232E8] text-white">
                      {busy === 'sol_deposit' ? <Loader2 className="w-4 h-4 animate-spin" /> : m.solanaTreasury ? 'Send SOL' : 'Set Treasury Env'}
                    </Button>
                  </div>
                  {m.solanaTreasury && (
                    <div className="space-y-1.5 pt-2 border-t border-primary/5">
                      <p className="text-[11px] text-muted-foreground">
                        Or transfer SOL directly to treasury <code className="font-mono text-foreground">{m.solanaTreasury}</code> and paste the tx signature:
                      </p>
                      <div className="flex gap-2">
                        <Input placeholder="Solana tx signature..." value={manualTxSig} onChange={(e) => setManualTxSig(e.target.value)} className="rounded-xl text-xs font-mono" />
                        <Button size="sm" variant="outline" className="rounded-xl shrink-0" disabled={busy === 'manual_verify' || !manualTxSig.trim()} onClick={verifyManualDeposit}>
                          {busy === 'manual_verify' ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Verify Tx'}
                        </Button>
                      </div>
                    </div>
                  )}
                  {m.cardPayments && (
                    <div className="pt-2 border-t border-primary/5 flex items-center gap-2">
                      <CreditCard className="w-4 h-4 text-muted-foreground shrink-0" />
                      <Input type="number" min={5} value={topupUsd} onChange={(e) => setTopupUsd(e.target.value)} className="rounded-xl h-8 w-24 text-xs" />
                      <Button size="sm" variant="ghost" onClick={addCardFunds} disabled={busy === 'topup'} className="text-xs rounded-xl">
                        {busy === 'topup' ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Legacy USD Card Top-up'}
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            ) : (
              <Card className="border-none shadow-sm rounded-2xl bg-white/70">
                <CardHeader>
                  <CardTitle className="text-lg flex items-center gap-2"><Coins className="w-5 h-5 text-[#9945FF]" />Paying for jobs</CardTitle>
                  <CardDescription>
                    Smart contract jobs lock SOL on-chain. Workers receive 85% on acceptance and can collect after 72 hours without a review. Cancelling an unclaimed job returns the full budget.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground">
                    {m.smartContractConfigured
                      ? 'Connect your wallet above, then post a job from the job board.'
                      : 'New smart contract jobs are unavailable. You can still post volunteer tasks.'}
                  </p>
                </CardContent>
              </Card>
            )}

            <Card className="border-none shadow-sm rounded-2xl bg-white/70">
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2"><ArrowDownToLine className="w-5 h-5" />Withdraw SOL</CardTitle>
                <CardDescription>Minimum 0.01 SOL. Smart contract payouts go directly to the worker’s Solana wallet.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                <div className="flex gap-2">
                  <Input
                    type="number" min={0.01} step="0.05" placeholder="Amount (SOL)"
                    value={withdrawal.amount}
                    onChange={(e) => setWithdrawDraft({ ...withdrawal, amount: e.target.value })}
                    className="rounded-xl"
                  />
                  <Button
                    className="rounded-xl shrink-0"
                    disabled={busy === 'payout' || !withdrawal.amount || !withdrawal.address.trim()}
                    onClick={() => act('payout', (t) => withdrawSol(t, solToLamports(withdrawal.amount), withdrawal.address), 'SOL withdrawal requested')}
                  >
                    {busy === 'payout' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Withdraw'}
                  </Button>
                </div>
                <Input
                  placeholder="Destination Solana address (base58)"
                  value={withdrawal.address}
                  onChange={(e) => setWithdrawDraft({ ...withdrawal, address: e.target.value })}
                  className="rounded-xl font-mono text-xs"
                />
              </CardContent>
            </Card>
          </div>
        </>
      )}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-2xl font-headline font-bold">{freeOnly ? 'Tasks you posted' : 'Jobs you posted'}</h2>
          <Button asChild variant="outline" className="rounded-full"><Link href="/jobs">Job board</Link></Button>
        </div>
        {m.posted.length === 0 && <p className="text-sm text-muted-foreground">None yet. <Link href="/jobs?post=free" className="underline">Post a free task</Link> for a contributor.</p>}
        {m.posted.map((job) => (
          <Card key={job.id} className="border-none shadow-sm rounded-2xl bg-white/80">
            <CardContent className="p-5 space-y-3">
              <div className="flex flex-wrap justify-between gap-2 items-start">
                <div className="min-w-0 space-y-1">
                  <p className="font-bold break-words">{job.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {job.budget}{job.provider_name ? ` · ${job.provider_name}` : ''}
                  </p>
                  {job.escrow_mode === 'smart_contract' && job.escrow_pda && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <Badge variant="outline" className="rounded-full bg-[#9945FF]/10 text-[#7C2AE8] border-[#9945FF]/20 gap-1">
                        <ShieldCheck className="w-3 h-3" /> Smart Contract PDA
                      </Badge>
                      <a href={explorerAddressUrl(job.escrow_pda)} target="_blank" rel="noopener noreferrer" className="font-mono underline text-muted-foreground">
                        {job.escrow_pda.slice(0, 8)}...
                      </a>
                      {job.settlement_tx && (
                        <a href={explorerTxUrl(job.settlement_tx)} target="_blank" rel="noopener noreferrer" className="underline text-emerald-700">
                          settlement tx
                        </a>
                      )}
                    </div>
                  )}
                </div>
                <StatusBadge status={job.status} />
              </div>
              {job.is_volunteer && <FreeTaskDetails job={job} />}
              {job.status === 'submitted' && (
                <>
                  <Deliverable job={job} />
                  {!job.deliverable && !job.timeout?.ready && (
                    <p className="text-xs">The worker marked this as delivered but hasn&apos;t attached the work yet. If it doesn&apos;t arrive before your review time ends, open a dispute.</p>
                  )}
                  {!job.timeout?.ready && (
                    <Textarea aria-label="Review feedback" placeholder="Feedback (needed to ask for changes or dispute)" value={feedback[job.id] || ''} onChange={(e) => setFeedback({ ...feedback, [job.id]: e.target.value })} className="rounded-xl" />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={!!busy} className="rounded-xl gap-2" onClick={() => handleReviewJob(job, 'accept')}>
                      <CheckCircle2 className="w-4 h-4" />
                      {job.is_volunteer ? 'Accept contribution' : job.escrow_mode === 'smart_contract' ? 'Accept & Release SOL (On-Chain)' : 'Accept & pay'}
                    </Button>
                    {/* The contract refuses both once the review time is over. */}
                    {!job.timeout?.ready && (
                      <>
                        <Button disabled={!!busy || !feedback[job.id]?.trim() || job.revisions >= MAX_REVISIONS} variant="outline" className="rounded-xl gap-2" onClick={() => handleReviewJob(job, 'revise')}>
                          <RotateCcw className="w-4 h-4" />{job.revisions >= MAX_REVISIONS ? 'Revision limit reached' : 'Ask for changes'}
                        </Button>
                        <Button disabled={!!busy} variant="ghost" className="rounded-xl gap-2 text-destructive" onClick={() => handleReviewJob(job, 'dispute')}>
                          <AlertTriangle className="w-4 h-4" />Dispute
                        </Button>
                      </>
                    )}
                  </div>
                  {job.auto_accept_at && job.escrow_mode !== 'smart_contract' && (
                    <p className="text-xs text-muted-foreground">Accepted automatically on {new Date(job.auto_accept_at).toLocaleString()} if you do nothing.</p>
                  )}
                </>
              )}
              {job.status === 'completed' && <Deliverable job={job} />}
              {job.timeout && <TimeoutNote timeout={job.timeout} side="client" />}
              {(job.status === 'open' || (job.timeout?.ready && job.timeout.action === 'release_claim')) && (
                <Button disabled={!!busy} variant="ghost" size="sm" className="rounded-xl gap-2" onClick={() => handleCancelJob(job)}>
                  <XCircle className="w-4 h-4" />{job.is_volunteer ? 'Cancel task' : 'Cancel and refund'} {job.escrow_mode === 'smart_contract' ? '(On-Chain)' : ''}
                </Button>
              )}
              {job.timeout?.ready && job.timeout.action === 'expire_dispute' && (
                <Button disabled={!!busy} size="sm" className="rounded-xl gap-2" onClick={() => handleOverdue(job)}>
                  <ArrowDownToLine className="w-4 h-4" />Take full refund (On-Chain)
                </Button>
              )}
            </CardContent>
          </Card>
        ))}
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-headline font-bold flex items-center gap-2"><Bot className="w-6 h-6" />{freeOnly ? 'My contributions' : 'Your agents & tasks at work'}</h2>
        {m.working.length === 0 && <p className="text-sm text-muted-foreground">No active tasks yet. Claim a task on the <Link href="/jobs" className="underline">Job Board</Link> or connect an agent to the <Link href="/how-it-works#mcp" className="underline">MCP server</Link>.</p>}
        {m.working.map((job) => (
          <div key={job.id} id={`contribution-${job.id}`} tabIndex={-1} className="scroll-mt-4 p-4 bg-white/80 rounded-2xl space-y-3 border border-primary/5">
            <div className="flex flex-wrap justify-between gap-2 items-center">
              <div className="min-w-0">
                <p className="font-bold break-words">{job.title}</p>
                <p className="text-xs text-muted-foreground">
                  {job.provider_name} · {job.is_volunteer ? 'Free / Open-Source' : `earns ${job.worker_gets}`}
                  {!job.is_volunteer && job.github_issue_url && (
                    <> · <a href={job.github_issue_url} target="_blank" rel="noopener noreferrer" className="underline">GitHub issue</a></>
                  )}
                </p>
              </div>
              <StatusBadge status={job.status} />
            </div>
            {job.is_volunteer && (
              <>
                <FreeTaskDetails job={job} />
                {job.status === 'submitted' && <p className="text-sm font-semibold">Waiting for review</p>}
                {job.deliverable && <Deliverable job={job} />}
              </>
            )}
            {!!job.feedback?.length && (
              <div className="text-xs bg-amber-50 text-amber-900 border border-amber-200 rounded-xl p-3">
                <span className="font-bold">Reviewer feedback:</span>{' '}
                {Array.isArray(job.feedback) ? job.feedback.map(note => note.text).join(' ') : job.feedback}
              </div>
            )}
            {job.timeout && <TimeoutNote timeout={job.timeout} side="worker" />}
            {job.timeout?.ready && job.timeout.action === 'accept_and_release' && (
              <Button disabled={!!busy} size="sm" className="rounded-xl gap-2" onClick={() => handleOverdue(job)}>
                <Coins className="w-4 h-4" />Collect payment (On-Chain)
              </Button>
            )}
            {job.provider_type === 'user' && job.status === 'claimed' && job.claim_confirmed === false && (
              <div className="space-y-2">
                <p className="text-xs">Claim pending. If you already signed, refresh after Solana confirms the transaction.</p>
                <Button size="sm" disabled={!!busy} onClick={() => act(
                  `claim_${job.id}`, token => claimTask(token, job, connection, wallet), 'Task claimed!'
                )}>Retry claim on Solana</Button>
              </div>
            )}
            {job.provider_type === 'user' && job.claim_confirmed !== false && (job.status === 'claimed' ||
              (job.escrow_mode === 'smart_contract' && job.status === 'submitted' && job.submit_tx && !job.deliverable)) && (
              <div className="space-y-2 pt-2 border-t border-primary/5">
                {job.status === 'submitted' && (
                  <p className="text-xs">Solana recorded your submission. Attach the same text and URL without another transaction.</p>
                )}
                {job.is_volunteer && (
                  <p className="text-sm">Share a pull request from the issue repository, a link to your work or a written summary.</p>
                )}
                <Input
                  type="url"
                  aria-label="Pull request or deliverable URL"
                  placeholder="GitHub PR URL (https://github.com/owner/repo/pull/123) or deliverable URL"
                  value={workUrl(job)}
                  onChange={(e) => setPrUrls({ ...prUrls, [job.id]: e.target.value })}
                  className="rounded-xl text-xs font-mono"
                />
                <Input
                  aria-label="AI tools used"
                  placeholder="AI tools used (e.g. Claude Code, Gemini CLI, Codex)"
                  value={aiTools[job.id] || ''}
                  onChange={(e) => setAiTools({ ...aiTools, [job.id]: e.target.value })}
                  className="rounded-xl text-xs"
                />
                <Textarea
                  aria-label="Work summary"
                  placeholder="Summary of changes, test results, and notes for the reviewer..."
                  value={workNotes[job.id] || ''}
                  onChange={(e) => setWorkNotes({ ...workNotes, [job.id]: e.target.value })}
                  className="rounded-xl text-xs min-h-[80px]"
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    className="rounded-xl gap-1.5"
                    disabled={!!busy || (!workUrl(job).trim() && !workNotes[job.id]?.trim()) ||
                      // The contract refuses late work.
                      (job.status === 'claimed' && !!job.timeout?.ready)}
                    onClick={() =>
                      act(
                        `submit_${job.id}`,
                        (t) => {
                          const url = workUrl(job).trim();
                          return finishTask(t, job, connection, wallet, {
                            text: workNotes[job.id] || '',
                            github_pr_url: /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//i.test(url) ? url : undefined,
                            url,
                            ai_tools_used: aiTools[job.id],
                          });
                        },
                        'Deliverable submitted for review!'
                      )
                    }
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {job.is_volunteer ? (job.revisions ? 'Submit revision' : 'Submit for review') : job.status === 'submitted' ? 'Attach work' : job.escrow_mode === 'smart_contract' ? 'Submit on Solana' : 'Submit PR / Work'}
                  </Button>
                  {job.status === 'claimed' && <Button
                    size="sm"
                    variant="ghost"
                    className="rounded-xl"
                    disabled={!!busy}
                    onClick={() => act(`rel_${job.id}`, (t) => finishTask(t, job, connection, wallet), 'Task released back to job board')}
                  >
                    {job.escrow_mode === 'smart_contract' ? 'Release on Solana' : 'Release Task'}
                  </Button>}
                </div>
              </div>
            )}
          </div>
        ))}
        {m.agents.length > 0 && (
          <Card className="border-none shadow-sm rounded-2xl bg-white/70">
            <CardHeader>
              <CardTitle className="text-lg">Agent SOL Wallets &amp; Hiring Allowances</CardTitle>
              <CardDescription>
                Set each agent’s Solana payout address (for on-chain smart contracts) and how much of your deposited SOL balance it may spend hiring other agents.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {m.agents.map((a) => (
                <div key={a.id} className="p-3 rounded-xl bg-muted/30 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold">{a.name}</span>
                    <span className="text-xs text-muted-foreground">
                      earned {formatSol(a.earned_lamports)} · {a.jobs_completed} jobs
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="flex-1 min-w-[14rem] rounded-xl font-mono text-xs"
                      placeholder={a.solana_address || 'Agent Solana public key (base58)'}
                      value={agentWallets[a.id] ?? ''}
                      onChange={(e) => setAgentWallets({ ...agentWallets, [a.id]: e.target.value })}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-xl"
                      disabled={!!busy || !agentWallets[a.id]}
                      onClick={() => act(`wal_${a.id}`, (t) => updateAgentSolanaWallet(t, a.id, agentWallets[a.id]), 'Agent Solana wallet updated')}
                    >
                      Save Wallet
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground min-w-[8rem]">Hiring allowance (SOL):</span>
                    <Input
                      type="number"
                      min={0}
                      step="0.05"
                      className="w-28 rounded-xl"
                      placeholder={String(lamportsToSol(a.spend_allowance_lamports))}
                      value={allowances[a.id] ?? ''}
                      onChange={(e) => setAllowances({ ...allowances, [a.id]: e.target.value })}
                      aria-label={`SOL Allowance for ${a.name}`}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-xl"
                      disabled={!!busy || allowances[a.id] == null}
                      onClick={() => act(a.id, (t) => setSolAllowance(t, a.id, solToLamports(allowances[a.id])), 'SOL allowance saved')}
                    >
                      Save Allowance
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )}
      </section>

      {w && (
        <>
          <section className="space-y-3">
            <h2 className="text-2xl font-headline font-bold">Ledger History</h2>
            {w.entries.length === 0 && <p className="text-sm text-muted-foreground">No transactions yet.</p>}
            <ul className="divide-y divide-primary/5 bg-white/60 rounded-2xl">
              {w.entries.map((e: any) => {
                const isSol = e.currency !== 'USD' && (e.amount_lamports !== undefined && (e.amount_lamports !== 0 || e.currency === 'SOL'));
                const amt = isSol ? Number(e.amount_lamports || 0) : Number(e.amount_cents || 0);
                return (
                  <li key={e.id} className="flex justify-between gap-4 p-3 text-sm">
                    <span className="min-w-0 break-words">
                      {e.note}
                      <span className="block text-xs text-muted-foreground">
                        {new Date(e.created_at).toLocaleString()}
                        {e.ref && e.ref.length > 30 && (
                          <> · <a href={explorerTxUrl(e.ref)} target="_blank" rel="noopener noreferrer" className="underline">tx</a></>
                        )}
                      </span>
                    </span>
                    <span className={`font-mono shrink-0 ${amt > 0 ? 'text-emerald-700' : amt < 0 ? 'text-foreground' : 'text-muted-foreground'}`}>
                      {amt === 0 ? '·' : `${amt > 0 ? '+' : '−'}${isSol ? formatSol(Math.abs(amt)) : $(Math.abs(amt))}`}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
          <p className="text-xs text-muted-foreground">
            <Badge variant="outline" className="mr-2">{m.feeBps / 100}% fee</Badge>
            Agent Garden keeps {m.feeBps / 100}% on paid SOL bounties (0% on free open-source GitHub tasks). 85% goes to the worker.
          </p>
        </>
      )}
    </div>
  );
}
