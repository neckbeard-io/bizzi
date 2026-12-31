// Checks the model and effort a session_start asks for against what the agent offers (`agents.models`),
// so a wrong name is refused with the valid ones instead of the agent quietly running its default.

import { BizziError, type AgentKind, type ModelOption } from '@bizzi/protocol';

/** How many names a refusal lists (OpenCode can offer hundreds). */
const MAX_LISTED = 60;

export interface ModelChoice {
  model?: string;
  effort?: string;
  /** The listed model it means; undefined when none was asked for or nothing could be checked. */
  row?: ModelOption;
}

const bare = (id: string): string => id.replace(/\[1m\]$/, '');

/** The listed model `name` means: its id, the full id an alias stands for, or either with Claude's `[1m]` suffix. */
export function listedModel(models: readonly ModelOption[], name: string): ModelOption | undefined {
  return (
    models.find((m) => m.id === name) ??
    models.find((m) => m.resolvesTo === name) ??
    models.find((m) => bare(m.id) === bare(name)) ??
    models.find((m) => m.resolvesTo !== undefined && bare(m.resolvesTo) === bare(name))
  );
}

/** Whether an agent that reports `reported` runs the model asked for. */
export function runsModel(asked: string, row: ModelOption | undefined, reported: string): boolean {
  return [asked, row?.id, row?.resolvesTo].some((x) => x !== undefined && bare(x) === bare(reported));
}

/**
 * The model and effort to start with. A model's name may carry its effort the way some agents list it
 * (`agy models` prints "gemini-4-carbon-high"; OpenCode writes "provider/model#high"): that is split in two.
 * Throws `bad_request` with the valid names for anything the agent doesn't offer. With no list to check
 * against (`models` empty), the request is returned as it is.
 */
export function resolveModelChoice(
  agent: AgentKind,
  models: readonly ModelOption[],
  agentEfforts: readonly string[] | null | undefined,
  req: { model?: string; effort?: string },
): ModelChoice {
  const out: ModelChoice = {};
  if (req.model) out.model = req.model;
  if (req.effort) out.effort = req.effort;
  const effortsOf = (m: ModelOption | undefined): readonly string[] | undefined => m?.efforts ?? agentEfforts ?? undefined;

  if (req.model && models.length > 0) {
    let row = listedModel(models, req.model);
    if (!row) {
      const split = splitEffort(models, req.model, (m) => [...(effortsOf(m) ?? []), ...(agentEfforts ?? [])]);
      if (!split) {
        const names = models.slice(0, MAX_LISTED).map((m) => m.id);
        const more = models.length - names.length;
        throw new BizziError('bad_request', `${agent} has no model "${req.model}"; nothing was started. Valid models: ${names.join(', ')}${more > 0 ? ` and ${more} more (agent_models lists them)` : ''}`, { models: names });
      }
      if (req.effort && req.effort !== split.effort) {
        throw new BizziError('bad_request', `model "${req.model}" names effort ${split.effort}, but effort is ${req.effort}; pass model "${split.row.id}" with the effort you want`);
      }
      row = split.row;
      out.model = row.id;
      out.effort = split.effort;
    }
    out.row = row;
  }

  if (out.effort) {
    const row = out.row ?? (req.model ? undefined : models.find((m) => m.isDefault));
    const allowed = effortsOf(row);
    if (allowed && !allowed.includes(out.effort)) {
      const who = row ? `${agent} model ${row.id}` : agent;
      throw new BizziError('bad_request', allowed.length ? `${who} has no effort "${out.effort}"; nothing was started. Valid levels: ${allowed.join(', ')}` : `${who} takes no effort level; nothing was started. Leave effort out`, {
        efforts: [...allowed],
      });
    }
  }
  return out;
}

/** "gemini-4-carbon-high" → that model's row and "high". The longest matching model id wins. */
function splitEffort(models: readonly ModelOption[], name: string, efforts: (m: ModelOption) => readonly string[]): { row: ModelOption; effort: string } | undefined {
  let best: { row: ModelOption; effort: string } | undefined;
  for (const row of models) {
    if (!name.startsWith(row.id) || !/^[-#]/.test(name.slice(row.id.length))) continue;
    const effort = name.slice(row.id.length + 1);
    if (efforts(row).includes(effort) && (!best || row.id.length > best.row.id.length)) best = { row, effort };
  }
  return best;
}
