import type { FirebaseApp } from 'firebase/app';
import { getAuth, onAuthStateChanged, type Auth, type User } from 'firebase/auth';
import { subscribeAfterAppCheck } from './app-check';

interface AuthSession {
  auth: Auth;
  user: User | null;
  userError: Error | null;
}

// getAuth itself starts the saved-account lookup. Delay its first call, not
// just the observer, so Firebase can attach App Check on a full page reload.
export function listenToAuth(app: FirebaseApp, publish: (session: AuthSession) => void) {
  return subscribeAfterAppCheck(app, () => {
    const auth = getAuth(app);
    return onAuthStateChanged(
      auth,
      user => publish({ auth, user, userError: null }),
      error => publish({ auth, user: null, userError: error }),
    );
  });
}
