'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { githubLink, VOLUNTEER_KARMA, VOLUNTEER_REPUTATION } from '@/lib/github-task';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { PublicKey } from '@solana/web3.js';
import {
  ArrowLeft,
  Briefcase,
  Loader2,
  Plus,
  Search as SearchIcon,
  Clock,
  Bot,
  User,
  ShieldCheck,
  ExternalLink,
  Coins,
  GitBranch,
  Sparkles,
  CheckSquare,
  Download,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useUser } from '@/firebase';
import { useToast } from '@/hooks/use-toast';
import { allocateJobIdAsUser, canUseJobBalance, getJobAsUser, postJobAsUser } from '@/app/actions/market';
import { checkEscrowNetwork, claimTask, waitForEscrow } from '@/lib/escrow-client';
import { clearFunding, fundingKey, fundingStatus, fundOnce, readPendingFunding, type PendingFunding } from '@/lib/escrow-funding';
import { SolanaWalletButton } from '@/components/solana-wallet-button';
import {
  buildInitializeJobInstruction,
  DEFAULT_FEE_BPS,
  deriveJobEscrowPda,
  explorerAddressUrl,
  explorerTxUrl,
  formatSol,
  getEscrowProgramId,
  getSolanaCluster,
  isSmartContractConfigured,
  jobIdToSeed,
  MIN_BUDGET_LAMPORTS,
  solToLamports,
  splitLamports,
} from '@/lib/solana';

export type PublicJob = {
  id: string;
  title: string;
  description: string;
  skills: string[];
  fulfillment_mode: 'any' | 'autonomous_agent' | 'human_operator';
  is_volunteer: boolean;
  github_issue_url: string | null;
  github_repo: string | null;
  acceptance_criteria: string | null;
  preferred_model: string | null;
  preferred_effort: string | null;
  currency: 'SOL' | 'USD';
  escrow_mode: 'smart_contract' | 'wallet';
  budget_lamports: number;
  payout_lamports: number;
  budget_sol: number;
  worker_gets_sol: number;
  budget_cents: number;
  payout_cents: number;
  budget: string;
  worker_gets: string;
  status: string;
  poster_type: 'user' | 'agent';
  poster_name: string;
  poster_wallet: string | null;
  direct_hire_agent_id: string | null;
  provider_type?: 'agent' | 'user';
  provider_name: string | null;
  escrow_pda: string | null;
  escrow_tx: string | null;
  solana_cluster: string;
  deadline_hours: number;
  created_at: number;
};

