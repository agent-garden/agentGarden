'use client';

import { Fragment, useMemo, type ReactNode } from 'react';
import { doc } from 'firebase/firestore';
import { markMemoized, useDoc, useFirestore, useUser } from '@/firebase';

// Close open panels on revocation and discard cached page state on account
// changes. Each page and privileged action still checks access on the server.
export default function AdminLayout({ children }: { children: ReactNode }) {
  const { user, isUserLoading } = useUser();
  const db = useFirestore();
  const uid = user?.uid;
  const ref = useMemo(() => uid && db
    ? markMemoized(doc(db, 'admin_revocations', uid)) : null, [uid, db]);
  const { data, isLoading, error } = useDoc(ref);

  if (isUserLoading || isLoading) return <main className="p-12 text-center">Checking access…</main>;
  if (data || error) {
    return <main className="p-12 text-center">{data ? 'Admin access has been revoked.' : 'Unable to verify access. Reload to retry.'}</main>;
  }
  return <Fragment key={uid ?? 'signed-out'}>{children}</Fragment>;
}
