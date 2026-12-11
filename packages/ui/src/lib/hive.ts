// The hive (spec §12.6): the one session per workspace you send every request to, which hands them to
// helpers. Pure helpers shared by the new session form, ⌘J, closing and the sidebar.
import type { AgentListing, AgentProfile, MethodParams, SessionInfo } from '@bizzi/protocol';

/** The workspace's hive that isn't ended, if any. */
export function findHive(sessions: Readonly<Record<string, SessionInfo>>, workspaceId: string): SessionInfo | undefined {
  for (const s of Object.values(sessions)) {
    if (s.role === 'hive' && s.workspaceId === workspaceId && s.status !== 'ended') return s;
  }
  return undefined;
}

/** Helpers of `parentId` that would stop with it: child scope and still live. */
export function liveChildHelpers(sessions: Readonly<Record<string, SessionInfo>>, parentId: string): SessionInfo[] {
  return Object.values(sessions).filter((s) => s.spawnedBy === parentId && (s.scope ?? 'child') === 'child' && s.status !== 'ended' && s.status !== 'failed');
}

/**
 * session.create params for a hive started without the form (⌘J): the hive's own model and effort come
 * from the workspace's hive settings on the node; its helpers get your profile's model and effort, and the
 * hive runs in your profile's permission mode, since a helper's mode is capped at its parent's.
 */
export function hiveSessionParams(workspaceId: string, listing: AgentListing, profile: AgentProfile): MethodParams<'session.create'> {
  const caps = listing.capabilities;
  const params: MethodParams<'session.create'> = { workspaceId, agent: listing.agent, mode: 'structured', role: 'hive', title: 'Hive' };
  if (profile.permissionMode && (!caps || caps.permissionModes.includes(profile.permissionMode))) params.permissionMode = profile.permissionMode;
  const hive: NonNullable<MethodParams<'session.create'>['hive']> = {};
  if (profile.model?.trim()) hive.helperModel = profile.model.trim();
  if (profile.effort) hive.helperEffort = profile.effort;
  if (hive.helperModel || hive.helperEffort) params.hive = hive;
  return params;
}

/** The sessions you closed with ⌘W, newest last, for ⇧⌘T. */
export const CLOSED_MAX = 20;

export function pushClosed(list: readonly string[], id: string): string[] {
  return [...list.filter((x) => x !== id), id].slice(-CLOSED_MAX);
}

/**
 * The session ⇧⌘T reopens: the newest closed one that still exists and is still ended (others were reopened
 * or deleted since), with the list left after taking it.
 */
export function takeClosed(list: readonly string[], sessions: Readonly<Record<string, SessionInfo>>): { id?: string; rest: string[] } {
  const rest = [...list];
  while (rest.length > 0) {
    const id = rest.pop()!;
    if (sessions[id]?.status === 'ended') return { id, rest };
  }
  return { rest };
}
