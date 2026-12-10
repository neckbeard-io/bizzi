// Which machine the desktop bottom bar shows usage for (usage.md §3.4): the machine of the page in focus,
// or every machine. The choice is per device, in localStorage.
import { useSyncExternalStore } from 'react';
import type { Route } from '../lib/router.ts';
import { routeMachineId } from '../lib/routeMachine.ts';
import { loadString, saveString } from '../lib/storage.ts';
import { useBizzi } from './context.tsx';

export type UsageBarScope = 'machine' | 'all';

const KEY = 'bizzi.usageBar.scope';

let scope: UsageBarScope = loadString(KEY) === 'all' ? 'all' : 'machine';
const listeners = new Set<() => void>();

export const usageScopeStore = {
  get: (): UsageBarScope => scope,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  set(next: UsageBarScope): void {
    if (next === scope) return;
    scope = next;
    saveString(KEY, next);
    for (const l of listeners) l();
  },
};

export function useUsageBarScope(): UsageBarScope {
  return useSyncExternalStore(usageScopeStore.subscribe, usageScopeStore.get, usageScopeStore.get);
}

/**
 * The machine whose logins and widgets the bar shows for `route`; null shows every machine's (the user
 * chose "every machine", or no machine is known yet).
 */
export function useUsageMachineId(route: Route): string | null {
  const chosen = useUsageBarScope();
  const id = useBizzi((s) => routeMachineId(route, s));
  return chosen === 'all' ? null : id;
}
