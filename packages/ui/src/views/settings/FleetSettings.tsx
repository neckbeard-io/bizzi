import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { MACHINE_TRACKS } from '@bizzi/protocol';
import type { MachineInfo, MachineUpdatePrefs, MethodResult, UpdateMode, UpdateTrack } from '@bizzi/protocol';
import { useBizzi, useBizziContext, useStore } from '../../app/context.tsx';
import { navigate, useAction, useNow } from '../../app/hooks.ts';
import { SectionTitle } from '../../components/layout.tsx';
import { Badge, Button, Card, Empty, ErrorText, Select, Spinner, cx } from '../../components/ui.tsx';
import { machinePresence } from '../../lib/format.ts';
import { MODE_HINT, MODE_LABEL, TRACK_HINT, TRACK_LABEL, fleetKind, fleetMachines, fleetStatus, runningVersion, shortCommit, trackTargets, updatePrefs, waitingUpdates, type FleetState } from '../../lib/fleet.ts';

type Tone = 'ok' | 'warn' | 'info' | 'accent' | 'neutral';
const STATE_TONE: Record<FleetState, Tone> = { current: 'ok', behind: 'warn', ahead: 'info', pinned: 'accent', unknown: 'neutral' };
const SOURCE_LABEL: Record<string, string> = { ci: 'release', fast: 'fast build', local: 'local build', unknown: 'unknown source' };

/**
 * Every machine on the hub and what it runs (docs/fleet-updates.md §8.1): version, commit, source, update
 * track and mode, and whether it is behind its track. Updating from here (Update all, Pin, Roll back) comes
 * with hub-delivered updates; the row keeps room for those buttons.
 */
export function FleetSettings(): ReactNode {
  const store = useStore();
  const machinesById = useBizzi((s) => s.machines);
  const hubMachine = useBizzi((s) => (s.role === 'hub' ? s.machine : null));
  const [updates, setUpdates] = useState<MethodResult<'updates.list'> | null | undefined>(undefined);
  const { client } = useBizziContext();
  const load = useCallback(async () => setUpdates(await store.listUpdates()), [store]);
  const reload = useAction(load);
  useEffect(() => {
    void load();
    return client.onEvent((ev) => {
      if (ev.type === 'rollout.updated' || ev.type === 'updates.changed') void load();
    });
  }, [load, client]);
  const waiting = useMemo(() => waitingUpdates(updates?.rollouts ?? []), [updates]);

  const machines = useMemo(() => fleetMachines(machinesById, hubMachine), [machinesById, hubMachine]);
  const { targets, fromHub } = useMemo(() => trackTargets(machines, updates?.targets ?? null), [machines, updates]);
  const fastBuilds = updates?.builds.some((b) => b.source === 'fast') ?? false;
  const behind = machines.filter((m) => fleetStatus(m, targets).state === 'behind').length;

  return (
    <>
      <SectionTitle
        actions={
          <Button size="sm" variant="ghost" icon="refresh" busy={reload.busy} onClick={() => void reload.run()}>
            Refresh
          </Button>
        }
      >
        Fleet
      </SectionTitle>
      <p className="mb-3 text-xs text-muted">
        {updates === undefined ? (
          <Spinner size={12} />
        ) : (
          <>
            {behind === 0 ? '✓ Every machine is on its track.' : `⚠ ${behind} ${behind === 1 ? 'machine is' : 'machines are'} behind.`}{' '}
            {fromHub
              ? 'Targets come from the hub.'
              : 'Targets are the newest release each track has on this fleet (this hub does not hand out updates yet).'}{' '}
            {(['stable', 'dev', 'dev-fast'] as const)
              .filter((t) => targets[t] && (t !== 'dev-fast' || fastBuilds) && !(t === 'dev-fast' && targets[t] === targets.dev))
              .map((t) => `${TRACK_LABEL[t]}: ${targets[t]}`)
              .join(' · ')}
          </>
        )}
      </p>
      <ErrorText error={reload.error} />
      {machines.length === 0 ? (
        <Empty icon="machine" title="No machines" />
      ) : (
        <Card className="divide-y divide-border">
          {machines.map((m) => (
            <FleetRow key={m.id} machine={m} targets={targets} isHub={m.id === hubMachine?.id} waiting={waiting.get(m.id)} onApproved={load} />
          ))}
        </Card>
      )}
    </>
  );
}

