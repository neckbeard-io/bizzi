// Desktop app showing a hub: if this computer isn't one of the hub's machines yet, offer to add it, so its
// workspaces and sessions show here next to the others (topology.md §0: a desktop joins, it never loses
// its local work). Right after the window pairs with a hub this runs on its own.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { MachineInfo, NodeHubLink } from '@bizzi/protocol';
import { useBizzi, useBizziContext, useStore } from '../app/context.tsx';
import { useAction } from '../app/hooks.ts';
import { takeJoinRequest } from '../lib/connection.ts';
import { hasLocalNode, withLocalNode } from '../lib/localNode.ts';
import { loadString, saveString } from '../lib/storage.ts';
import { Icon } from './icons.tsx';
import { Button, ErrorText } from './ui.tsx';

type Local = { machine: MachineInfo; link: NodeHubLink | null };

export function ThisComputerOnHub(): ReactNode {
  const store = useStore();
  const { target } = useBizziContext();
  const hubUrl = target.hub?.hubUrl ?? null;
  const dismissKey = `bizzi.joinDismissed.${hubUrl ?? ''}`;
  const [local, setLocal] = useState<Local | null>(null);
  const [dismissed, setDismissed] = useState(() => loadString(dismissKey) === '1');
  const onHub = useBizzi((s) => (local ? !!s.machines[local.machine.id] : false));
  const auto = useRef<boolean | null>(null);

  const join = useAction(async (l: Local) => {
    if (!hubUrl) return;
    const { code } = await store.createPairing('node', l.machine.name);
    const { link } = await withLocalNode((n) => n.request('hub.join', { hubUrl, code }));
    setLocal({ ...l, link });
    await store.loadMachines();
  });

  useEffect(() => {
    if (!hubUrl || target.mock || !hasLocalNode()) return;
    if (auto.current === null) auto.current = takeJoinRequest() === hubUrl;
    let cancelled = false;
    void withLocalNode(async (n) => ({ machine: n.machine, link: (await n.request('hub.status', {})).link }))
      .then((l) => {
        if (cancelled) return;
        setLocal(l);
        // Just paired this window with the hub: add this computer too, unless it's on a hub already.
        if (auto.current && !l.link) {
          auto.current = false;
          void join.run(l);
        }
      })
      // An older core without hub.status, or none answering: nothing to offer.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // Re-check only when the hub changes; join.run is only used for the one-off auto join.
  }, [hubUrl, target.mock]);

  if (!local || onHub) return null;
  // On another hub on purpose: leave it be. On this hub but not listed yet: it's connecting.
  if (local.link && !local.link.error) return null;
  if (dismissed && !join.busy && !join.error) return null;

  return (
    <div className="px-3 pb-2">
      <div className="rounded-md border border-accent/50 bg-accent/10 px-2.5 py-2 text-xs">
        <div className="flex items-start gap-1.5">
          <Icon name="machine" size={14} className="mt-px shrink-0 text-accent" />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{local.machine.name}</span> (this computer) isn't on this hub yet, so its workspaces don't show here. Add it to work on it from
            any device; it keeps working on its own too.
          </span>
        </div>
        <ErrorText error={join.error} className="mt-1" />
        <div className="mt-2 flex items-center justify-end gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={join.busy}
            onClick={() => {
              saveString(dismissKey, '1');
              setDismissed(true);
              join.reset();
            }}
          >
            Not now
          </Button>
          <Button size="sm" variant="primary" busy={join.busy} onClick={() => void join.run(local)}>
            Add this computer
          </Button>
        </div>
      </div>
    </div>
  );
}
