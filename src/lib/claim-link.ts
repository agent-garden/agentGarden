// Keep return targets separate from the private agent handoff and invite codes.
export function authDestination(target: string | null): string {
  return target && /^\/(?:dashboard(?:\?tab=(?:wallet|tasks))?|submit|newsletter|admin(?:\/money)?|jobs(?:\/[\w-]+|\?post=free)?)?$/.test(target)
    ? target : '/';
}

export function claimCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^AG-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) ? code : '';
}

export function claimPath(code: string) {
  return '/dashboard#claim=' + (claimCode(code) || 'invalid');
}

type Handoff = { code: string; uid?: string; expires: number };
const storageKey = 'ag.pending-claim';
let memory: Handoff | null = null;

// The tab owns this handoff until the first signed-in gardener sees it.
// When storage is blocked, keep it in memory across client-side navigation.
function store(value: Handoff | null) {
  memory = value;
  try {
    if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
    else sessionStorage.removeItem(storageKey);
  } catch { /* Private browsing may disable storage. */ }
}

export function forgetClaim() {
  store(null);
}

export function restoreClaim(uid?: string): string {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const params = fragment.has('claim') ? fragment : url.searchParams;
  if (params.has('claim')) {
    const code = params.getAll('claim').length === 1 ? claimCode(params.get('claim')) : '';
    window.history.replaceState(null, '', '/dashboard');
    store({ code, uid, expires: Date.now() + 86_400_000 });
  }
  let pending = memory;
  if (!pending) {
    try { pending = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { /* No stored handoff. */ }
  }
  if (!pending) return '';
  if (!(pending.expires > Date.now()) || (pending.uid && pending.uid !== uid)) {
    forgetClaim();
    return '';
  }
  if (uid && !pending.uid) store({ ...pending, uid });
  return claimCode(pending.code) || 'invalid';
}
