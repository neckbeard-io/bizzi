// The Fleet page's logic (docs/fleet-updates.md §8.1): what each machine runs, and whether it is behind its
// update track's target. Pure, so it is testable without React.

import { DEFAULT_UPDATE_PREFS, effectiveTrack, normalizeUpdatePrefs } from '@bizzi/protocol';
import type { MachineInfo, MachineUpdatePrefs, RolloutInfo, UpdateMode, UpdateTrack } from '@bizzi/protocol';

export const TRACK_LABEL: Record<UpdateTrack, string> = { stable: 'Stable', dev: 'Dev', 'dev-fast': 'Fast builds' };
export const TRACK_HINT: Record<UpdateTrack, string> = {
  stable: 'Stable releases.',
  dev: 'Every dev release, about 10 minutes after a change is merged.',
  'dev-fast': 'Every merged change within seconds; the app itself follows with the dev release.',
};
export const MODE_LABEL: Record<UpdateMode, string> = { ask: 'Ask first', now: 'Fast', pinned: 'Pinned' };
export const MODE_HINT: Record<UpdateMode, string> = {
  ask: 'An update pill shows when one is ready; bizzi restarts when you click Update now.',
  now: 'Restarts onto each update as soon as no turn is running, without asking. On Dev that includes every merged change within seconds.',
  pinned: 'Stays on the version it runs.',
};

/** A machine's prefs as it means them: a `dev-fast` track from an older client reads as dev + Fast. */
export function updatePrefs(m: Pick<MachineInfo, 'update'>): MachineUpdatePrefs {
  return normalizeUpdatePrefs(m.update ?? DEFAULT_UPDATE_PREFS);
}

/** The track whose target a machine follows: dev + Fast follows the fast builds. */
export function followedTrack(m: Pick<MachineInfo, 'update'>, targets: Partial<Record<UpdateTrack, string>>): UpdateTrack {
  const t = effectiveTrack(m.update);
  return t === 'dev-fast' && !targets['dev-fast'] ? 'dev' : t;
}

/** The kind of install: desktop, host, container, or hub. */
export function fleetKind(m: Pick<MachineInfo, 'install' | 'container' | 'roles'>): string {
  if (m.roles.includes('hub') && !m.roles.includes('node')) return 'hub';
  return m.install ?? (m.container ? 'container' : 'unknown');
}

export function shortCommit(commit: string | undefined): string | undefined {
  return commit ? commit.slice(0, 7) : undefined;
}

/** The version a machine runs: its build's, else what older nodes report. */
export function runningVersion(m: Pick<MachineInfo, 'build' | 'bizziVersion'>): string {
  return m.build?.version ?? m.bizziVersion;
}

interface Parsed {
  core: number[];
  pre: (number | string)[];
}

function parse(v: string): Parsed {
  const [main = '', ...rest] = v.replace(/^v/, '').split('+')[0]!.split('-');
  const pre = rest.join('-');
  return {
    core: main.split('.').map((n) => Number.parseInt(n, 10) || 0),
    pre: pre ? pre.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  };
}

/** Semver order: 0.2.1-dev.7 < 0.2.1-dev.10 < 0.2.1-local.2026… < 0.2.1. Negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length, 3); i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === 'number' && typeof q === 'number') return p < q ? -1 : 1;
    if (typeof p === 'number') return -1;
    if (typeof q === 'number') return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Can `version` be a target of `track`? Stable: releases only. Dev: dev builds and releases. Fast: also fast builds. Never local ones. */
export function versionFitsTrack(version: string, track: UpdateTrack): boolean {
  const pre = parse(version).pre;
  if (pre.length === 0) return true;
  if (pre[0] === 'dev') return track !== 'stable';
  if (pre[0] === 'fast') return track === 'dev-fast';
  return false;
}

/**
 * Each track's target: the hub's (`updates.list`) when it answers, else the newest version on the fleet that
 * fits the track (a CI build some machine already runs). `fromHub` says which.
 */
