import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { BizziError } from '@bizzi/protocol';
import type { MachineInfo, MachinePermission, MachinePermissionId, MachinePermissions } from '@bizzi/protocol';
import { useStore } from '../../app/context.tsx';
import { Icon } from '../../components/icons.tsx';
import { Badge, Button, Card, ErrorText, Spinner } from '../../components/ui.tsx';

/** What each permission is, and what an agent needs it for. */
export const PERMISSION_TEXT: Record<MachinePermissionId, { label: string; why: string }> = {
  accessibility: {
    label: 'Accessibility',
    why: "Click, type and read other apps' windows: UI automation, computer-use tools, AppleScript GUI scripting.",
  },
  screen_recording: {
    label: 'Screen Recording',
    why: 'Screenshots and recordings of other apps and the whole screen (screencapture, simulators, design review). macOS may ask to reopen the app after you turn it on.',
  },
  full_disk_access: {
    label: 'Full Disk Access',
    why: "Files anywhere: Desktop, Documents, Downloads, other apps' data, external and network drives. Turning this on stops most folder prompts. Add the app with + (Finder shows it, ready to drag in).",
  },
  app_management: {
    label: 'App Management',
    why: 'Update or remove apps in /Applications (Homebrew casks, installers) without macOS blocking it. Add the app with +.',
  },
  automation_system_events: {
    label: 'Automation: System Events',
    why: 'AppleScript that drives menus, windows and keystrokes in any app.',
  },
  automation_finder: {
    label: 'Automation: Finder',
    why: 'AppleScript that controls Finder windows, the selection and the Trash.',
  },
  folder_desktop: { label: 'Desktop folder', why: 'Files in ~/Desktop.' },
  folder_documents: { label: 'Documents folder', why: 'Files in ~/Documents.' },
  folder_downloads: { label: 'Downloads folder', why: 'Files in ~/Downloads.' },
  local_network: {
    label: 'Local network',
    why: "Reach devices on your network: ssh to a server, a NAS, a dev server on another machine. macOS gives no way to check this one; Ask makes it show its prompt if it hasn't yet.",
  },
};

function statusBadge(p: MachinePermission): ReactNode {
  if (p.status === 'granted') {
    return (
      <Badge tone="ok" title={p.via ? `Covered by ${PERMISSION_TEXT[p.via].label}` : undefined}>
        <Icon name="check" size={11} />
        {p.via ? `via ${PERMISSION_TEXT[p.via].label}` : 'allowed'}
      </Badge>
    );
  }
  if (p.status === 'missing') return <Badge tone="warn">not allowed</Badge>;
  return <Badge title="macOS doesn't say until it has asked">not checked</Badge>;
}

/** Ask: the prompt shows now. Otherwise the switch is in System Settings. */
const asks = (p: MachinePermission): boolean => p.status !== 'granted' && p.canPrompt;

/**
 * The macOS privacy permissions agents on a machine need (spec §8.2): which are allowed, and a button to
 * get each one ahead of time, so a long run isn't interrupted by prompts. Checking never prompts; asking
 * shows the macOS prompt or the System Settings pane on that machine's screen.
 */
export function PermissionsPanel(props: { machine: MachineInfo; online: boolean }): ReactNode {
  const { machine: m, online } = props;
  const store = useStore();
  const [perms, setPerms] = useState<MachinePermissions | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<MachinePermissionId | 'all' | 'check' | null>(null);

  const check = useCallback(async () => {
    try {
      setPerms(await store.getPermissions(m.id));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [store, m.id]);

  useEffect(() => {
    if (!online) return;
    void check();
    // Coming back from System Settings: check again.
    const onFocus = (): void => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [online, check]);

  const request = async (id: MachinePermissionId, action: 'ask' | 'settings'): Promise<void> => {
    setBusy(id);
    try {
      setPerms(await store.requestPermission({ machineId: m.id, id, action }));
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const askAll = async (): Promise<void> => {
    if (!perms) return;
    setBusy('all');
    try {
      let cur = perms;
      for (const p of perms.items) {
        if (!asks(p)) continue;
        cur = await store.requestPermission({ machineId: m.id, id: p.id, action: 'ask' });
        setPerms(cur);
      }
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  if (!online) return <Card className="p-4 text-sm text-muted">Available when the machine is online.</Card>;
  if (error && !perms) {
    const unsupported = error instanceof BizziError && error.code === 'unsupported';
    return <Card className="p-4 text-sm text-muted">{unsupported ? 'This node does not support checking permissions yet; update bizzi on it.' : <ErrorText error={error} />}</Card>;
  }
  if (!perms) {
    return (
      <div className="flex justify-center py-4 text-muted">
        <Spinner />
      </div>
    );
  }
  if (!perms.supported) return <Card className="p-4 text-sm text-muted">{perms.reason ?? 'Not available on this machine.'}</Card>;

  const g = perms.grantee;
  const isApp = g?.path.endsWith('.app');
  const pending = perms.items.filter(asks).length;
  const missing = perms.items.filter((p) => p.status === 'missing').length;
  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 text-sm text-muted">
          {g ? (
            <>
              macOS grants these to <span className="font-medium text-fg">{g.name}</span> <span className="font-mono text-xs">({g.path})</span>, and every agent it starts on {m.name} gets
              them. {isApp ? null : "That's a plain binary: without a stable code signature, macOS may forget these after an update."}
            </>
          ) : (
            <>macOS grants these to the app that started bizzi on {m.name}; every agent it starts gets them.</>
          )}{' '}
          Prompts and System Settings open on {m.name}'s screen.
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'check'} disabled={busy !== null} onClick={() => {
            setBusy('check');
            void check().finally(() => setBusy(null));
          }}>
            Check again
          </Button>
          <Button size="sm" variant="primary" icon="shield" busy={busy === 'all'} disabled={busy !== null || pending === 0 || !perms.gui} onClick={() => void askAll()}>
            Ask for all{pending > 0 ? ` (${pending})` : ''}
          </Button>
        </div>
      </div>
      {!perms.gui ? (
        <p className="mb-3 flex items-start gap-2 text-sm text-warn">
          <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
          Nobody is logged in to {m.name}'s desktop, so macOS can't show prompts or System Settings until someone is.
        </p>
      ) : null}
      <ErrorText error={error} className="mb-2" />
      <ul className="divide-y divide-border">
        {perms.items.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {PERMISSION_TEXT[p.id]?.label ?? p.id}
                {statusBadge(p)}
              </div>
              <div className="mt-0.5 text-xs text-muted">{PERMISSION_TEXT[p.id]?.why}</div>
            </div>
            {p.status === 'granted' && p.via ? null : p.status === 'granted' ? (
              <Button size="sm" variant="ghost" icon="external" disabled={busy !== null || !perms.gui} onClick={() => void request(p.id, 'settings')}>
                Settings
              </Button>
            ) : asks(p) ? (
              <Button size="sm" icon="shield" busy={busy === p.id} disabled={busy !== null || !perms.gui} onClick={() => void request(p.id, 'ask')}>
                Ask
              </Button>
            ) : (
              <Button size="sm" icon="external" busy={busy === p.id} disabled={busy !== null || !perms.gui} onClick={() => void request(p.id, 'settings')}>
                Open System Settings
              </Button>
            )}
          </li>
        ))}
      </ul>
      {missing > 0 ? <p className="mt-2 text-xs text-muted">Turned one down before? macOS won't ask again; switch it on in System Settings instead.</p> : null}
    </Card>
  );
}
