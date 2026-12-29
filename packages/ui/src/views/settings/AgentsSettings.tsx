import type { ReactNode } from 'react';
import { BizziError } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { SectionTitle } from '../../components/layout.tsx';
import { Card, Checkbox, ErrorText } from '../../components/ui.tsx';

/** Settings › Agents: what agents may do on every machine without asking you (spec §12.4). */
export function AgentsSettings(): ReactNode {
  const store = useStore();
  const ask = useBizzi((s) => s.prefs?.askCrossMachine !== false);
  const save = useAction(async (on: boolean) => {
    const prefs = await store.savePrefs({ askCrossMachine: on });
    // Older servers drop preferences they don't know.
    if ((prefs.askCrossMachine !== false) !== on) throw new BizziError('unsupported', 'The server is too old to change this setting; update it first. Until then, updated machines ask.');
  });
  return (
    <>
      <SectionTitle>Sessions on other machines</SectionTitle>
      <Card className="space-y-2 p-4">
        <Checkbox
          checked={ask}
          disabled={save.busy}
          onChange={(v) => void save.run(v)}
          label="Ask before an agent starts a session on another machine"
        />
        <p className="text-xs text-muted">
          The agent waits for your answer, whatever its permission mode. Applies to every machine. Sessions and forks you start yourself never ask.
        </p>
        <ErrorText error={save.error} />
      </Card>
    </>
  );
}
