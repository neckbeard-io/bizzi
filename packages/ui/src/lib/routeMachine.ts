import { selectTargetMachineId } from '@bizzi/client';
import type { BizziState } from '@bizzi/client';
import type { Route } from './router.ts';

/**
 * The machine a page belongs to: a session's, a workspace's or a pipeline's machine, or the machine page's.
 * Pages that belong to no machine (inbox, settings, a fan-out across machines), and ones whose data isn't
 * loaded yet, fall back to the selected machine.
 */
export function routeMachineId(route: Route, s: BizziState): string | null {
  let id: string | undefined;
  switch (route.name) {
    case 'session':
      id = s.sessions[route.sessionId]?.machineId;
      break;
    case 'login':
      id = (s.loginSessions[route.sessionId] ?? s.sessions[route.sessionId])?.machineId;
      break;
    case 'ask':
      id = route.sessionId ? s.sessions[route.sessionId]?.machineId : undefined;
      break;
    case 'workspace':
      id = s.workspaces?.[route.workspaceId]?.machineId;
      break;
    case 'pipeline':
      id = s.pipelines[route.pipelineId]?.machineId;
      break;
    case 'machine':
      id = route.machineId;
      break;
    default:
      break;
  }
  return id ?? selectTargetMachineId(s);
}
