import 'server-only';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { recordActivity } from '@/lib/admin-history';
import { initializeAdmin } from '@/firebase/admin';

// Explicit revocation must outlive a cached ID token, profile deletion and another
// sign-in with a bootstrap email. Keep the deny record separate from roles_admin:
// existing readers grant access on the mere presence of a role document.
export async function isAdminUid(uid: string, claims?: Record<string, unknown>): Promise<boolean> {
  const { db } = initializeAdmin();
  const [denied, role, profile] = await db.getAll(
    db.collection('admin_revocations').doc(uid),
    db.collection('roles_admin').doc(uid),
    db.collection('users').doc(uid),
  );
  return !denied.exists && (role.exists || profile.get('isAdmin') === true || claims?.admin === true);
}

export async function checkAdminRevocation(tx: Transaction, uid: string) {
  const { db } = initializeAdmin();
  if ((await tx.get(db.collection('admin_revocations').doc(uid))).exists) {
    throw new Error('Admin access has been revoked.');
  }
}

// Firebase Auth cannot join a Firestore transaction. Mirror the committed decision
// and read it back in case another administrator changed it during the Auth update.
async function syncAdminClaim(uid: string) {
  const { db, auth } = initializeAdmin();
  const denied = db.collection('admin_revocations').doc(uid);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await denied.get();
    const user = await auth.getUser(uid);
    const admin = !before.exists;
    if (user.customClaims?.admin !== admin) {
      await auth.setCustomUserClaims(uid, { ...user.customClaims, admin });
    }
    if ((await denied.get()).exists === before.exists) return admin;
  }
  throw new Error('Admin access changed during synchronization. Check the current role.');
}

// The Firestore role decision may have succeeded even if updating the
// separate Firebase Auth claim failed. Keep the two outcomes distinct.
export class AdminClaimSyncError extends Error {}

export async function changeAdminRole(uid: string, makeAdmin: boolean, actor: string | null) {
  const { db, auth } = initializeAdmin();
  // A null actor denotes initial provisioning from a verified, allowlisted email.
  if (actor === null && !makeAdmin) throw new Error('An administrator is required.');
  if (actor === uid && !makeAdmin) throw new Error('You cannot remove your own admin rights.');
  if (makeAdmin && actor !== null) await auth.getUser(uid);
  const role = db.collection('roles_admin').doc(uid);
  const denied = db.collection('admin_revocations').doc(uid);
  const profile = db.collection('users').doc(uid);
  const applied = await db.runTransaction(async tx => {
    if (actor !== null) await checkAdminRevocation(tx, actor);
    const [revocation, user, existing] = await tx.getAll(denied, profile, role);
    if (makeAdmin) {
      if (actor === null && revocation.exists) return false;
      if (revocation.exists) tx.delete(denied);
      if (!existing.exists) {
        tx.set(role, { role: 'admin', granted_by: actor ?? 'ADMIN_EMAILS', granted_at: FieldValue.serverTimestamp() });
      }
    } else {
      tx.set(denied, { revoked_at: FieldValue.serverTimestamp() });
      tx.delete(role);
    }
    if (user.exists && user.get('isAdmin') !== makeAdmin) tx.update(profile, { isAdmin: makeAdmin });
    if (actor !== null) recordActivity(tx, actor, makeAdmin ? 'grant_admin' : 'revoke_admin', 'success', { path: profile.path });
    return true;
  });
  if (!applied) return false;

  // A failed claim update never rolls back a revocation. Retrying is safe.
  try {
    const actual = await syncAdminClaim(uid);
    if (actor !== null && actual !== makeAdmin) throw new Error('Admin access changed. Check the current role.');
    return actual;
  } catch (error) {
    throw new AdminClaimSyncError(error instanceof Error ? error.message : 'Could not sync admin claim.');
  }
}
