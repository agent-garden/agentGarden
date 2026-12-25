import 'server-only';
import { createHash } from 'node:crypto';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import type { Activity, Outcome } from '@/lib/admin-directory';

// Stable correlation without persisting applicant addresses, document paths,
// invite codes or any caller-provided text in the activity stream.
export function adminReference(path: string) {
  return createHash('sha256').update(path).digest('hex').slice(0, 12);
}

type Details = { path?: string; count?: number; limit?: number };

export function recordActivity(tx: Transaction, actor: string, action: Activity, outcome: Outcome, details: Details = {}) {
  const ref = initializeAdmin().db.collection('admin_history').doc();
  tx.create(ref, {
    actor_uid: actor, action, outcome, created_at: FieldValue.serverTimestamp(),
    ...(details.path && { reference: adminReference(details.path) }),
    ...(details.count !== undefined && { count: details.count }),
    ...(details.limit !== undefined && { limit: details.limit }),
  });
}
