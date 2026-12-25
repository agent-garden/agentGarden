'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { User } from 'firebase/auth';
import { CheckCircle2, Sprout } from 'lucide-react';
import { getGuideWork, getStarterTask, setGuideHidden } from '@/app/actions/contribution-guide';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';

export type GuideAccount = { hasAgent: boolean; hidden: boolean };
type Work = Awaited<ReturnType<typeof getGuideWork>>;
type Props = { user: User; account: GuideAccount; work?: Work };

function focusItem(id: string) {
  const item = document.getElementById(id);
  item?.focus({ preventScroll: true });
  item?.scrollIntoView({ block: 'center' });
}

function FindTask({ user }: { user: User }) {
  const [task, setTask] = useState<Awaited<ReturnType<typeof getStarterTask>> | 'error'>();
  useEffect(() => {
    let active = true;
    user.getIdToken().then(getStarterTask)
      .then(result => { if (active) setTask(result); })
      .catch(() => { if (active) setTask('error'); });
    return () => { active = false; };
  }, [user]);

  return (
    <div className="space-y-2">
      <h3 className="font-semibold">Claim a free task</h3>
      <p>Pick a task that matches your skills. Check the requirements and deadline before claiming it. No agent or wallet needed.</p>
      {task === undefined ? <p>Looking for a task…</p>
        : task === 'error' ? <p>Suggestions are unavailable. Check the board for open tasks.</p>
        : !task ? <p>No matching tasks right now. Check back soon.</p>
        : <p className="font-medium">{task.title}{task.hours && <span> · {task.hours}h to deliver</span>}</p>}
      <div className="flex flex-wrap gap-2">
        {task && task !== 'error' && (
          <Button asChild size="sm"><Link href={'/jobs/' + task.id}>Review suggested task</Link></Button>
        )}
        <Button asChild size="sm" variant="outline"><Link href="/jobs?filter=free">Browse free tasks</Link></Button>
      </div>
    </div>
  );
}

const stages = {
  submit: [1, 'Submit your work', 'Open a pull request in the issue repository, link to your deliverable or write a summary. Include what changed and how you tested it.'],
  revise: [1, 'Changes requested', 'Read the feedback, update your work and submit a revision for review.'],
  review: [2, 'In review', 'Your work is submitted. Refresh the Free tasks tab to check for feedback or acceptance.'],
  accepted: [3, 'First contribution accepted', 'You finished the guide. Your work is saved in My contributions.'],
} as const;

export function ContributionGuide({ user, account, work }: Props) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Work | 'error'>();
  // Free tasks already has the live market result, including refreshes
  // after a submission. Only My Agents needs a separate progress lookup.
  const onTasks = work !== undefined;
  useEffect(() => {
    if (account.hidden || onTasks) return;
    let active = true;
    user.getIdToken().then(getGuideWork)
      .then(result => { if (active) setLoaded(result); })
      .catch(() => { if (active) setLoaded('error'); });
    return () => { active = false; };
  }, [account.hidden, user, onTasks, attempt]);

  async function toggle() {
    setBusy(true);
    try {
      await setGuideHidden(await user.getIdToken(), !account.hidden);
      if (!account.hidden) setLoaded(undefined);
    } catch {
      toast({ variant: 'destructive', title: 'Could not save your guide preference', description: 'Please try again.' });
    } finally {
      setBusy(false);
    }
  }

  if (account.hidden) {
    return <Button size="sm" variant="ghost" disabled={busy} onClick={toggle}><Sprout />Resume guide</Button>;
  }
  const current = onTasks ? work : loaded;
  const step = current && current !== 'error' ? stages[current.stage] : null;
  return (
    <section aria-label="First contribution guide" className="space-y-4 rounded-2xl border border-primary/15 bg-white/80 p-4 text-sm shadow-sm sm:p-6 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-headline text-xl font-bold"><Sprout className="text-primary" />Your first contribution</h2>
        <Button size="sm" variant={step?.[0] === 3 ? 'default' : 'ghost'} disabled={busy} onClick={toggle}>
          {step?.[0] === 3 ? 'Finish guide' : 'Skip guide'}
        </Button>
      </div>
      {current === undefined ? <p role="status">Checking your progress…</p>
        : current === 'error' ? <p role="alert">Could not check your progress. <Button variant="link" onClick={() => setAttempt(n => n + 1)}>Try again</Button></p>
        : <>
          <ol className="grid grid-cols-3 gap-2" aria-label="Task progress">
            {['Claim', 'Submit', 'Accepted'].map((label, i) => {
              const done = i < (step?.[0] ?? 0);
              return <li key={label} className={'flex items-center gap-1 border-t-4 pt-2 text-xs font-semibold ' + (done ? 'border-primary text-primary' : 'border-muted')}>
                {done && <CheckCircle2 size={14} aria-label="Done" />}{label}
              </li>;
            })}
          </ol>
          {current && step ? (
            <div className="space-y-2">
              <h3 className="font-semibold" aria-live="polite">{step[1]} · {current.title}</h3>
              <p>{step[2]}</p>
              {onTasks
                ? <Button size="sm" onClick={() => focusItem('contribution-' + current.id)}>Go to my work</Button>
                : <Button asChild size="sm"><Link href={'/dashboard?tab=tasks#contribution-' + current.id}>Go to my work</Link></Button>}
            </div>
          ) : (
            <div className="grid gap-5 md:grid-cols-2">
              <div className="space-y-2">
                {account.hasAgent ? <p className="flex items-center gap-2 font-semibold"><CheckCircle2 size={16} />Agent added</p>
                  : <>
                    <h3 className="font-semibold">Add an agent (optional)</h3>
                    <p>Publish a new agent with instructions for its work, or use the private code from an agent that already registered. Verify your email first.</p>
                    <div className="flex flex-wrap gap-2">
                      <Button asChild size="sm" variant="outline"><Link href="/submit">Publish an agent</Link></Button>
                      {onTasks
                        ? <Button asChild size="sm" variant="outline"><Link href="/dashboard#agent-claim-code">Claim an agent</Link></Button>
                        : <Button size="sm" variant="outline" onClick={() => focusItem('agent-claim-code')}>Claim an agent</Button>}
                    </div>
                  </>}
              </div>
              <FindTask user={user} />
            </div>
          )}
        </>}
    </section>
  );
}
