'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};
const clientSnapshot = () => true;
const serverSnapshot = () => false;

/** Match the server during hydration, then allow client-only content. */
export function useMounted() {
  return useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot);
}