function FleetRow(props: { machine: MachineInfo; targets: Partial<Record<UpdateTrack, string>>; isHub: boolean; waiting: string | undefined; onApproved: () => Promise<void> }): ReactNode {
  const { machine: m, isHub, waiting } = props;
  const store = useStore();
  const approve = useAction(async () => {
    if (!waiting) return;
    await store.approveUpdate(m.id, waiting);
    await props.onApproved();
  });
  const now = useNow(60_000);
  const status = fleetStatus(m, props.targets);
  const build = m.build;
  const commit = shortCommit(build?.commit);
  const platform = build?.platform ?? `${m.os}-${m.arch}`;
  return (
    <div className="grid gap-x-4 gap-y-2 p-3 text-sm lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_16rem_18rem] lg:items-center">
      <div className="min-w-0">
        <button type="button" className="block max-w-full truncate text-left font-medium hover:underline" title={m.name} onClick={() => !isHub && navigate({ name: 'machine', machineId: m.id })} disabled={isHub}>
          {m.name}
        </button>
        <div className="truncate text-xs text-muted" title={`${fleetKind(m)} · ${platform}`}>
          {fleetKind(m)} · {platform}
        </div>
        <div className={cx('truncate text-xs', m.online ? 'font-semibold text-ok' : 'text-muted')}>
          {m.online ? '●' : '○'} {machinePresence(m, now)}
        </div>
      </div>
      <div className="min-w-0">
        <div className="truncate font-mono text-xs" title={runningVersion(m)}>
          {runningVersion(m)}
        </div>
        <div className="truncate text-xs text-muted" title={build?.commit ?? undefined}>
          {build ? (SOURCE_LABEL[build.source ?? 'unknown'] ?? build.source) : 'build not reported'}
          {commit ? <span className="font-mono"> · {commit}</span> : null}
        </div>
      </div>
      {isHub ? (
        <div className="text-xs text-muted" title="The hub updates itself last, once hub-delivered updates arrive.">
          Hub: updated by hand for now
        </div>
      ) : (
        <UpdateControls machine={m} compact />
      )}
      <div className="flex flex-wrap items-center gap-2 lg:justify-end">
        <Badge tone={STATE_TONE[status.state]} title={status.hint} className={status.state === 'behind' ? 'font-semibold' : undefined}>
          {status.label}
          {status.state === 'behind' && status.target ? <span className="font-mono">→ {status.target}</span> : null}
        </Badge>
        {waiting ? (
          <Button size="sm" variant="primary" icon="download" busy={approve.busy} onClick={() => void approve.run()} title={`Waiting for your go-ahead to update to ${waiting}`}>
            Update now
          </Button>
        ) : null}
      </div>
      <ErrorText error={approve.error} className="text-xs lg:col-span-4" />
    </div>
  );
}

/**
 * Track (Stable or Dev) and when to update (Ask first, Fast, Pinned): `machine.set { update }`, on the Fleet page
 * and each machine's page. Fast on Dev also takes the fast builds of every merge.
 */
export function UpdateControls(props: { machine: MachineInfo; compact?: boolean }): ReactNode {
  const { machine: m } = props;
  const store = useStore();
  const set = useAction((patch: Partial<MachineUpdatePrefs>) => store.setMachine({ machineId: m.id, update: patch }));
  const prefs = updatePrefs(m);
  const disabled = !m.online || set.busy;
  const tracks: readonly UpdateTrack[] = MACHINE_TRACKS;
  const offline = m.online ? undefined : 'Available when the machine is online.';
  return (
    <div className="min-w-0">
      <div className={cx('flex gap-2', !props.compact && 'flex-wrap')}>
        <label className="min-w-0 flex-1">
          {props.compact ? <span className="sr-only">Update track</span> : <span className="mb-1 block text-xs text-muted">Update track</span>}
          <Select value={prefs.track} disabled={disabled} title={offline ?? TRACK_HINT[prefs.track]} onChange={(e) => void set.run({ track: e.target.value as UpdateTrack })}>
            {tracks.map((t) => (
              <option key={t} value={t}>
                {TRACK_LABEL[t]}
              </option>
            ))}
          </Select>
        </label>
        <label className="min-w-0 flex-1">
          {props.compact ? <span className="sr-only">When to update</span> : <span className="mb-1 block text-xs text-muted">When to update</span>}
          <Select value={prefs.mode} disabled={disabled} title={offline ?? MODE_HINT[prefs.mode]} onChange={(e) => void set.run({ mode: e.target.value as UpdateMode })}>
            {(Object.keys(MODE_LABEL) as UpdateMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {MODE_LABEL[mode]}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {!props.compact ? <p className="mt-2 text-xs text-muted">{offline ?? `${TRACK_HINT[prefs.track]} ${MODE_HINT[prefs.mode]}`}</p> : null}
      <ErrorText error={set.error} className="mt-1 text-xs" />
    </div>
  );
}
