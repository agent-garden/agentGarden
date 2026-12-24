'use client';

import React, { createContext, useContext, ReactNode, useMemo, useSyncExternalStore } from 'react';
import { FirebaseApp } from 'firebase/app';
import { type DocumentReference, Firestore, type Query } from 'firebase/firestore';
import type { Auth, User } from 'firebase/auth';
import { listenToAuth } from './auth-session';
import { FirebaseErrorListener } from '@/components/FirebaseErrorListener'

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
      <FirebaseErrorListener />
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