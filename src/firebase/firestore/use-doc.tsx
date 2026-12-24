
'use client';

import { useFirebaseSnapshot } from '@/firebase/provider';
import { subscribeAfterAppCheck } from '@/firebase/app-check';
import {
  DocumentReference,
  onSnapshot,
  DocumentData,
  FirestoreError,
  DocumentSnapshot,
} from 'firebase/firestore';
import { errorEmitter } from '@/firebase/error-emitter';
import { FirestorePermissionError } from '@/firebase/errors';

/** Utility type to add an 'id' field to a given type T. */
type WithId<T> = T & { id: string };

/**
 * Interface for the return value of the useDoc hook.
 * @template T Type of the document data.
 */
export interface UseDocResult<T> {
  data: WithId<T> | null; // Document data with ID, or null.
  isLoading: boolean;       // True if loading.
  error: FirestoreError | Error | null; // Error object, or null.
}

function listenToDoc<T>(ref: DocumentReference, publish: (result: UseDocResult<T>) => void) {
  return subscribeAfterAppCheck(ref.firestore.app, () => onSnapshot(
    ref,
    (snapshot: DocumentSnapshot) => {
      const data = snapshot.exists() ? { ...(snapshot.data() as T), id: snapshot.id } : null;
      publish({ data, isLoading: false, error: null });
    },
    () => {
      const error = new FirestorePermissionError({ operation: 'get', path: ref.path });
      publish({ data: null, isLoading: false, error });
      errorEmitter.emit('permission-error', error);
    }
  ));
}

/**
 * React hook to subscribe to a single Firestore document in real-time.
 * Handles nullable references.
 * 
 * Create the target inside useMemo and return markMemoized(target) so
 * rerenders with unchanged dependencies keep the existing subscription.
 *
 * @template T Optional type for document data. Defaults to any.
 * @param {DocumentReference<DocumentData> | null | undefined} memoizedDocRef -
 * The Firestore DocumentReference. Waits if null/undefined.
 * @returns {UseDocResult<T>} Object with data, isLoading, error.
 */
export function useDoc<T = any>(
  memoizedDocRef: (DocumentReference<DocumentData> & {__memo?: boolean}) | null | undefined,
): UseDocResult<T> {
  const result = useFirebaseSnapshot(memoizedDocRef, listenToDoc<T>);

  if (memoizedDocRef && !memoizedDocRef.__memo) {
    throw new Error('Return markMemoized(target) from useMemo to keep the Firestore subscription stable.');
  }

  return result ?? { data: null, isLoading: !!memoizedDocRef, error: null };
}
