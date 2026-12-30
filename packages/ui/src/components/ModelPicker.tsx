// The model dropdown: the agent's own list (`agents.models`, loaded once per machine and agent),
// with "Agent default" first and "Other…" for an id the list doesn't have.
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { modelsKey } from '@bizzi/client';
import type { AgentKind, ModelOption } from '@bizzi/protocol';
import { useBizzi, useStore } from '../app/context.tsx';
import { defaultModelHint, effortsFor, findModel, modelName } from '../lib/models.ts';
import { ChipSelect, IconButton, Input, Select, Spinner, cx } from './ui.tsx';

const OTHER = '\u0000other';

/**
 * The agent's models on a machine; loads them on first use and checks for new ones each time a view
 * that shows them opens. `undefined` while loading.
 */
export function useAgentModels(machineId: string | null | undefined, agent: AgentKind | '' | undefined): {
  models: readonly ModelOption[] | undefined;
  loading: boolean;
  refresh: () => void;
} {
  const store = useStore();
  const key = agent ? modelsKey(machineId, agent) : '';
  const models = useBizzi((s) => (key ? s.models[key] : undefined));
  const [loading, setLoading] = useState(false);
  const load = (refresh: boolean): void => {
    if (!agent) return;
    setLoading(true);
    void store.loadModels(machineId, agent, refresh).finally(() => setLoading(false));
  };
  useEffect(() => {
    if (!agent) return;
    if (models === undefined) {
      if (!loading) load(false);
    } else void store.freshenModels(machineId, agent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { models, loading: loading || (!!key && models === undefined), refresh: () => load(true) };
}

/** The effort levels a session can switch to: those of the model it runs. */
export function useSessionEfforts(sessionId: string | undefined): readonly string[] {
  const session = useBizzi((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const agentEfforts = useBizzi((s) => (sessionId ? s.capabilities[sessionId]?.effort : undefined));
  const some = session?.mode === 'structured' && !!agentEfforts?.length;
  const { models } = useAgentModels(session?.machineId, some ? session.agent : '');
  const model = session?.model ?? '';
  return useMemo(() => (some ? effortsFor(models, model, agentEfforts) : []), [some, models, model, agentEfforts]);
}

/** A model's name as the picker shows it, with the exact id on hover. */
export function ModelName(props: { machineId: string | null | undefined; agent: AgentKind; model: string }): ReactNode {
  const models = useBizzi((s) => s.models[modelsKey(props.machineId, props.agent)]);
  return <span title={props.model}>{modelName(models, props.model)}</span>;
}

/** Models to list as choices: the agent's alias for "no model" is the first option already. */
function choices(models: readonly ModelOption[]): readonly ModelOption[] {
  return models.filter((m) => m.id !== 'default');
}

export function modelLabel(m: ModelOption): string {
  return m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
}

export function ModelPicker(props: {
  machineId: string | null | undefined;
  agent: AgentKind;
  value: string;
  onChange: (model: string) => void;
  /**
   * When set, the choice is applied here (mid-session): at once for a picked option, on blur or Enter
   * for typed text. `onChange` then only tracks the draft.
   */
  onCommit?: (model: string) => void;
  /** The capability's fixed list, used when the agent can't list its models. */
  fixed?: readonly string[];
  size?: 'sm' | 'md';
  /** A text chip without the reload button, for toolbars such as the message box's. */
  bare?: boolean;
  /** Text of the "no model" option. */
  defaultLabel?: string;
  className?: string;
}): ReactNode {
  const { models: listed, loading, refresh } = useAgentModels(props.machineId, props.agent);
  const models: readonly ModelOption[] = listed && listed.length > 0 ? listed : (props.fixed ?? []).map((id) => ({ id }));
  const list = choices(models);
  // A running session reports the full id; select the alias row that stands for it.
  const current = props.value === '' ? undefined : findModel(list, props.value);
  const selected = current?.id ?? props.value;
  const [typing, setTyping] = useState(false);
  const free = typing || (!loading && list.length === 0);
  const sm = props.size === 'sm' || !!props.bare;
  const bare = !!props.bare;
  const hint = defaultModelHint(listed);
  const defaultText = `${props.defaultLabel ?? 'Agent default'}${hint ? ` · ${hint}` : ''}`;

  const refreshButton = (
    <IconButton
      icon="refresh"
      label="Reload the model list"
      size={sm ? 13 : 15}
      className={sm ? 'h-7 w-7' : 'h-9 w-9'}
      disabled={loading}
      onClick={() => refresh()}
    />
  );

  if (free) {
    return (
      <div className={cx('flex items-center gap-1', props.className)}>
        <Input
          className={sm ? 'h-7 text-xs' : undefined}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          onBlur={(e) => props.onCommit?.(e.target.value.trim())}
          onKeyDown={(e) => {
            if (props.onCommit && e.key === 'Enter') {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder={loading ? 'Loading models…' : defaultText}
          spellCheck={false}
          autoCapitalize="off"
          list={list.length > 0 ? `models-${props.agent}` : undefined}
          autoFocus={typing}
        />
        {list.length > 0 ? (
          <>
            <datalist id={`models-${props.agent}`}>
              {list.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label ?? m.id}
                </option>
              ))}
            </datalist>
            <IconButton
              icon="x"
              label="Pick from the list"
              size={sm ? 13 : 15}
              className={sm ? 'h-7 w-7' : 'h-9 w-9'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setTyping(false);
                if (!list.some((m) => m.id === props.value)) {
                  props.onChange('');
                  props.onCommit?.('');
                }
              }}
            />
          </>
        ) : loading ? (
          <Spinner size={sm ? 12 : 14} className="text-muted" />
        ) : bare ? null : (
          refreshButton
        )}
      </div>
    );
  }

  const options = (
    <>
      <option value="">{defaultText}</option>
      {props.value !== '' && !current ? <option value={props.value}>{modelName(undefined, props.value)}</option> : null}
      {list.map((m) => (
        <option key={m.id} value={m.id} title={m.description}>
          {modelLabel(m)}
        </option>
      ))}
      <option value={OTHER}>Other…</option>
    </>
  );
  const onSelect = (value: string): void => {
    if (value === OTHER) return setTyping(true);
    props.onChange(value);
    props.onCommit?.(value);
  };

  if (bare) {
    const shown = props.value === '' ? (hint ?? props.defaultLabel ?? 'default') : modelName(list, props.value);
    return (
      <div className={cx('flex min-w-0 items-center gap-1', props.className)}>
        <ChipSelect display={shown} title={`Model: ${props.value || defaultText}`} aria-label="Model" value={selected} onChange={(e) => onSelect(e.target.value)}>
          {options}
        </ChipSelect>
        {loading ? <Spinner size={12} className="text-muted" /> : null}
      </div>
    );
  }

  return (
    <div className={cx('flex items-center gap-1', props.className)}>
      <Select className={sm ? 'h-7 py-0 text-xs' : undefined} value={selected} onChange={(e) => onSelect(e.target.value)}>
        {options}
      </Select>
      {loading ? <Spinner size={sm ? 12 : 14} className="text-muted" /> : refreshButton}
    </div>
  );
}