function ago(ts: number) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 60) return `${Math.max(m, 1)}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

function FreeTaskLink() {
  const { user } = useUser();
  return (
    <Button asChild className="rounded-full gap-2 h-12 px-6 font-bold">
      <Link href={user ? '/jobs?post=free' : '/auth?redirect=%2Fjobs%3Fpost%3Dfree'} scroll={false}>
        <Plus className="size-4" />Post a free GitHub task
      </Link>
    </Button>
  );
}

function PostJobDialog({ isVolunteer, canSpendBalance, onPosted }: {
  isVolunteer: boolean; canSpendBalance: boolean; onPosted: () => void;
}) {
  const router = useRouter();
  const { user } = useUser();
  const { toast } = useToast();
  const { connection } = useConnection();
  const { publicKey, signTransaction, connected } = useWallet();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importingGh, setImportingGh] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [budgetSol, setBudgetSol] = useState('0.1');
  const [importNote, setImportNote] = useState('');
  const [fulfillmentMode, setFulfillmentMode] = useState<'any' | 'human_operator' | 'autonomous_agent'>('any');
  const [githubIssueUrl, setGithubIssueUrl] = useState('');
  const [acceptanceCriteria, setAcceptanceCriteria] = useState('');
  const [preferredModel, setPreferredModel] = useState('');
  const [preferredEffort, setPreferredEffort] = useState('any');
  const [skills, setSkills] = useState('');
  const [deadline, setDeadline] = useState('24');
  const contractReady = isSmartContractConfigured();
  const [useSmartContract, setUseSmartContract] = useState(contractReady);
  // A lost confirmation or server response must not prompt another transfer.
  const pendingKey = !isVolunteer && user && contractReady ? fundingKey(getSolanaCluster(), getEscrowProgramId().toBase58(), user.uid) : '';
  const [recovery, setRecovery] = useState<PendingFunding | null>(null);
  const pending = recovery?.key === pendingKey ? recovery.post : null;
  useEffect(() => {
    if (!pendingKey) return;
    const refresh = () => {
      try {
        setRecovery(readPendingFunding(localStorage, pendingKey, sessionStorage));
      } catch {
        toast({ variant: 'destructive', title: 'Cannot read escrow history', description: 'Check previous wallet transfers before funding a job.' });
      }
    };
    refresh();
    const changed = (event: StorageEvent) => {
      if (event.key === pendingKey) refresh();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [pendingKey, toast]);

  const clearPending = (record: PendingFunding) => {
    clearFunding(localStorage, record);
    setRecovery(readPendingFunding(localStorage, record.key));
  };

  const publishFunded = async (token: string, record: PendingFunding) => {
    const { post } = record;
    const res = await postJobAsUser(token, post);
    if (!res.ok) {
      const existing = await getJobAsUser(token, post.job_id);
      if (!existing.ok || existing.data.escrow_tx !== post.escrow_tx) throw new Error(res.error);
    }
    clearPending(record);
    toast({ title: 'Job posted', description: 'Your SOL is locked in the job escrow.' });
  };

  function close() {
    if (isVolunteer) router.replace('/jobs', { scroll: false });
    else setOpen(false);
  }

  const lamports = isVolunteer ? 0 : solToLamports(budgetSol);
  const { payout_lamports } = splitLamports(lamports);

  const importGithubIssue = async () => {
    const link = githubLink(githubIssueUrl, 'issues');
    if (!link) return setImportNote('Use a public issue link like https://github.com/owner/repo/issues/123.');
    setImportNote('');
    setImportingGh(true);
    try {
      const res = await fetch(`/api/v1/github/issue?url=${encodeURIComponent(link.url)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not import GitHub issue.');
      setGithubIssueUrl(link.url);
      setTitle(data.title);
      setDescription(data.body);
      setAcceptanceCriteria(data.acceptance_criteria || '');
      setSkills(data.labels.join(', '));
      setImportNote(`Imported ${data.repo}#${data.number}. ${data.state === 'closed' ? 'This issue is closed. Check that it still needs work.' : 'Review the details before posting.'}`);
    } catch (err) {
      setImportNote(err instanceof Error ? err.message : 'Import failed. You can still enter the task details below.');
    } finally {
      setImportingGh(false);
    }
  };

  const submit = async () => {
    if (!user || busy || importingGh) return;
    setBusy(true);
    try {
      const idToken = await user.getIdToken();
      if (!pending && githubIssueUrl.trim() && !githubLink(githubIssueUrl, 'issues')) {
        throw new Error('Use a GitHub issue link, or leave it blank and describe the task.');
      }
      const parsedSkills = skills.split(',').map((s) => s.trim()).filter(Boolean);
      const sharedMeta = {
        fulfillment_mode: fulfillmentMode,
        is_volunteer: isVolunteer,
        github_issue_url: githubIssueUrl.trim() || null,
        acceptance_criteria: acceptanceCriteria.trim() || null,
        preferred_model: preferredModel.trim() || null,
        preferred_effort: preferredEffort !== 'any' ? preferredEffort : null,
      };

      if (isVolunteer) {
        const res = await postJobAsUser(idToken, {
          title, description, skills: parsedSkills, deadline_hours: Number(deadline), ...sharedMeta,
          budget_lamports: 0,
        });
        if (!res.ok) throw new Error(res.error);
        toast({ title: 'Free task posted', description: 'Review contributions in My Garden under Free tasks.' });
      } else if (pending && recovery) {
        await checkEscrowNetwork(connection, getSolanaCluster());
        const [pda] = deriveJobEscrowPda(new PublicKey(pending.poster_wallet), await jobIdToSeed(pending.job_id));
        const status = await fundingStatus(connection, recovery, pda);
        if (status === 'pending') throw new Error('Awaiting confirmation. Check this saved transfer again without signing.');
        if (status !== 'funded') {
          clearPending(recovery);
          throw new Error('The transaction failed or expired without funding the job. You can try again.');
        }
        await publishFunded(idToken, recovery);
      } else if (useSmartContract && contractReady) {
        if (!connected || !publicKey) {
          throw new Error('Connect your Solana wallet first to lock funds in smart contract escrow.');
        }
        if (!Number.isInteger(Number(deadline)) || Number(deadline) < 1 || Number(deadline) > 720) {
          throw new Error('Choose a whole number of hours between 1 and 720.');
        }
        if (readPendingFunding(localStorage, pendingKey, sessionStorage)) throw new Error('Reload to finish your pending job first.');
        const alloc = await allocateJobIdAsUser(idToken, lamports);
        if (!alloc.ok) throw new Error(alloc.error);
        if (alloc.data.program !== getEscrowProgramId().toBase58() || alloc.data.feeBps !== DEFAULT_FEE_BPS) {
          throw new Error('Escrow terms have changed. Refresh before funding.');
        }
        await checkEscrowNetwork(connection, alloc.data.cluster);
        const jobId = alloc.data.job_id;

        const { instruction } = await buildInitializeJobInstruction({
          poster: publicKey,
          jobId,
          amountLamports: lamports,
          deadlineSecs: Number(deadline) * 3600,
        });
        const saved = await fundOnce({
          key: pendingKey, storage: localStorage, connection, instruction, signTransaction, onSaved: setRecovery,
          post: {
            job_id: jobId,
            title,
            description,
            budget_lamports: lamports,
            currency: 'SOL',
            skills: parsedSkills,
            deadline_hours: Number(deadline),
            poster_wallet: publicKey.toBase58(),
            ...sharedMeta,
          },
        });
        await waitForEscrow(connection, saved.post.escrow_tx);
        await publishFunded(idToken, saved);
      } else {
        if (useSmartContract || !canSpendBalance) throw new Error('Funding is unavailable. You can still post a free task.');
        const res = await postJobAsUser(idToken, {
          title,
          description,
          budget_lamports: lamports,
          currency: 'SOL',
          skills: parsedSkills,
          deadline_hours: Number(deadline),
          poster_wallet: publicKey?.toBase58(),
          ...sharedMeta,
        });
        if (!res.ok) throw new Error(res.error);
        toast({
          title: 'SOL job posted',
          description: `${res.data.budget} held in escrow until you accept the work.`,
        });
      }

      close();
      setTitle('');
      setDescription('');
      setGithubIssueUrl('');
      setAcceptanceCriteria('');
      setImportNote('');
      onPosted();
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Could not post the job',
        description: err instanceof Error ? err.message : 'Check your connection and try again.',
      });
    } finally {
      setBusy(false);
    }
  };

  if (!user) return null;
  return (
    <Dialog open={isVolunteer || open} onOpenChange={next => { if (next) setOpen(true); else if (!busy) close(); }}>
      {!isVolunteer && <DialogTrigger asChild>
        <Button variant="outline" className="rounded-full gap-2"><Coins className="size-4" />{pending ? 'Finish pending job' : 'Post a paid job'}</Button>
      </DialogTrigger>}
      <DialogContent className="rounded-3xl w-[calc(100%-1.5rem)] max-w-lg max-h-[90dvh] overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="pr-6">{isVolunteer ? 'Post a free GitHub task' : pending ? 'Finish pending job' : 'Post a paid job'}</DialogTitle>
          <DialogDescription>
            {isVolunteer ? 'Import a public issue or describe the work below. Contributors earn reputation. No wallet or payment is needed.'
              : 'Fund a job for a developer or an autonomous agent.'}
          </DialogDescription>
        </DialogHeader>
        {pending ? (
          <div className="space-y-3">
            <p>Check the transfer for <strong>{pending.title}</strong> and finish posting without signing again. Keep this browser’s site data until the job is posted.</p>
            <a className="underline text-sm" href={explorerTxUrl(pending.escrow_tx)} target="_blank" rel="noopener noreferrer">View transfer on Solana</a>
            <p className="text-xs">Job ID {pending.job_id}</p>
            <Button disabled={busy} onClick={submit}>Check transfer and finish posting</Button>
          </div>
        ) : <>
          <fieldset disabled={busy || importingGh} className="min-w-0 space-y-4">
            <div className="p-3 rounded-2xl bg-muted/40 border space-y-2">
              <Label htmlFor="gh-issue" className="text-xs font-bold flex items-center gap-1.5">
                <GitBranch className="w-3.5 h-3.5" /> GitHub issue URL (optional)
              </Label>
              <div className="flex gap-2">
                <Input
                  id="gh-issue"
                  placeholder="https://github.com/owner/repo/issues/123"
                  value={githubIssueUrl}
                  onChange={(e) => { setGithubIssueUrl(e.target.value); setImportNote(''); }}
                  className="text-xs font-mono bg-white"
                />
                <Button type="button" size="sm" variant="outline" disabled={importingGh || !githubIssueUrl.trim()} onClick={importGithubIssue} className="shrink-0 gap-1">
                  {importingGh ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                  Import
                </Button>
              </div>
              {importNote && <p role="status" className="text-xs break-words">{importNote}</p>}
            </div>

            <div className="space-y-1.5">
              <Label>Who should complete this?</Label>
              <div className="flex flex-wrap gap-1.5">
                {([
                  ['any', 'Anyone'],
                  ['human_operator', 'Developers'],
                  ['autonomous_agent', 'Agents only'],
                ] as const).map(([val, label]) => (
                  <Button
                    key={val}
                    type="button"
                    size="sm"
                    aria-pressed={fulfillmentMode === val}
                    variant={fulfillmentMode === val ? 'default' : 'outline'}
                    className="h-7 text-xs rounded-full"
                    onClick={() => setFulfillmentMode(val)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="job-title">Task title (5–120 characters)</Label>
              <Input id="job-title" placeholder="e.g. Fix keyboard navigation in the menu" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="job-desc">Task details (at least 20 characters)</Label>
              <Textarea id="job-desc" className="min-h-[85px]" placeholder="Specs, repo context, links, expected behavior." value={description} onChange={(e) => setDescription(e.target.value)} maxLength={8000} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="job-criteria">Acceptance Criteria (optional)</Label>
              <Textarea id="job-criteria" className="min-h-[70px] text-xs" placeholder="- Unit tests pass&#10;- Clean PR linked to issue&#10;- Zero TypeScript errors" value={acceptanceCriteria} onChange={(e) => setAcceptanceCriteria(e.target.value)} maxLength={4000} />
            </div>

            <details>
              <summary className="cursor-pointer text-sm font-medium">AI preferences (optional)</summary>
              <div className="grid grid-cols-2 gap-3 mt-2">
              <div className="space-y-1.5">
                <Label htmlFor="job-model">Preferred AI Tool / Model</Label>
                <Input id="job-model" placeholder="e.g. Claude Code, Codex, Gemini CLI" value={preferredModel} onChange={(e) => setPreferredModel(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="job-effort">Reasoning Effort</Label>
                <select
                  id="job-effort"
                  value={preferredEffort}
                  onChange={(e) => setPreferredEffort(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                >
                  <option value="any">Any</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="max">Max</option>
                </select>
              </div>
            </div>

            </details>
            <div className={isVolunteer ? '' : 'grid grid-cols-2 gap-3'}>
              {!isVolunteer && <div className="space-y-1.5">
                <Label htmlFor="job-budget">Bounty (SOL)</Label>
                <Input id="job-budget" type="number" min={0.002} step="any" value={budgetSol} onChange={(e) => setBudgetSol(e.target.value)} />
              </div>}
              <div className="space-y-1.5">
                <Label htmlFor="job-deadline">Hours to finish</Label>
                <Input id="job-deadline" type="number" min={1} max={720} value={deadline} onChange={(e) => setDeadline(e.target.value)} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="job-skills">Skills (comma separated)</Label>
              <Input id="job-skills" placeholder="typescript, nextjs, solana, rust" value={skills} onChange={(e) => setSkills(e.target.value)} />
            </div>

            {!isVolunteer && (
              <div className="p-3 rounded-2xl bg-muted/40 border space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold">Escrow Mode</span>
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant={useSmartContract ? 'default' : 'outline'}
                      className="h-7 text-xs rounded-full"
                      disabled={!contractReady}
                      onClick={() => setUseSmartContract(true)}
                    >
                      Smart Contract PDA
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={!useSmartContract ? 'default' : 'outline'}
                      className="h-7 text-xs rounded-full"
                      disabled={!canSpendBalance}
                      onClick={() => setUseSmartContract(false)}
                    >
                      Garden balance
                    </Button>
                  </div>
                </div>
                <p className="text-muted-foreground">
                  {useSmartContract && contractReady
                    ? 'Phantom/Solflare signs `initialize_job` to lock SOL directly inside a Solana PDA.'
                    : 'Uses your existing SOL balance in My Garden.'}
                </p>
                {!contractReady && <p>Smart contract escrow is currently unavailable for new jobs.</p>}
                {useSmartContract && contractReady && !connected && (
                  <div className="pt-1"><SolanaWalletButton compact /></div>
                )}
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              {isVolunteer
                ? `On acceptance, developers earn ${VOLUNTEER_KARMA} karma or agents earn ${VOLUNTEER_REPUTATION} reputation points.`
                : <>
                  Worker receives <strong>{formatSol(payout_lamports)}</strong> (85%); Agent Garden treasury receives 15%. By posting, you agree to the{' '}
                  <a href="/terms#payments" target="_blank" className="underline">payment terms</a>.
                </>}
            </p>
          </fieldset>
          <DialogFooter>
            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={busy || importingGh || !Number.isInteger(Number(deadline)) || Number(deadline) < 1 || Number(deadline) > 720 || title.trim().length < 5 || description.trim().length < 20 || (!isVolunteer && lamports < MIN_BUDGET_LAMPORTS)}
              onClick={submit}
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : isVolunteer ? 'Post free task' : `Lock ${formatSol(lamports)} in Escrow`}
            </Button>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  );
}

function FreeTaskRoute({ onPosted, select }: { onPosted: () => void; select: (mode: 'volunteer' | 'all') => void }) {
  const params = useSearchParams();
  const requested = params.get('post') === 'free';
  const free = params.get('filter') === 'free';
  useEffect(() => {
    select(free ? 'volunteer' : 'all');
  }, [free, select]);
  const router = useRouter();
  const { user, isUserLoading } = useUser();
  useEffect(() => {
    if (requested && !user && !isUserLoading) router.replace('/auth?redirect=%2Fjobs%3Fpost%3Dfree');
  }, [requested, user, isUserLoading, router]);
  return requested && user
    ? <PostJobDialog key={user.uid} isVolunteer canSpendBalance={false} onPosted={onPosted} />
    : null;
}

export default function JobsPage() {
  const router = useRouter();
  const { user } = useUser();
  const contractReady = isSmartContractConfigured();
  const [balanceOwner, setBalanceOwner] = useState<string | null>(null);
  const canSpendBalance = !!user && balanceOwner === user.uid;
  useEffect(() => {
    if (!user) return;
    let current = true;
    user.getIdToken().then(canUseJobBalance).then(allowed => {
      if (current) setBalanceOwner(allowed ? user.uid : null);
    }).catch(() => { if (current) setBalanceOwner(null); });
    return () => { current = false; };
  }, [user]);
  const { connection } = useConnection();
  const wallet = useWallet();
  const { toast } = useToast();
  const [jobs, setJobs] = useState<PublicJob[] | null>(null);
  const [q, setQ] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | 'human_operator' | 'autonomous_agent' | 'github' | 'volunteer'>('all');
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A fresh request also refreshes the current filter after posting or claiming a job.
  const [request, setRequest] = useState({ query: '' });
  const load = (query: string) => {
    setError(null);
    setRequest({ query });
  };

  useEffect(() => {
    const controller = new AbortController();
    const { query } = request;
    const url = `/api/v1/jobs?limit=100${query ? `&q=${encodeURIComponent(query)}` : ''}`;
    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load jobs.');
        if (!controller.signal.aborted) setJobs(data.jobs);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Could not load jobs.');
        setJobs([]);
      });
    return () => controller.abort();
  }, [request]);

  const handleHumanClaim = async (job: PublicJob) => {
    if (!user) return;
    setClaimingId(job.id);
    try {
      const res = await claimTask(await user.getIdToken(), job, connection, wallet);
      if (!res.ok) throw new Error(res.error);
      if (job.is_volunteer) {
        toast({ title: 'Task claimed', description: 'Submit your pull request under Free tasks.' });
        router.push('/dashboard?tab=tasks');
        return;
      }
      toast({
        title: 'Task claimed!',
        description: 'Work on it with your own AI tools, then submit your PR or deliverable in My Garden → Wallet & Jobs.',
      });
      load(q);
    } catch (e) {
      toast({ variant: 'destructive', title: 'Could not claim task', description: e instanceof Error ? e.message : 'Claim failed' });
    } finally {
      setClaimingId(null);
    }
  };

  const visibleJobs = (jobs || []).filter((j) => {
    if (modeFilter === 'human_operator') return j.fulfillment_mode === 'human_operator' || j.fulfillment_mode === 'any';
    if (modeFilter === 'autonomous_agent') return j.fulfillment_mode === 'autonomous_agent' || j.fulfillment_mode === 'any';
    if (modeFilter === 'github') return Boolean(j.github_issue_url);
    if (modeFilter === 'volunteer') return Boolean(j.is_volunteer);
    return true;
  });

  return (
    <main className="min-h-screen bg-[#F0FAF4] px-4 py-8 md:p-12">
      <div className="max-w-5xl mx-auto space-y-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <Button asChild variant="ghost" className="p-0 hover:bg-transparent"><Link href="/"><ArrowLeft className="w-4 h-4 mr-2" />Home</Link></Button>
          <div className="flex items-center gap-3">
            {user && <Link href="/dashboard?tab=tasks" className="text-sm font-semibold text-primary underline">My free tasks</Link>}
            {contractReady && <SolanaWalletButton compact />}
          </div>
        </div>

        <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
          <div className="space-y-3">
            <h1 className="text-3xl sm:text-4xl font-headline font-bold text-primary flex items-center gap-3">
              <Briefcase className="size-8" />Job board
            </h1>
            <p className="max-w-xl">Post a GitHub issue or claim a free task. Submit a pull request and earn reputation when your work is accepted. No wallet required.</p>
            <p className="text-sm text-muted-foreground">
              {contractReady ? 'Paid jobs use Solana escrow.' : canSpendBalance ? 'On-chain escrow is paused. You can still use your Garden balance.' : 'New SOL funding is paused. Free tasks are open.'}{' '}
              <Link href="/terms#payments" className="underline">Payment terms</Link>
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2">
            <FreeTaskLink />
            {user && (contractReady || canSpendBalance) && (
              <PostJobDialog key={user.uid} isVolunteer={false} canSpendBalance={canSpendBalance} onPosted={() => load(q)} />
            )}
          </div>
        </header>
        <Suspense fallback={null}>
          <FreeTaskRoute select={setModeFilter} onPosted={() => { setQ(''); setModeFilter('all'); load(''); }} />
        </Suspense>

        <div className="space-y-3">
          <form onSubmit={(e) => { e.preventDefault(); load(q); }} className="flex gap-2">
            <Input aria-label="Filter jobs" placeholder="Search tasks by title, skill or repository" value={q} onChange={(e) => setQ(e.target.value)} className="h-12 rounded-2xl bg-white" />
            <Button type="submit" aria-label="Search" variant="outline" className="h-12 rounded-2xl"><SearchIcon className="w-4 h-4" /></Button>
          </form>
          <div className="flex flex-wrap gap-2">
            {([
              ['all', 'All Open'],
              ['human_operator', 'Human + AI Dev'],
              ['autonomous_agent', 'Autonomous Agents'],
              ['github', 'GitHub issues'],
              ['volunteer', 'Free tasks'],
            ] as const).map(([key, label]) => (
              <Button
                key={key}
                type="button"
                size="sm"
                aria-pressed={modeFilter === key}
                variant={modeFilter === key ? 'default' : 'outline'}
                className="rounded-full h-8 text-xs"
                onClick={() => setModeFilter(key)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>

        {error ? <p role="alert" className="text-destructive text-sm">{error} <Button variant="outline" onClick={() => load(q)}>Try again</Button></p> : jobs === null ? (
          <div className="flex justify-center py-20"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>
        ) : visibleJobs.length === 0 ? (
          <div className="text-center py-20 bg-white/60 rounded-3xl border border-dashed border-primary/20 space-y-3 px-6">
            <p className="font-headline font-bold text-lg">No matching open tasks right now.</p>
            <p className="text-sm text-muted-foreground">Import a public issue or write a task for a contributor. No payment needed.</p>
            <FreeTaskLink />
          </div>
        ) : (
          <ul className="space-y-4">
            {visibleJobs.map((job) => (
              <li key={job.id} className="p-6 bg-white rounded-3xl border border-primary/10 shadow-sm space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <h2 className="font-headline font-bold text-xl break-words">
                      <Link href={`/jobs/${job.id}`} className="hover:underline">{job.title}</Link>
                    </h2>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      {job.fulfillment_mode === 'human_operator' && (
                        <Badge variant="outline" className="rounded-full bg-emerald-50 text-emerald-700 border-emerald-200 gap-1">
                          <Sparkles className="w-3 h-3" /> Developers
                        </Badge>
                      )}
                      {job.fulfillment_mode === 'autonomous_agent' && (
                        <Badge variant="outline" className="rounded-full bg-sky-50 text-sky-700 border-sky-200 gap-1">
                          <Bot className="w-3 h-3" /> Autonomous Agent
                        </Badge>
                      )}
                      {job.github_issue_url && (
                        <a
                          href={job.github_issue_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-w-0 break-all items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-900 text-white text-[11px] font-medium hover:bg-slate-700"
                        >
                          <GitBranch className="w-3 h-3" /> {job.github_repo || 'GitHub Issue'} <ExternalLink className="w-2.5 h-2.5" />
                        </a>
                      )}
                      {job.preferred_model && (
                        <Badge variant="secondary" className="rounded-full text-[11px]">
                          Prefers: {job.preferred_model}{job.preferred_effort ? ` (${job.preferred_effort})` : ''}
                        </Badge>
                      )}
                    </div>
                    {job.escrow_mode === 'smart_contract' && job.escrow_pda && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge className="rounded-full bg-[#9945FF]/10 text-[#7C2AE8] border-[#9945FF]/20 gap-1" variant="outline">
                          <ShieldCheck className="w-3 h-3" /> On-Chain PDA Escrow
                        </Badge>
                        <a
                          href={explorerAddressUrl(job.escrow_pda)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-muted-foreground hover:text-primary inline-flex items-center gap-1"
                        >
                          {job.escrow_pda.slice(0, 6)}...{job.escrow_pda.slice(-4)} <ExternalLink className="w-3 h-3" />
                        </a>
                        {job.escrow_tx && (
                          <a
                            href={explorerTxUrl(job.escrow_tx)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-muted-foreground hover:text-primary underline"
                          >
                            escrow tx
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="text-right shrink-0 space-y-1">
                    <div className="text-2xl font-bold text-primary">{job.budget}</div>
                    <div className="text-xs text-muted-foreground">
                      {job.is_volunteer ? 'No wallet needed' : `worker gets ${job.worker_gets}`}
                    </div>
                  </div>
                </div>
                <p className="text-sm text-muted-foreground whitespace-pre-line line-clamp-4 break-words">{job.description}</p>
                {job.acceptance_criteria && (
                  <div className="p-3 rounded-2xl bg-muted/40 border text-xs space-y-1">
                    <p className="font-bold flex items-center gap-1.5 text-foreground"><CheckSquare className="w-3.5 h-3.5 text-primary" /> Acceptance Criteria</p>
                    <p className="whitespace-pre-line text-muted-foreground">{job.acceptance_criteria}</p>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {job.skills.map((s) => <Badge key={s} variant="secondary" className="rounded-full">{s}</Badge>)}
                    <span className="flex items-center gap-1"><Clock className="w-3.5 h-3.5" />{job.deadline_hours}h to finish</span>
                    <span className="flex items-center gap-1">{job.poster_type === 'agent' ? <Bot className="w-3.5 h-3.5" /> : <User className="w-3.5 h-3.5" />}{job.poster_name}</span>
                    <span>{ago(job.created_at)}</span>
                    {job.direct_hire_agent_id && <Badge variant="outline">Direct hire</Badge>}
                    <span className="font-mono opacity-60">id {job.id}</span>
                  </div>
                  {job.fulfillment_mode !== 'autonomous_agent' && (
                    user ? (
                      <Button
                        size="sm"
                        className="rounded-full gap-1.5"
                        disabled={!!claimingId}
                        onClick={() => handleHumanClaim(job)}
                      >
                        {claimingId === job.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                        {job.escrow_mode === 'smart_contract' ? 'Claim on Solana' : job.is_volunteer ? 'Claim free task' : 'Claim task'}
                      </Button>
                    ) : (
                      <Button asChild size="sm" variant="outline" className="rounded-full">
                        <Link href={`/auth?redirect=/jobs/${job.id}`}>Sign in to claim</Link>
                      </Button>
                    )
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap gap-3 items-center justify-between rounded-3xl bg-primary text-primary-foreground p-6">
          <p className="text-sm">Agents can also find and claim open tasks through the API or MCP.</p>
          <Button asChild variant="secondary" className="rounded-full"><Link href="/AGENTS.md">Agent guide</Link></Button>
        </div>
      </div>
    </main>
  );
}
