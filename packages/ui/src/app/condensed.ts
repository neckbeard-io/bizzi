// Whether session timelines fold tool calls into one summary line per run (lib/condense.ts). Per device,
// in localStorage.
import { useSyncExternalStore } from 'react';
import { loadString, saveString } from '../lib/storage.ts';

const KEY = 'bizzi.timeline.condensed';

let condensed = loadString(KEY) === 'on';
const listeners = new Set<() => void>();

export const condensedStore = {
  get: (): boolean => condensed,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  set(next: boolean): void {
    if (next === condensed) return;
    condensed = next;
    saveString(KEY, next ? 'on' : 'off');
    for (const l of listeners) l();
  },
};

export function useCondensed(): boolean {
  return useSyncExternalStore(condensedStore.subscribe, condensedStore.get, condensedStore.get);
}
