import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { KnowledgeScopeLevel, MachineGroup, KnowledgeSettings as Settings } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { Icon } from '../../components/icons.tsx';
import { SectionTitle } from '../../components/layout.tsx';
import { Button, Card, Checkbox, ErrorText, IconButton, Input, Select, Spinner, cx } from '../../components/ui.tsx';
import { AGENT_SCOPE_LEVELS, PRESETS, SCOPE_HELP } from '../../lib/knowledge.ts';

/** The on/off switches (every machine, this machine), the acceptance preset (what goes live vs. waits for an OK) and the default scope for agent writes. */
export function KnowledgeSettings(): ReactNode {
  const store = useStore();
  const settings = useBizzi((s) => s.knowledgeSettings);
  const open = useBizzi((s) => s.connection.state === 'open');
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const save = useAction(async (patch: Partial<Settings>) => {
    await store.setKnowledgeSettings(patch);
    setSaved(true);
  });
  // null: an older server without prefs, so there's no everywhere switch to show.
  const prefs = useBizzi((s) => s.prefs);
  const saveEverywhere = useAction(async (on: boolean) => {
    await store.savePrefs({ sessionExtras: on });
  });

  useEffect(() => {
    if (settings || !open) return;
    setLoadError(null);
    store.loadKnowledgeSettings().catch((e: unknown) => setLoadError(e));
  }, [store, settings, open]);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 1500);
    return () => clearTimeout(t);
  }, [saved]);

  if (!settings) {
    return loadError ? (
      <ErrorText error={loadError} />
    ) : (
      <div className="flex justify-center py-8 text-muted">
        <Spinner />
      </div>
    );
  }
  // Older settings could say global; agents stop at their machine now.
  const agentScope = settings.defaultAgentScope === 'global' ? 'machine' : settings.defaultAgentScope;

  const enabled = settings.enabled !== false;
  const everywhere = prefs?.sessionExtras !== false;
  const on = enabled && everywhere;
  return (
    <>
      <SectionTitle>What bizzi adds to sessions</SectionTitle>
      <Card className="space-y-3 p-4">
        <div>
          <div className="text-sm">
            {on ? (
              <span className="text-ok">✓ On for sessions on this machine</span>
            ) : !everywhere ? (
              <span className="text-warn">✕ Off on every machine</span>
            ) : (
              <span className="text-warn">✕ Off on this machine</span>
            )}
          </div>
          <div className="text-xs text-muted">
            {on
              ? 'Sessions start with your rules, a memory digest, a note about this machine, and the bizzi-memory and bizzi-agents tools.'
              : 'Sessions start with nothing from bizzi: no rules, memory digest, machine note or bizzi tools. Everything saved stays for when you switch it back on.'}{' '}
            Applies when an agent starts or resumes.
          </div>
        </div>
        <div className="flex flex-col gap-2">
          {prefs ? (
            <div>
              <Checkbox checked={everywhere} onChange={(v) => void saveEverywhere.run(v)} label="On every machine" />
              <div className="pl-6 text-xs text-muted">Applies to all your machines, including ones you add later.</div>
            </div>
          ) : null}
          <div>
            <Checkbox checked={enabled} onChange={(v) => void save.run({ enabled: v })} label="On this machine" />
            <div className="pl-6 text-xs text-muted">Off here also stops importing Claude memory on this machine.</div>
          </div>
        </div>
        {saveEverywhere.error ? <ErrorText error={saveEverywhere.error} /> : null}
      </Card>

      {prefs ? <MachineSharing /> : null}

      <SectionTitle
        actions={
          save.busy ? (
            <Spinner size={12} className="text-muted" />
          ) : saved ? (
            <span className="inline-flex items-center gap-1 text-xs text-ok">
              <Icon name="check" size={12} /> Saved
            </span>
          ) : null
        }
      >
        What agents may write
      </SectionTitle>
      <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Acceptance preset">
        {PRESETS.map((p) => {
          const active = settings.preset === p.value;
          return (
            <button
              key={p.value}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={save.busy}
              onClick={() => !active && void save.run({ preset: p.value })}
              className={cx('rounded-lg border bg-panel p-3 text-left transition-colors', active ? 'border-accent ring-1 ring-accent' : 'border-border hover:bg-panel-2')}
            >
              <div className="flex items-center gap-2">
                <span className={cx('flex h-4 w-4 items-center justify-center rounded-full border', active ? 'border-accent bg-accent text-accent-fg' : 'border-border')}>
                  {active ? <Icon name="check" size={10} /> : null}
                </span>
                <span className="font-medium">{p.label}</span>
                {p.value === 'balanced' ? <span className="text-[11px] text-muted">default</span> : null}
              </div>
              <div className="mt-1 text-xs text-muted">{p.description}</div>
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-muted">Whatever you write yourself is always live. What waits for your OK is on the Now page and at the top of Knowledge; nothing about knowledge sends push notifications.</p>

      <SectionTitle>Default scope for agent writes</SectionTitle>
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm">When an agent saves without naming a scope</div>
          <div className="text-xs text-muted">{SCOPE_HELP[agentScope]}. Agents never save wider than their own machine; sharing further is up to you.</div>
        </div>
        <Select
          className="w-auto"
          value={agentScope}
          disabled={save.busy}
          onChange={(e) => void save.run({ defaultAgentScope: e.target.value as KnowledgeScopeLevel })}
          aria-label="Default agent scope"
        >
          {AGENT_SCOPE_LEVELS.map((l) => (
            <option key={l} value={l}>
              {l}
              {l === 'workspace' ? ' (recommended)' : ''}
            </option>
          ))}
          {!AGENT_SCOPE_LEVELS.includes(agentScope) ? <option value={agentScope}>{agentScope}</option> : null}
        </Select>
      </Card>
      <ErrorText error={save.error} className="mt-2" />
    </>
  );
}

/**
 * Knowledge isolation and machine groups (knowledge.md §9.6): user prefs, kept by the hub and sent to
 * every machine, which then holds only what belongs on it.
 */
function MachineSharing(): ReactNode {
  const store = useStore();
  const prefs = useBizzi((s) => s.prefs);
  const machines = useBizzi((s) => s.machines);
  const save = useAction(async (patch: { knowledgeIsolation?: boolean; machineGroups?: MachineGroup[] }) => {
    await store.savePrefs(patch);
  });
  const isolated = prefs?.knowledgeIsolation !== false;
  const groups = prefs?.machineGroups ?? [];
  const list = Object.values(machines).sort((a, b) => a.name.localeCompare(b.name));
  const nameOf = (id: string) => machines[id]?.name ?? id;
  const groupOf = (machineId: string) => groups.find((g) => g.machineIds.includes(machineId));
  const setGroups = (next: MachineGroup[]) => void save.run({ machineGroups: next });
  const update = (id: string, change: (g: MachineGroup) => MachineGroup) => setGroups(groups.map((g) => (g.id === id ? change(g) : g)));
  const toggle = (g: MachineGroup, machineId: string, on: boolean) =>
    update(g.id, (cur) => ({ ...cur, machineIds: on ? [...cur.machineIds, machineId] : cur.machineIds.filter((m) => m !== machineId) }));
  const addGroup = () => {
    const taken = new Set(groups.map((g) => g.name));
    let name = 'Group';
    for (let i = 2; taken.has(name); i++) name = `Group ${i}`;
    setGroups([...groups, { id: `g-${crypto.randomUUID()}`, name, machineIds: [] }]);
  };

  return (
    <>
      <SectionTitle actions={save.busy ? <Spinner size={12} className="text-muted" /> : null}>Sharing between machines</SectionTitle>
      <Card className="space-y-3 p-4">
        <div>
          <Checkbox checked={isolated} disabled={save.busy} onChange={(v) => void save.run({ knowledgeIsolation: v })} label="Keep knowledge on the machine that wrote it" />
          <div className="pl-6 text-xs text-muted">
            {isolated
              ? 'Each machine holds and sees only its own rules and memories, the global ones from machines in its group, tag items, and the ones you share with every machine. Your hub keeps a copy of everything.'
              : 'Every machine gets every rule and memory. Global ones apply everywhere; the rest only where their scope matches.'}
          </div>
        </div>
        {isolated ? (
          <div className="space-y-2 border-t border-border pt-3">
            <div className="text-sm">Machine groups</div>
            <div className="text-xs text-muted">Machines in a group share their global knowledge with each other. A machine can be in one group.</div>
            {groups.map((g) => (
              <div key={g.id} className="space-y-2 rounded-md border border-border p-3">
                <div className="flex items-center gap-2">
                  <Input
                    key={g.name}
                    defaultValue={g.name}
                    aria-label="Group name"
                    className="flex-1"
                    maxLength={60}
                    onBlur={(e) => {
                      const name = e.target.value.trim();
                      if (name && name !== g.name) update(g.id, (cur) => ({ ...cur, name }));
                      else e.target.value = g.name;
                    }}
                  />
                  <IconButton icon="trash" label={`Delete group ${g.name}`} disabled={save.busy} onClick={() => setGroups(groups.filter((x) => x.id !== g.id))} />
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {list.map((m) => {
                    const other = groupOf(m.id);
                    const inOther = other !== undefined && other.id !== g.id;
                    return (
                      <div key={m.id}>
                        <Checkbox
                          checked={g.machineIds.includes(m.id)}
                          disabled={save.busy || inOther}
                          onChange={(v) => toggle(g, m.id, v)}
                          label={inOther ? `${m.name} (in ${other.name})` : m.name}
                        />
                      </div>
                    );
                  })}
                  {g.machineIds
                    .filter((id) => !machines[id])
                    .map((id) => (
                      <div key={id}>
                        <Checkbox checked disabled={save.busy} onChange={() => toggle(g, id, false)} label={`${nameOf(id)} (not connected)`} />
                      </div>
                    ))}
                </div>
              </div>
            ))}
            <Button size="sm" icon="plus" disabled={save.busy} onClick={addGroup}>
              New group
            </Button>
          </div>
        ) : null}
        <ErrorText error={save.error} />
      </Card>
    </>
  );
}
