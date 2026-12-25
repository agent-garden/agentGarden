'use server';

import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { AdminClaimSyncError, changeAdminRole } from '@/lib/admin-access';
import { initializeAdmin } from '@/firebase/admin';
import { requireAdmin, generateInviteCode } from '@/lib/server-auth';
import { GENESIS_AGENTS } from '@/lib/genesis-agents';
import { embedText, geminiConfigured } from '@/lib/ai/gemini';
import { validDocId, type ApprovalOutcome, type ApprovalResult } from '@/lib/admin-directory';
import { recordActivity } from '@/lib/admin-history';
import { adminTransaction, recordAdminFailure } from '@/lib/admin-transactions';

function invite(code: string, actor: string, assignedTo: string) {
  return {
    id: code, uses_left: 1, assigned_to: assignedTo, created_by: actor, created_at: Date.now(), status: 'active',
  };
}

export async function batchGenerateInviteCodes(idToken: string, count = 10) {
  const { uid } = await requireAdmin(idToken);
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error('Choose between 1 and 50 invites.');
  const { db } = initializeAdmin();
  const codes = Array.from({ length: count }, () => generateInviteCode());
  await adminTransaction(uid, 'generate_codes', tx => {
    for (const code of codes) {
      tx.create(db.collection('invite_codes').doc(code), invite(code, uid, 'Unassigned'));
    }
    recordActivity(tx, uid, 'generate_codes', 'success', { count });
  });
  return { success: true, codes, message: `${codes.length} invite codes generated.` };
}

async function approveOne(uid: string, id: string): Promise<ApprovalResult> {
  const { db } = initializeAdmin();
  const ref = db.collection('invite_requests').doc(id);
  try {
    return await adminTransaction(uid, 'approve_invite', async tx => {
      const request = await tx.get(ref);
      const result = (outcome: ApprovalOutcome) => {
        recordActivity(tx, uid, 'approve_invite', outcome, { path: ref.path });
        return { id, outcome };
      };
      if (!request.exists) return result('missing');
      if (request.get('status') === 'approved') return result('already_approved');
      if (request.get('status') !== 'pending') return result('not_pending');
      const email = request.get('email');
      if (request.get('generated_code') || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email)) {
        return result('invalid');
      }

      // A competing approval changes this snapshot, so Firestore retries the
      // whole decision. A random code collision can never overwrite a used code.
      const code = generateInviteCode();
      tx.create(db.collection('invite_codes').doc(code), invite(code, uid, email));
      tx.update(ref, { status: 'approved', generated_code: code, approved_at: Date.now(), approved_by: uid });
      return result('approved');
    }, ref.path);
  } catch {
    return { id, outcome: 'failed' };
  }
}

export async function approveInviteRequests(idToken: string, requestIds: string[]) {
  const { uid } = await requireAdmin(idToken);
  if (!Array.isArray(requestIds) || !requestIds.length || requestIds.length > 100 || !requestIds.every(validDocId)) {
    throw new Error('Choose 1–100 valid invite requests.');
  }
  // Bound concurrency and isolate failures. A retry reports the existing
  // decision, even if the first response was lost after commit.
  const ids = [...new Set(requestIds)];
  const results: ApprovalResult[] = [];
  for (let offset = 0; offset < ids.length; offset += 5) {
    results.push(...await Promise.all(ids.slice(offset, offset + 5).map(id => approveOne(uid, id))));
  }
  return { success: results.every(r => r.outcome === 'approved' || r.outcome === 'already_approved'), results };
}

export async function updateMonthlyLimit(idToken: string, userId: string, limit: number) {
  const { uid } = await requireAdmin(idToken);
  if (!validDocId(userId) || !Number.isSafeInteger(limit)) throw new Error('Invalid quota change.');
  const safeLimit = Math.max(0, Math.min(1000, limit));
  const ref = initializeAdmin().db.collection('users').doc(userId);
  await adminTransaction(uid, 'update_quota', tx => {
    tx.update(ref, { monthly_invite_limit: safeLimit });
    recordActivity(tx, uid, 'update_quota', 'success', { path: ref.path, limit: safeLimit });
  }, ref.path);
  return { success: true, message: 'User limit updated.' };
}

/** Refill in bounded transactions so committed pages have their own history. */
export async function resetAllUserInvites(idToken: string) {
  const { uid } = await requireAdmin(idToken);
  const users = initializeAdmin().db.collection('users').orderBy(FieldPath.documentId()).limit(200);
  let after: string | undefined;
  let count = 0;
  do {
    const query = after ? users.startAfter(after) : users;
    const page = await adminTransaction(uid, 'reset_invites', async tx => {
      const snapshot = await tx.get(query.select('monthly_invite_limit'));
      for (const doc of snapshot.docs) {
        tx.update(doc.ref, { invites_remaining: doc.get('monthly_invite_limit') ?? 30 });
      }
      if (snapshot.size || !after) recordActivity(tx, uid, 'reset_invites', 'success', { count: snapshot.size });
      return { count: snapshot.size, next: snapshot.size === 200 ? snapshot.docs.at(-1)?.id : undefined };
    });
    count += page.count;
    after = page.next;
  } while (after);
  return { success: true, count };
}

export async function seedGenesisAgents(idToken: string) {
  const { uid } = await requireAdmin(idToken);
  const { db } = initializeAdmin();
  const records: ((typeof GENESIS_AGENTS)[number] & { created_at: number })[] = [];
  for (const agent of GENESIS_AGENTS) {
    let search_embedding: number[] | null = null;
    try {
      if (geminiConfigured()) search_embedding = await embedText(agent.search_text);
    } catch {
      console.warn('Genesis agent embedding unavailable.');
    }
    records.push({ ...agent, created_at: Date.now(), ...(search_embedding ? { search_embedding: FieldValue.vector(search_embedding) } : {}) });
  }
  await adminTransaction(uid, 'seed_agents', tx => {
    for (const agent of records) tx.set(db.collection('agents').doc(agent.id), agent, { merge: true });
    recordActivity(tx, uid, 'seed_agents', 'success', { count: records.length });
  });
  return { success: true, count: records.length };
}

export async function setAdminRole(idToken: string, targetUid: string, makeAdmin: boolean) {
  const { uid } = await requireAdmin(idToken);
  if (typeof makeAdmin !== 'boolean' || !validDocId(targetUid) || targetUid.length > 128) {
    throw new Error('Invalid admin role change.');
  }
  try {
    await changeAdminRole(targetUid, makeAdmin, uid);
  } catch (error) {
    const action = error instanceof AdminClaimSyncError ? 'sync_admin' : makeAdmin ? 'grant_admin' : 'revoke_admin';
    await recordAdminFailure(uid, action, 'users/' + targetUid);
    throw error;
  }
  return { success: true };
}

export async function checkAdmin(idToken: string) {
  try {
    await requireAdmin(idToken);
    return { isAdmin: true };
  } catch {
    return { isAdmin: false };
  }
}
