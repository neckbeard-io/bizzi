import { selectMachineOnline, selectTargetMachineId } from '@bizzi/client';
import type { MachineInfo } from '@bizzi/protocol';
import { useBizzi } from './context.tsx';
import { useLasting } from './hooks.ts';

/** The machine machine-targeted actions go to (the selected one). */
export function useTargetMachineId(): string | null {
  return useBizzi(selectTargetMachineId);
}

export function useMachine(machineId: string | null | undefined): MachineInfo | null {
  return useBizzi((s) => (machineId ? (s.machines[machineId] ?? (s.machine?.id === machineId ? s.machine : null)) : null));
}

/** Whether requests to the machine can reach it now (connected, and the node is online behind the hub). */
export function useMachineOnline(machineId: string | null | undefined): boolean {
  return useBizzi((s) => selectMachineOnline(s, machineId));
}

/** A machine that restarts (an update) is back within this; only one gone for longer is called offline. */
const RESTART_GRACE_MS = 8_000;

/**
 * Whether to show that the machine is offline, in a banner that pushes the page down: the hub says so, and it's
 * been gone longer than a restart takes. Unlike `!useMachineOnline`, which goes by what requests can reach now,
 * it doesn't change when this window loses its own connection (the shell shows that, over the page).
 */
export function useMachineGone(machineId: string | null | undefined): boolean {
  const machine = useMachine(machineId);
  const online = useMachineOnline(machineId);
  const connected = useBizzi((s) => s.connection.state === 'open');
  // Until the server has answered once, every cached machine reads as offline.
  const loaded = useBizzi((s) => s.sessionsLoaded);
  const offline = !!machineId && loaded && (machine ? !machine.online : connected && !online);
  const lasted = useLasting(offline, RESTART_GRACE_MS);
  const seen = machine?.lastSeenAt ? Date.parse(machine.lastSeenAt) : NaN;
  return offline && (lasted || Date.now() - seen > RESTART_GRACE_MS);
}

export function useIsHub(): boolean {
  return useBizzi((s) => s.role === 'hub');
}

/**
 * Whether headers should name the machine (spec §11.1 identity): when there's more than one, or when the
 * user gave this one a color or tags.
 */
export function useShowMachine(machine: MachineInfo | null): boolean {
  const several = useBizzi((s) => s.role === 'hub' && Object.keys(s.machines).length > 1);
  return machine !== null && (several || machine.color !== undefined || machine.tags.length > 0);
}
