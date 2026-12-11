// The fleet's update pill (docs/fleet-updates.md §5): on a hub, a machine set to "Ask first" waits for a
// go-ahead before it restarts onto an update. This row under the sidebar header says so and gives the go.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { RolloutInfo } from '@bizzi/protocol';
import { useBizzi, useBizziContext } from '../app/context.tsx';
import { navigate, useAction } from '../app/hooks.ts';
import { Icon } from '../components/icons.tsx';
import { waitingUpdates } from '../lib/fleet.ts';
import { loadString, saveString } from '../lib/storage.ts';

const LATER_KEY = 'bizzi.fleetPill.later';

/** "Later" choices, as `<machine id>@<version>`: a newer version asks again. */
function loadLater(): Set<string> {
  try {
    const v = JSON.parse(loadString(LATER_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** The rollouts on the hub, kept current from `rollout.updated` / `updates.changed`. Empty off a hub. */
function useRollouts(): RolloutInfo[] {
  const { client, store } = useBizziContext();
  const hub = useBizzi((s) => s.role === 'hub');
  const open = useBizzi((s) => s.connection.state === 'open');
  const [rollouts, setRollouts] = useState<RolloutInfo[]>([]);
  const load = useCallback(async () => setRollouts((await store.listUpdates())?.rollouts ?? []), [store]);
  useEffect(() => {
    if (!hub || !open) return;
    void load();
    return client.onEvent((ev) => {
      if (ev.type === 'rollout.updated' || ev.type === 'updates.changed') void load();
    });
  }, [hub, open, client, load]);
  return hub ? rollouts : [];
}

export function FleetPill(): ReactNode {
  const { store } = useBizziContext();
  const rollouts = useRollouts();
  const machines = useBizzi((s) => s.machines);
  const [later, setLater] = useState(loadLater);
  const waiting = useMemo(() => [...waitingUpdates(rollouts)].filter(([id, v]) => !later.has(`${id}@${v}`)), [rollouts, later]);
  const go = useAction(async (machineId: string, version: string) => store.approveUpdate(machineId, version));
  if (waiting.length === 0) return null;

  const dismiss = (): void => {
    const next = new Set(later);
    for (const [id, v] of waiting) next.add(`${id}@${v}`);
    saveString(LATER_KEY, JSON.stringify([...next].slice(-50)));
    setLater(next);
  };
  const one = waiting.length === 1 ? waiting[0]! : undefined;
  const name = one ? (machines[one[0]]?.name ?? 'a machine') : '';
  const shell = 'flex w-full items-center gap-1.5 rounded-md border border-accent/50 bg-accent/10 px-2 py-1 text-xs font-medium text-fg';
  return (
    <div className="px-3 pb-2" role="status">
      <div className={shell}>
        <Icon name="download" size={14} className="shrink-0 text-accent" />
        {one ? (
          <span className="min-w-0 flex-1 truncate" title={`bizzi ${one[1]} is ready on ${name}. It restarts once no turn is running.`}>
            Update ready on {name} <span className="font-mono text-[11px] text-muted">{one[1]}</span>
          </span>
        ) : (
          <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => navigate({ name: 'settings', section: 'fleet' })}>
            Updates ready on {waiting.length} machines
          </button>
        )}
        {one ? (
          <button
            type="button"
            className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[11px] font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
            disabled={go.busy}
            onClick={() => void go.run(one[0], one[1])}
            title="Restart onto it once no turn is running"
          >
            Update now
          </button>
        ) : null}
        <button type="button" className="shrink-0 rounded p-0.5 text-muted hover:bg-panel-2 hover:text-fg" onClick={dismiss} title="Later: ask again for the next version" aria-label="Later">
          <Icon name="x" size={12} />
        </button>
      </div>
      {go.error ? <div className="mt-1 truncate text-[11px] text-err">{go.error instanceof Error ? go.error.message : String(go.error)}</div> : null}
    </div>
  );
}
