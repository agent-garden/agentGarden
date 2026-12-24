'use client';

import { useFirebaseSnapshot } from '@/firebase/provider';
import { subscribeAfterAppCheck } from '@/firebase/app-check';
import {
  Query,
  onSnapshot,
  DocumentData,
  FirestoreError,
  QuerySnapshot,
  CollectionReference,
} from 'firebase/firestore';
import { errorEmitter } from '@/firebase/error-emitter';
import { FirestorePermissionError } from '@/firebase/errors';

/** Utility type to add an 'id' field to a given type T. */
export type WithId<T> = T & { id: string };

/**
 * Interface for the return value of the useCollection hook.
 * @template T Type of the document data.
 */
export interface UseCollectionResult<T> {
  data: WithId<T>[] | null; // Document data with ID, or null.
  isLoading: boolean;       // True if loading.
  error: FirestoreError | Error | null; // Error object, or null.
}

/* Internal implementation of Query:
  https://github.com/firebase/firebase-js-sdk/blob/c5f08a9bc5da0d2b0207802c972d53724ccef055/packages/firestore/src/lite-api/reference.ts#L143
*/
export interface InternalQuery extends Query<DocumentData> {
  _query: {
    path: {
      canonicalString(): string;
      toString(): string;
    }
  }
}

function listenToCollection<T>(
  target: CollectionReference | Query,
  publish: (result: UseCollectionResult<T>) => void,
) {
  return subscribeAfterAppCheck(target.firestore.app, () => onSnapshot(
    target,
    (snapshot: QuerySnapshot) => {
      const data = snapshot.docs.map(doc => ({ ...(doc.data() as T), id: doc.id }));
      publish({ data, isLoading: false, error: null });
    },
    () => {
      const path = target.type === 'collection'
        ? (target as CollectionReference).path
        : (target as InternalQuery)._query.path.canonicalString();
      const error = new FirestorePermissionError({ operation: 'list', path });
      publish({ data: null, isLoading: false, error });
      errorEmitter.emit('permission-error', error);
    }
  ));
}

/**
 * React hook to subscribe to a Firestore collection or query in real-time.
 * Handles nullable references/queries.
 *
 * Create the target inside useMemo and return markMemoized(target) so
 * rerenders with unchanged dependencies keep the existing subscription.
 *
 * @template T Optional type for document data. Defaults to any.
 * @param {CollectionReference<DocumentData> | Query<DocumentData> | null | undefined} targetRefOrQuery -
 * The Firestore CollectionReference or Query. Waits if null/undefined.
 * @returns {UseCollectionResult<T>} Object with data, isLoading, error.
 */
export function useCollection<T = any>(
    memoizedTargetRefOrQuery: ((CollectionReference<DocumentData> | Query<DocumentData>) & {__memo?: boolean})  | null | undefined,
): UseCollectionResult<T> {
  const result = useFirebaseSnapshot(memoizedTargetRefOrQuery, listenToCollection<T>);

  if (memoizedTargetRefOrQuery && !memoizedTargetRefOrQuery.__memo) {
    throw new Error('Return markMemoized(target) from useMemo to keep the Firestore subscription stable.');
  }

  return result ?? { data: null, isLoading: !!memoizedTargetRefOrQuery, error: null };
}