export function trackTargets(machines: readonly MachineInfo[], hubTargets: Record<string, string> | null): { targets: Partial<Record<UpdateTrack, string>>; fromHub: boolean } {
  if (hubTargets) {
    const targets: Partial<Record<UpdateTrack, string>> = {};
    for (const t of ['stable', 'dev', 'dev-fast'] as const) if (hubTargets[t]) targets[t] = hubTargets[t];
    return { targets, fromHub: true };
  }
  const targets: Partial<Record<UpdateTrack, string>> = {};
  for (const m of machines) {
    if (!m.build) continue;
    const v = m.build.version;
    const family = effectiveTrack(m.update) === 'stable' ? 'stable' : 'dev';
    // A machine's version counts for its own track (dev and its fast builds are one family); a stable release
    // counts for every track.
    for (const t of ['stable', 'dev', 'dev-fast'] as const) {
      if (!versionFitsTrack(v, t)) continue;
      if (parse(v).pre.length > 0 && (t === 'stable' ? 'stable' : 'dev') !== family) continue;
      const cur = targets[t];
      if (!cur || compareVersions(v, cur) > 0) targets[t] = v;
    }
  }
  return { targets, fromHub: false };
}

export type FleetState = 'current' | 'behind' | 'ahead' | 'pinned' | 'unknown';

export interface FleetStatus {
  state: FleetState;
  /** The track's target, when there is one. */
  target?: string;
  /** Text with a symbol (never color alone). */
  label: string;
  hint: string;
}

export function fleetStatus(m: MachineInfo, targets: Partial<Record<UpdateTrack, string>>): FleetStatus {
  const prefs = { ...updatePrefs(m), track: followedTrack(m, targets) };
  const target = targets[prefs.track];
  const version = runningVersion(m);
  if (prefs.mode === 'pinned') {
    const on = prefs.pinnedVersion ?? version;
    return { state: 'pinned', ...(target ? { target } : {}), label: `📌 Pinned`, hint: `Stays on ${on}${target && target !== on ? ` (${TRACK_LABEL[prefs.track]} is at ${target})` : ''}.` };
  }
  if (!m.build) return { state: 'unknown', ...(target ? { target } : {}), label: '? Unknown', hint: 'This machine runs a version that does not report its build yet.' };
  if (!target) return { state: 'unknown', label: '? No target', hint: `No ${TRACK_LABEL[prefs.track]} build known yet.` };
  const cmp = compareVersions(version, target);
  if (version === target || cmp === 0) return { state: 'current', target, label: '✓ Up to date', hint: `On ${TRACK_LABEL[prefs.track]}'s ${target}.` };
  if (cmp < 0) return { state: 'behind', target, label: `↓ Behind`, hint: `${TRACK_LABEL[prefs.track]} is at ${target}; this machine runs ${version}.` };
  return { state: 'ahead', target, label: `↑ Ahead`, hint: `Runs ${version}, newer than ${TRACK_LABEL[prefs.track]}'s ${target}${m.build.source === 'local' ? ' (a local build)' : ''}.` };
}

/** The Fleet page's rows: the hub first, then machines by name. The hub's own machine comes from hello. */
export function fleetMachines(machines: Readonly<Record<string, MachineInfo>>, hubMachine: MachineInfo | null): MachineInfo[] {
  const list = Object.values(machines).sort((a, b) => a.name.localeCompare(b.name));
  if (hubMachine && !machines[hubMachine.id]) list.unshift({ ...hubMachine, online: true });
  return list;
}

/** Machines waiting for a go-ahead (mode "Ask first"): machine id → the version on offer, from running rollouts. */
export function waitingUpdates(rollouts: readonly RolloutInfo[]): Map<string, string> {
  const out = new Map<string, string>();
  // Newest rollout first, so a machine waiting on two (a superseded one never ends as waiting) gets the latest.
  for (const r of [...rollouts].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
    if (r.state !== 'running' && r.state !== 'paused') continue;
    for (const e of r.machines) if (e.stage === 'waiting' && !out.has(e.machineId)) out.set(e.machineId, r.version);
  }
  return out;
}
