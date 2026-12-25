'use server';

import { FieldPath, Timestamp, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { initializeAdmin } from '@/firebase/admin';
import { requireAdmin } from '@/lib/server-auth';
import { checkAdminRevocation } from '@/lib/admin-access';
import { adminReference } from '@/lib/admin-history';
import { directories, validDocId, PAGE_SIZE, type ListName, type PageRequest } from '@/lib/admin-directory';

const id = FieldPath.documentId();
const sources = {
  requests: ['invite_requests', 'name', 'email', 'status', 'intended_use', 'created_at'],
  codes: ['invite_codes', 'assigned_to', 'uses_left', 'created_at'],
  users: ['users', 'email', 'displayName', 'monthly_invite_limit', 'invites_remaining'],
  agents: ['agents', 'handle', 'name', 'status', 'owner_id', 'trust_level', 'verified_task_count'],
  history: ['admin_history', 'actor_uid', 'action', 'outcome', 'created_at', 'reference', 'count', 'limit'],
} as const;

function filtered(q: Query, list: ListName, filter: string, value: string): Query {
  const prefix = (field: string | FieldPath, s = value) =>
    q.where(field, '>=', s).where(field, '<=', s + '\uf8ff').orderBy(field);

  switch (filter) {
    case 'all': return q.orderBy(id);
    case 'recent': return q.orderBy('created_at', 'desc');
    case 'name': return prefix(list === 'users' ? 'displayName' : 'name');
    case 'email': return prefix('email');
    case 'handle': return prefix('handle', value.startsWith('@') ? value : '@' + value);
    case 'code': return prefix(id, value.toUpperCase());
    case 'assigned': return prefix('assigned_to');
    case 'unused': return q.where('uses_left', '>', 0);
    case 'used': return q.where('uses_left', '==', 0);
    case 'uid': return q.where(id, '==', value);
    case 'owner': return q.where('owner_id', '==', value);
    case 'empty': return q.where('invites_remaining', '==', 0);
    case 'actor': return q.where('actor_uid', '==', value);
    case 'failed': return q.where('outcome', '==', 'failed');
    default: return q.where(list === 'history' ? 'outcome' : 'status', '==', filter);
  }
}

// A document may have a legacy field type or a stored id that disagrees with
// its path. Send only table fields to the browser and always use the real ID.
function row(doc: QueryDocumentSnapshot, list: ListName) {
  const fields = doc.data();
  const text = (key: string) => typeof fields[key] === 'string' ? fields[key] as string : '';
  const number = (key: string, fallback = 0) => Number.isSafeInteger(fields[key]) ? fields[key] as number : fallback;
  const date = fields.created_at instanceof Timestamp ? fields.created_at.toMillis() : number('created_at');
  const reference = list === 'history' ? text('reference') : adminReference(doc.ref.path);
  return {
    id: doc.id, reference, date,
    name: text(list === 'users' ? 'displayName' : 'name'), email: text('email'),
    status: text('status'), intendedUse: text('intended_use'),
    assignedTo: text('assigned_to'), uses: number('uses_left'),
    remaining: number('invites_remaining'), limit: number('monthly_invite_limit', 30),
    owner: text('owner_id'), handle: text('handle'), trust: number('trust_level'), jobs: number('verified_task_count'),
    actor: text('actor_uid'), action: text('action'), outcome: text('outcome'),
    count: number('count', -1), quota: number('limit', -1),
  };
}

export async function getAdminPage(idToken: string, input: PageRequest) {
  const { uid } = await requireAdmin(idToken);
  const { list, filter, after, search = '' } = input;
  if (typeof list !== 'string' || !Object.hasOwn(directories, list) ||
      (after !== undefined && !validDocId(after)) || typeof search !== 'string' || search.length > 256) {
    throw new Error('Invalid page request.');
  }
  const option = directories[list].filters.find(entry => entry.key === filter);
  const value = search.trim();
  if (!option || ('placeholder' in option && !value) || (['uid', 'code'].includes(filter) && !validDocId(value))) {
    throw new Error('Invalid list filter.');
  }
  const [collection, ...fields] = sources[list];
  const { db } = initializeAdmin();
  const source = db.collection(collection);
  return db.runTransaction(async tx => {
    await checkAdminRevocation(tx, uid);
    let query = filtered(source, list, filter, value);
    if (after) {
      // Snapshot cursors include the document ID, even when sort values tie.
      const last = await tx.get(source.doc(after));
      if (!last.exists) return { stale: true, rows: [], next: null, pendingCount: null };
      query = query.startAfter(last);
    }
    const [page, pending] = await Promise.all([
      tx.get(query.select(...fields).limit(PAGE_SIZE + 1)),
      list === 'requests' ? tx.get(source.where('status', '==', 'pending').count()) : null,
    ]);
    const rows = page.docs.slice(0, PAGE_SIZE).map(doc => row(doc, list));
    return { stale: false, rows, pendingCount: pending?.data().count ?? null, next: page.size > PAGE_SIZE ? rows[PAGE_SIZE - 1].id : null };
  }, { readOnly: true });
}
