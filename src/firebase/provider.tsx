'use client';

import React, { createContext, useContext, ReactNode, useMemo, useSyncExternalStore } from 'react';
import { FirebaseApp } from 'firebase/app';
import { type DocumentReference, Firestore, type Query } from 'firebase/firestore';
import type { Auth, User } from 'firebase/auth';
import { Button } from '@/components/ui/button';
import { listenToVerification, verificationFor } from './verification';
import { listenToAuth } from './auth-session';

interface FirebaseProviderProps {
  children: ReactNode;
  firebaseApp: FirebaseApp;
  firestore: Firestore;
}

export interface UserHookResult {
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
}

export interface FirebaseContextState extends UserHookResult {
  firebaseApp: FirebaseApp;
  firestore: Firestore;
  auth: Auth | null; // Pending until the initial session check finishes.
}

// React Context
export const FirebaseContext = createContext<FirebaseContextState | undefined>(undefined);

type Listener<Source, Value> = (source: Source, publish: (value: Value) => void) => () => void;

function createSnapshotStore<Source, Value>(
  source: Source | null | undefined,
  listen: Listener<Source, Value>,
) {
  let snapshot: Value | null = null;
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      if (!source) return () => {};
      let active = true;
      const unsubscribe = listen(source, (value) => {
        if (!active) return;
        snapshot = value;
        notify();
      });
      return () => {
        active = false;
        unsubscribe();
      };
    },
  };
}

/**
 * Each source owns its latest snapshot. A new source starts pending immediately,
 * even when switching back to a previously used reference after sign-out.
 * Pass a stable listener function so rerenders keep the current subscription.
 */
export function useFirebaseSnapshot<Source, Value>(
  source: Source | null | undefined,
  listen: Listener<Source, Value>,
): Value | null {
  const store = useMemo(() => createSnapshotStore(source, listen), [source, listen]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
}

/**
 * FirebaseProvider manages and provides Firebase services and user authentication state.
 */
export const FirebaseProvider: React.FC<FirebaseProviderProps> = ({
  children,
  firebaseApp,
  firestore,
}) => {
  const session = useFirebaseSnapshot(firebaseApp, listenToAuth);
  const contextValue = useMemo((): FirebaseContextState => ({
    firebaseApp,
    firestore,
    auth: session?.auth ?? null,
    user: session?.user ?? null,
    isUserLoading: session === null,
    userError: session?.userError ?? null,
  }), [firebaseApp, firestore, session]);

  return (
    <FirebaseContext.Provider value={contextValue}>
      <VerificationNotice app={firebaseApp} />
      {children}
    </FirebaseContext.Provider>
  );
};

/**
 * Hook to access core Firebase services and user authentication state.
 * Throws if used outside the provider.
 */
export const useFirebase = (): FirebaseContextState => {
  const context = useContext(FirebaseContext);

  if (context === undefined) {
    throw new Error('useFirebase must be used within a FirebaseProvider.');
  }

  return context;
};

/** Auth stays pending while App Check starts and Firebase restores the session. */
export const useAuth = (): Auth | null => {
  const { auth } = useFirebase();
  return auth;
};

/** Hook to access Firestore instance. */
export const useFirestore = (): Firestore => {
  const { firestore } = useFirebase();
  return firestore;
};

/** Hook to access Firebase App instance. */
export const useFirebaseApp = (): FirebaseApp => {
  const { firebaseApp } = useFirebase();
  return firebaseApp;
};

/** Mark a fresh reference inside useMemo for the useDoc and useCollection guards. */
export function markMemoized<T extends DocumentReference | Query>(ref: T) {
  return Object.assign(ref, { __memo: true });
}

/**
 * Hook specifically for accessing the authenticated user's state.
 * This provides the User object, loading status, and any auth errors.
 * @returns {UserHookResult} Object with user, isUserLoading, userError.
 */
export const useUser = (): UserHookResult => { // Renamed from useAuthUser
  const { user, isUserLoading, userError } = useFirebase(); // Leverages the main hook
  return { user, isUserLoading, userError };
};

/** Keep the retry action available even on routes waiting for the session. */
export function VerificationNotice({ app, signIn = false, rejected = false }: {
  app: FirebaseApp; signIn?: boolean; rejected?: boolean;
}) {
  const state = useFirebaseSnapshot(app, listenToVerification);
  if (!state || (signIn ? state.waiting : !state.waiting)) return null;
  if (state.status === 'ready') {
    return rejected ? <p role="status" className="mb-4 text-sm">Verification complete. Please try your last action again.</p> : null;
  }
  const verification = verificationFor(app);
  if (state.status === 'pending') return null;
  return (
    <div role="alert" className={signIn
      ? 'mb-4 rounded-xl border bg-background p-4 text-sm'
      : 'fixed bottom-4 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rounded-xl border bg-background p-4 text-sm shadow-lg'}>
      {state.reloadRequired ? (
        <p>Verification is paused on this page. Save any unsent work before reloading. If this keeps happening, allow reCAPTCHA and try again later.</p>
      ) : (
        <p>Browser verification is unavailable. Allow reCAPTCHA for Agent Garden and check your connection.</p>
      )}
      {signIn && <p className="mt-1">If you were signed in, you may need to sign in again.</p>}
      <Button type="button" variant="outline" size="sm" className="mt-3"
        disabled={state.status === 'checking'} onClick={() => {
          // Only an explicit click on the labeled button may discard the page.
          if (state.reloadRequired && verification.reloadRequired) window.location.reload();
          else void verification.retry?.();
        }}>
        {state.reloadRequired ? 'Reload to verify' : state.status === 'checking' ? 'Verifying…' : 'Retry verification'}
      </Button>
    </div>
  );
}
