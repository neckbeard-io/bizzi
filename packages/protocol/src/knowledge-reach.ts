// Which machines a knowledge item belongs on (knowledge.md §9.6). Shared by the hub, which pushes each
// machine only what belongs there, and the node, which drops anything else it still holds.

import type { KnowledgeRecord, UserPrefs } from './model.ts';

/**
 * Tag that shares a global item with every machine while knowledge isolation is on. Only the user sets it
 * (the knowledge editor); agent writes can neither add nor remove it.
 */
export const KNOWLEDGE_ALL_MACHINES_TAG = 'bizzi:all-machines';

/** Tags bizzi reserves for itself (`bizzi:…`): never written or removed by agents. */
export function isReservedKnowledgeTag(tag: string): boolean {
  return tag.startsWith('bizzi:');
}

/**
 * The machines whose global and project knowledge `machineId` takes: itself and the machines in its group.
 * `undefined` when isolation is off (every machine takes everything).
 */
export function knowledgeReach(prefs: Pick<UserPrefs, 'knowledgeIsolation' | 'machineGroups'>, machineId: string): string[] | undefined {
  if (prefs.knowledgeIsolation === false) return undefined;
  const group = prefs.machineGroups?.find((g) => g.machineIds.includes(machineId));
  return group ? [...new Set([machineId, ...group.machineIds])] : [machineId];
}

type ReachRecord = Pick<KnowledgeRecord, 'scope' | 'source' | 'tags'>;

/** The machine an item belongs to: the one a machine-scoped item names, else the one that wrote it. */
export function knowledgeHome(item: ReachRecord): string {
  return item.scope.level === 'machine' && item.scope.machineId ? item.scope.machineId : item.source.machineId;
}

/**
 * Does `item` belong on `machineId`, given its reach (`knowledgeReach`)? A machine always keeps what it
 * wrote. Tag items are the user's and go to every machine (they apply by tag); global items the user
 * shared with every machine go everywhere. Machine, workspace and session items stay on their machine;
 * global and project items reach the machines in their machine's group.
 */
export function knowledgeBelongsOn(item: ReachRecord, machineId: string, reach: readonly string[] | undefined): boolean {
  if (reach === undefined) return true;
  if (item.source.machineId === machineId) return true;
  const level = item.scope.level;
  if (level === 'tag') return true;
  if (level === 'global' && item.tags.includes(KNOWLEDGE_ALL_MACHINES_TAG)) return true;
  const home = knowledgeHome(item);
  if (level === 'global' || level === 'project') return reach.includes(home);
  return home === machineId;
}
