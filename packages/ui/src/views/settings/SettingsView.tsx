import type { ReactNode } from 'react';
import { useBizzi, useBizziContext } from '../../app/context.tsx';
import { useHasKeyboard } from '../../app/device.ts';
import { navigate } from '../../app/hooks.ts';
import { Page, PageHeader, SectionTitle } from '../../components/layout.tsx';
import { Button, Card, Tabs } from '../../components/ui.tsx';
import type { SettingsSection } from '../../lib/router.ts';
import { KnowledgeSettings } from '../knowledge/KnowledgeSettings.tsx';
import { AgentsSettings } from './AgentsSettings.tsx';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { DevicesSettings } from './DevicesSettings.tsx';
import { FleetSettings } from './FleetSettings.tsx';
import { HotkeysSettings } from './HotkeysSettings.tsx';
import { NotificationSettings } from './NotificationSettings.tsx';
import { PermissionsSettings } from './PermissionsSettings.tsx';
import { UpdateSettings } from './UpdateSettings.tsx';
import { PhoneUpdateSettings } from './PhoneUpdateSettings.tsx';
import { phoneUiLayers } from '../../lib/phoneUpdates.ts';
import { updateBridge } from '../../lib/updates.ts';

/**
 * App-level settings only (the gear in the sidebar header): appearance, hotkeys, what agents ask you about, knowledge, devices and fleet (hub), connection.
 * Machine-scoped settings (agents and their policies, API keys, widgets, agent-to-agent limits) are on each
 * machine's page. Permissions is the one gathering: every Mac's permissions on one page, also on each machine page.
 */
export function SettingsView(props: { section: SettingsSection }): ReactNode {
  const hub = useBizzi((s) => s.role === 'hub');
  // Hotkeys need a hardware keyboard: not on a touch-only phone or tablet (lib/device.ts).
  const keyboard = useHasKeyboard();
  const items: { value: SettingsSection; label: string }[] = [{ value: 'general', label: 'Appearance' }];
  if (keyboard) items.push({ value: 'hotkeys', label: 'Hotkeys' });
  items.push({ value: 'agents', label: 'Agents' }, { value: 'knowledge', label: 'Knowledge' }, { value: 'permissions', label: 'Permissions' });
  if (hub) items.push({ value: 'devices', label: 'Devices & machines' }, { value: 'fleet', label: 'Fleet' });
  // The desktop app updates itself and the Android app takes ui builds from its hub; browsers get new UI
  // from the server they talk to.
  const phone = updateBridge() === undefined && phoneUiLayers() !== null;
  const updates = updateBridge() !== undefined || phone;
  if (updates) items.push({ value: 'updates', label: 'Updates' });
  items.push({ value: 'connection', label: 'Connection' });
  const section = items.some((i) => i.value === props.section) ? props.section : 'general';
  return (
    <Page header={<PageHeader title="Settings" subtitle="For the whole app; machine settings are on each machine's page" />}>
      <Tabs<SettingsSection> className="mb-4" value={section} onChange={(s) => navigate({ name: 'settings', section: s }, { replace: true })} items={items} />
      {section === 'general' ? <AppearanceSettings /> : section === 'hotkeys' ? <HotkeysSettings /> : section === 'agents' ? <AgentsSettings /> : section === 'knowledge' ? <KnowledgeSettings /> : section === 'permissions' ? <PermissionsSettings /> : section === 'updates' ? (phone ? <PhoneUpdateSettings /> : <UpdateSettings />) : section === 'fleet' ? <FleetSettings /> : section === 'devices' ? (
        <>
          <NotificationSettings />
          <DevicesSettings />
        </>
      ) : <ConnectionSettings />}
    </Page>
  );
}

function ConnectionSettings(): ReactNode {
  const { target, disconnect } = useBizziContext();
  const conn = useBizzi((s) => s.connection);
  const role = useBizzi((s) => s.role);
  const machine = useBizzi((s) => s.machine);
  return (
    <>
      <SectionTitle>Connection</SectionTitle>
      <Card className="grid gap-2 p-4 text-sm">
        <Row label="Connected to">{role === 'hub' ? `hub ${machine?.name ?? ''}` : `node ${machine?.name ?? ''}`}</Row>
        <Row label="Endpoint">
          <span className="font-mono text-xs">{target.hub?.hubUrl ?? target.url}</span>
        </Row>
        {target.hub ? (
          <Row label="This device">
            {target.hub.name} <span className="font-mono text-xs text-muted">({target.hub.deviceId})</span>
          </Row>
        ) : null}
        <Row label="Server">{conn.serverVersion ?? '–'}</Row>
        <div className="mt-2">
          <Button size="sm" icon="logout" onClick={disconnect}>
            {target.source === 'mock' ? 'Exit demo' : 'Disconnect'}
          </Button>
        </div>
      </Card>
    </>
  );
}

function Row(props: { label: string; children: ReactNode }): ReactNode {
  return (
    <div className="flex flex-wrap gap-x-3">
      <span className="w-28 shrink-0 text-muted">{props.label}</span>
      <span className="min-w-0 flex-1 break-words">{props.children}</span>
    </div>
  );
}
