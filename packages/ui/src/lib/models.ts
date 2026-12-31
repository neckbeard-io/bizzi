// Model names. A session reports the full id it runs ("claude-opus-5-5") while the agent's list offers
// aliases ("opus"), so every place that shows a model goes through here and says "Opus 5.5".
import type { ModelOption } from '@bizzi/protocol';

/** The listed model `id` means: the row with that id, else the alias that stands for it. */
export function findModel(models: readonly ModelOption[] | undefined, id: string): ModelOption | undefined {
  return models?.find((m) => m.id === id) ?? models?.find((m) => m.id !== 'default' && m.resolvesTo === id);
}

/** A full Claude id as Claude Code names it: "claude-opus-5-5" → "Opus 5.5". Any other id is kept. */
function readableId(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  const family = m[1]!;
  return `${family[0]!.toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4] ? ' (1M context)' : ''}`;
}

/** What to call a model: the agent's own name for it, else a readable form of the id. */
export function modelName(models: readonly ModelOption[] | undefined, id: string): string {
  const m = findModel(models, id);
  // "Opus" alone doesn't say which one runs (older nodes list it that way).
  if (m?.resolvesTo && !/\d/.test(m.label ?? '')) return readableId(m.resolvesTo);
  return m?.label ?? readableId(id);
}

/** Effort levels to offer for a model: the model's own when the agent says (none for a model without effort), else the agent's. */
export function effortsFor(models: readonly ModelOption[] | undefined, model: string, agentEfforts: readonly string[] | undefined): readonly string[] {
  const m = model ? findModel(models, model) : models?.find((x) => x.isDefault);
  return m?.efforts ?? agentEfforts ?? [];
}

/**
 * The model the agent's default row stands for ("default" in Claude Code, `isDefault` elsewhere), for the
 * first option's label. Claude Code's row describes it as "Opus 5.5 · Best for everyday, complex tasks":
 * only the name is kept.
 */
export function defaultModelHint(models: readonly ModelOption[] | undefined): string | undefined {
  const d = models?.find((m) => m.isDefault);
  if (!d) return undefined;
  if (d.resolvesTo) return modelName(models, d.resolvesTo);
  if (d.id === 'default') return d.description?.split(' · ')[0]?.trim() || undefined;
  return d.label ?? d.id;
}
