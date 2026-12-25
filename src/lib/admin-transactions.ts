import 'server-only';
import type { Transaction } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import { checkAdminRevocation } from '@/lib/admin-access';
import { recordActivity } from '@/lib/admin-history';
import type { Activity } from '@/lib/admin-directory';

export async function adminTransaction<T>(
  actor: string, action: Activity, write: (tx: Transaction) => Promise<T> | T, path?: string,
) {
  try {
    return await initializeAdmin().db.runTransaction(async tx => {
      await checkAdminRevocation(tx, actor);
      return write(tx);
    });
  } catch (error) {
    await recordAdminFailure(actor, action, path);
    throw error;
  }
}

// Failed writes cannot record their outcome in an aborted transaction. Never
// store exception text or mask the original failure if Firestore is unavailable.
export async function recordAdminFailure(actor: string, action: Activity, path?: string) {
  try {
    await initializeAdmin().db.runTransaction(async tx => {
      await checkAdminRevocation(tx, actor);
      recordActivity(tx, actor, action, 'failed', { path });
    });
  } catch {
    console.warn('Admin history unavailable for failed operation', action);
  }
}
