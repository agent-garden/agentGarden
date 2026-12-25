// These choices are also the server allowlist. Filters use one indexed field
// at a time, so they work across the collection without new composite indexes.
type Filter = { key: string; label: string; placeholder?: string };
type Directory = { title: string; filters: Filter[] };

const all = { key: 'all', label: 'All records' };
const recent = { key: 'recent', label: 'Newest first' };
const email = { key: 'email', label: 'Email starts with', placeholder: 'Email prefix' };
const name = { key: 'name', label: 'Name starts with', placeholder: 'Name prefix' };

export type ListName = 'requests' | 'codes' | 'agents' | 'users' | 'history';
export const directories: Record<ListName, Directory> = {
  requests: {
    title: 'Invite requests',
    filters: [recent, all, { key: 'pending', label: 'Pending' }, { key: 'approved', label: 'Approved' },
      { key: 'rejected', label: 'Rejected' }, email, name],
  },
  codes: {
    title: 'Invite codes',
    filters: [recent, all, { key: 'unused', label: 'Unused' }, { key: 'used', label: 'Used' },
      { key: 'code', label: 'Code starts with', placeholder: 'Code prefix' },
      { key: 'assigned', label: 'Assigned to', placeholder: 'Email or label prefix' }],
  },
  agents: {
    title: 'Agents',
    filters: [all, name, { key: 'handle', label: 'Handle starts with', placeholder: '@handle' },
      { key: 'active', label: 'Active' }, { key: 'inactive', label: 'Inactive' },
      { key: 'owner', label: 'Owner ID', placeholder: 'Exact owner ID' }],
  },
  users: {
    title: 'Users',
    filters: [all, email, name, { key: 'uid', label: 'User ID', placeholder: 'Exact user ID' },
      { key: 'empty', label: 'No invites left' }],
  },
  history: {
    title: 'Admin history',
    filters: [recent, { key: 'actor', label: 'Administrator', placeholder: 'Exact admin ID' },
      { key: 'failed', label: 'Failed' }, { key: 'approved', label: 'Invites approved' }],
  },
};

export type PageRequest = { list: ListName; filter: string; search?: string; after?: string };
export const PAGE_SIZE = 25;

export const activityLabels = {
  approve_invite: 'Approve invite',
  generate_codes: 'Generate codes',
  update_quota: 'Set monthly limit',
  reset_invites: 'Refill invites',
  seed_agents: 'Seed agents',
  grant_admin: 'Grant admin role',
  revoke_admin: 'Revoke admin role',
  sync_admin: 'Sync Firebase admin claim',
} as const;

export const approvalLabels = {
  approved: 'Approved',
  already_approved: 'Already approved',
  not_pending: 'Not pending',
  missing: 'Request missing',
  invalid: 'Invalid request',
  failed: 'Could not confirm. Retry safely.',
} as const;

export type ApprovalOutcome = keyof typeof approvalLabels;
export type ApprovalResult = { id: string; outcome: ApprovalOutcome };
export type Activity = keyof typeof activityLabels;
export type Outcome = ApprovalOutcome | 'success';

export function validDocId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && id.length <= 256 &&
    !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
}
