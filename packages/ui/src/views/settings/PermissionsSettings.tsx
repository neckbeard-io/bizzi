import type { ReactNode } from 'react';
import { shallowEqual } from '@bizzi/client';
import type { MachineInfo } from '@bizzi/protocol';
import { useBizzi } from '../../app/context.tsx';
import { navigate } from '../../app/hooks.ts';
import { useMachineOnline } from '../../app/machine.ts';
import { SectionTitle } from '../../components/layout.tsx';
import { Button, Card } from '../../components/ui.tsx';
import { PermissionsPanel } from './PermissionsPanel.tsx';

/**
 * Settings › Permissions (spec §8.2): the macOS privacy permissions of every Mac, so they can all be
 * granted before a run instead of interrupting it. The same panel is on each machine's page.
 */
export function PermissionsSettings(): ReactNode {
  const macs = useBizzi(
    (s) => {
      const all: MachineInfo[] = Object.values(s.machines);
      if (s.machine && !all.some((m) => m.id === s.machine!.id) && s.machine.roles.includes('node')) all.push(s.machine);
      return all.filter((m) => m.os === 'darwin' && m.roles.includes('node')).sort((a, b) => a.name.localeCompare(b.name));
    },
    shallowEqual,
  );
  if (macs.length === 0) {
    return <Card className="p-4 text-sm text-muted">No Macs here. Permissions like Accessibility and Screen Recording are a macOS thing; on Linux, agents can use whatever the node's user can.</Card>;
  }
  return (
    <>
      <p className="mb-2 text-sm text-muted">
        Allow what agents need ahead of time, so a long run isn't interrupted by macOS prompts. Folders bizzi can't predict still ask when first used, unless Full Disk Access is on.
      </p>
      {macs.map((m) => (
        <MacPermissions key={m.id} machine={m} />
      ))}
    </>
  );
}

function MacPermissions(props: { machine: MachineInfo }): ReactNode {
  const online = useMachineOnline(props.machine.id);
  return (
    <>
      <div className="flex items-center gap-2">
        <SectionTitle>{props.machine.name}</SectionTitle>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => navigate({ name: 'machine', machineId: props.machine.id })}>
          Machine page
        </Button>
      </div>
      <PermissionsPanel machine={props.machine} online={online} />
    </>
  );
}
