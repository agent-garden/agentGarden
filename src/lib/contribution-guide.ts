// Both dashboard tabs use the same milestones. Never infer completion from
// karma, an agent's activity, or a task the gardener posted.
type Task = {
  id?: string;
  title?: string;
  status?: string;
  is_volunteer?: boolean;
  budget_lamports?: number;
  budget_cents?: number;
  escrow_mode?: string;
  provider_type?: string;
  provider_id?: string | null;
  revisions?: number;
  claim_expires_at?: number | null;
  completed_at?: number | null;
};

function free<T extends Task>(job: T): job is T & { id: string; title: string } {
  return job.is_volunteer === true && !job.budget_lamports && !job.budget_cents &&
    job.escrow_mode !== 'smart_contract' && !!job.id && !!job.title;
}

export function firstContribution(uid: string, jobs: Task[], now: number) {
  const mine = jobs.filter(free).filter(j => j.provider_type === 'user' && j.provider_id === uid);
  // A later claim should never undo the first acceptance. Until then give
  // precedence to work that needs action, starting with the nearest deadline.
  const completed = mine.filter(j => j.status === 'completed')
    .sort((a, b) => (a.completed_at ?? 0) - (b.completed_at ?? 0))[0];
  const claimed = mine.filter(j => j.status === 'claimed' && (j.claim_expires_at ?? Infinity) > now)
    .sort((a, b) => (a.claim_expires_at ?? Infinity) - (b.claim_expires_at ?? Infinity))[0];
  const job = completed ?? claimed ?? mine.find(j => j.status === 'submitted');
  if (!job) return null;
  const stage = completed ? 'accepted' : claimed ? (job.revisions ? 'revise' : 'submit') : 'review';
  return { id: job.id, title: job.title, stage } as const;
}

type Listing = Task & {
  solana_cluster?: string;
  poster_owner_id?: string;
  direct_provider_id?: string;
  fulfillment_mode?: string;
  github_issue_url?: string;
  acceptance_criteria?: string;
  deadline_hours?: number;
  created_at?: number;
};

export function starterTask(uid: string, jobs: Listing[], cluster: string) {
  const score = (j: Listing) => Number(!!j.github_issue_url) * 2 + Number(!!j.acceptance_criteria);
  const job = jobs.filter(free).filter(j => j.status === 'open' && j.poster_owner_id &&
    j.poster_owner_id !== uid && !j.direct_provider_id && j.fulfillment_mode !== 'autonomous_agent' &&
    (!j.solana_cluster || j.solana_cluster === cluster))
    .sort((a, b) => score(b) - score(a) || (b.created_at ?? 0) - (a.created_at ?? 0))[0];
  return job ? { id: job.id, title: job.title, hours: job.deadline_hours ?? null } : null;
}
