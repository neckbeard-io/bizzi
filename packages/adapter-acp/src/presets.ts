// Which agents bizzi drives over ACP, and what each one needs beyond the protocol.

import { NO_CAPABILITIES, type AgentCapabilities, type AgentKind } from '@bizzi/protocol';

export interface AcpAgentPreset {
  agent: AgentKind;
  /** Name in logs and errors, e.g. `agy acp`. */
  label: string;
  /** Executable looked up on PATH (and in `extraDirs`). */
  binaryName: string;
  extraDirs?: string[];
  /** Arguments that start the agent's ACP server over stdio. */
  acpArgs: string[];
  versionArgs: string[];
  /** Capabilities on top of the ACP baseline (`ACP_BASE_CAPABILITIES`). */
  capabilities: Partial<AgentCapabilities>;
  /**
   * Where the agent takes text appended to its system prompt, when it doesn't advertise ACP's own
   * `sessionCapabilities.systemPrompt`: a `_meta` path on `session/new` / `session/resume`.
   * agy advertises `_meta.antigravity.systemPrompt.append` and reads the text from the same path.
   */
  systemPromptMeta?: string[];
  /**
   * The agent takes HTTP MCP servers in `session/new` without advertising
   * `mcpCapabilities.http` (agy 1.5.20 does; checked live with a header-authenticated server).
   */
  httpMcp?: boolean;
  /** Probe notes. */
  notes?: string[];
}

/** What every ACP agent gets from bizzi's ACP client, before a preset adds to it. */
export const ACP_BASE_CAPABILITIES: AgentCapabilities = {
  ...NO_CAPABILITIES,
  modes: ['structured'],
  streaming: 'token',
  interrupt: true,
  resume: true,
  resumeAfterNodeRestart: true,
  approvals: 'per-tool',
  models: 'dynamic',
  setModelMidSession: true,
  mcpInjection: 'launch',
  instructionInjection: 'system-append',
  usage: 'tokens',
  questions: true,
  context: true,
};

/** agy's modes (`session/new` → `modes.availableModes`, agy 1.5.20). */
export const AGY_PERMISSION_MODES = ['default', 'accept-edits', 'auto', 'plan'];
/** agy's thinking levels (`thought_level` config option, agy 1.5.20). */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/** Antigravity CLI: `agy acp` (agy ≥ 1.5.0; bizzi needs the fixes up to 1.5.15). */
export function agyPreset(): AcpAgentPreset {
  return {
    agent: 'agy',
    label: 'agy acp',
    binaryName: 'agy',
    acpArgs: ['acp'],
    versionArgs: ['--version'],
    systemPromptMeta: ['antigravity', 'systemPrompt', 'append'],
    httpMcp: true,
    capabilities: {
      // Sending another prompt during a turn steers it: agy ends the earlier prompt and carries on
      // with the new input (agy 1.5.0 changelog; checked live on 1.5.20).
      steer: true,
      permissionModes: AGY_PERMISSION_MODES,
      effort: AGY_EFFORTS,
      planMode: true,
      todos: true,
      slashCommands: true,
      skills: true,
      images: true,
    },
    notes: ['structured mode over ACP (`agy acp`); terminal mode runs the agy TUI'],
  };
}
