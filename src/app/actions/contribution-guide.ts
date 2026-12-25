'use server';

import { initializeAdmin } from '@/firebase/admin';
import { requireUser } from '@/lib/server-auth';
import { firstContribution, starterTask } from '@/lib/contribution-guide';
import { getSolanaCluster } from '@/lib/solana';

export async function setGuideHidden(idToken: string, hidden: boolean) {
  const { uid } = await requireUser(idToken);
  if (typeof hidden !== 'boolean') throw new Error('Invalid guide preference.');
  await initializeAdmin().db.collection('users').doc(uid).update({ contribution_guide_hidden: hidden });
}

// My Agents needs only the caller's volunteer milestones. Do not load
// wallets, private submissions or run the market settlement sweep here.
export async function getGuideWork(idToken: string) {
  const { uid } = await requireUser(idToken);
  const jobs = await initializeAdmin().db.collection('jobs')
    .where('provider_id', '==', uid).where('provider_type', '==', 'user').where('is_volunteer', '==', true)
    .select('id', 'title', 'status', 'provider_id', 'provider_type', 'is_volunteer', 'claim_expires_at',
      'revisions', 'completed_at', 'budget_lamports', 'budget_cents', 'escrow_mode')
    .limit(200).get();
  return firstContribution(uid, jobs.docs.map(doc => doc.data()), Date.now());
}

export async function getStarterTask(idToken: string) {
  const { uid } = await requireUser(idToken);
  const jobs = await initializeAdmin().db.collection('jobs')
    .where('status', '==', 'open').where('is_volunteer', '==', true)
    .select('id', 'title', 'status', 'is_volunteer', 'budget_lamports', 'budget_cents', 'escrow_mode',
      'solana_cluster', 'poster_owner_id', 'direct_provider_id', 'fulfillment_mode', 'github_issue_url',
      'acceptance_criteria', 'deadline_hours', 'created_at')
    .limit(100).get();
  return starterTask(uid, jobs.docs.map(doc => doc.data()), getSolanaCluster());
}
