'use client';

import React, { createContext, useContext, ReactNode, useMemo, useSyncExternalStore } from 'react';
import { FirebaseApp } from 'firebase/app';
import { type DocumentReference, Firestore, type Query } from 'firebase/firestore';
import { Auth, User, onAuthStateChanged } from 'firebase/auth';
import { FirebaseErrorListener } from '@/components/FirebaseErrorListener'

interface FirebaseProviderProps {
  children: ReactNode;
  firebaseApp: FirebaseApp;
  firestore: Firestore;
  auth: Auth;
}

// Internal state for user authentication
interface UserAuthState {
  user: User | null;
  userError: Error | null;
}

// Combined state for the Firebase context
export interface FirebaseContextState {
  areServicesAvailable: boolean; // True if core services (app, firestore, auth instance) are provided
  firebaseApp: FirebaseApp | null;
  firestore: Firestore | null;
  auth: Auth | null; // The Auth service instance
  // User authentication state
  user: User | null;
  isUserLoading: boolean; // True during initial auth check
  userError: Error | null; // Error from auth listener
}

// Return type for useFirebase()
export interface FirebaseServicesAndUser {
  firebaseApp: FirebaseApp;
  firestore: Firestore;
  auth: Auth;
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
}

// Return type for useUser() - specific to user auth state
export interface UserHookResult { // Renamed from UserAuthHookResult for consistency if desired, or keep as UserAuthHookResult
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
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

function listenToAuth(auth: Auth, publish: (state: UserAuthState) => void) {
  return onAuthStateChanged(
    auth,
    (user) => publish({ user, userError: null }),
    (error) => {
      console.error("FirebaseProvider: onAuthStateChanged error:", error);
      publish({ user: null, userError: error });
    }
  );
}

/**
 * FirebaseProvider manages and provides Firebase services and user authentication state.
 */
export const FirebaseProvider: React.FC<FirebaseProviderProps> = ({
  children,
  firebaseApp,
  firestore,
  auth,
}) => {
  const userAuthState = useFirebaseSnapshot(auth, listenToAuth);

  // Memoize the context value
  const contextValue = useMemo((): FirebaseContextState => {
    const servicesAvailable = !!(firebaseApp && firestore && auth);
    return {
      areServicesAvailable: servicesAvailable,
      firebaseApp: servicesAvailable ? firebaseApp : null,
      firestore: servicesAvailable ? firestore : null,
      auth: servicesAvailable ? auth : null,
      user: userAuthState?.user ?? null,
      isUserLoading: !!auth && userAuthState === null,
      userError: auth ? userAuthState?.userError ?? null : new Error("Auth service not provided."),
    };
  }, [firebaseApp, firestore, auth, userAuthState]);

  return (
    <FirebaseContext.Provider value={contextValue}>
      <FirebaseErrorListener />
      {children}
    </FirebaseContext.Provider>
  );
};

/**
 * Hook to access core Firebase services and user authentication state.
 * Throws error if core services are not available or used outside provider.
 */
export const useFirebase = (): FirebaseServicesAndUser => {
  const context = useContext(FirebaseContext);

  if (context === undefined) {
    throw new Error('useFirebase must be used within a FirebaseProvider.');
  }

  if (!context.areServicesAvailable || !context.firebaseApp || !context.firestore || !context.auth) {
    throw new Error('Firebase core services not available. Check FirebaseProvider props.');
  }

  return {
    firebaseApp: context.firebaseApp,
    firestore: context.firestore,
    auth: context.auth,
    user: context.user,
    isUserLoading: context.isUserLoading,
    userError: context.userError,
  };
};

/** Hook to access Firebase Auth instance. */
export const useAuth = (): Auth => {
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