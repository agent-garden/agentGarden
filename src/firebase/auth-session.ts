import type { FirebaseApp } from 'firebase/app';
import { getAuth, onAuthStateChanged, type Auth, type User } from 'firebase/auth';
import { subscribeAfterAppCheck } from './app-check';

interface AuthSession {
  auth: Auth;
  user: User | null;
  userError: Error | null;
}

// Firebase starts the account lookup in getAuth and can silently clear the
// saved user on a rejected lookup. In a rejection rehearsal, wait for a token
// before that first call. Monitoring must still work with reCAPTCHA blocked.
export function listenToAuth(app: FirebaseApp, publish: (session: AuthSession) => void) {
  return subscribeAfterAppCheck(app, () => {
    const auth = getAuth(app);
    return onAuthStateChanged(
      auth,
      user => publish({ auth, user, userError: null }),
      error => publish({ auth, user: null, userError: error }),
    );
  }, process.env.NEXT_PUBLIC_APP_CHECK_AUTH_PREFLIGHT === 'true');
}

// A restored session or a popup can change accounts while the server checks
// the profile or Firebase refreshes admin claims. Discard obsolete results.
export async function checkSignedInProfile(
  user: User,
  isCurrent: () => boolean,
  lookup: (token: string) => Promise<{ hasProfile: boolean; isAdmin?: boolean; created?: boolean }>,
) {
  try {
    const token = await user.getIdToken();
    if (!isCurrent()) return 'stale';
    const profile = await lookup(token);
    if (!isCurrent()) return 'stale';
    if (!profile.hasProfile) return 'invite';
    if (profile.isAdmin) await user.getIdToken(true);
    if (!isCurrent()) return 'stale';
    return profile.created ? 'created' : 'ready';
  } catch {
    return isCurrent() ? 'failed' : 'stale';
  }
}
