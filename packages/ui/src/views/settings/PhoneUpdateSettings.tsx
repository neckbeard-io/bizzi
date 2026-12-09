import { useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { UpdateTrack } from '@bizzi/protocol';
import { SectionTitle } from '../../components/layout.tsx';
import { Badge, Button, Card, Segmented } from '../../components/ui.tsx';
import { TRACK_HINT, TRACK_LABEL } from '../../lib/fleet.ts';
import { currentPhoneUpdater, subscribePhoneUpdater, type PhoneUpdateStatus, type PhoneUpdater } from '../../lib/phoneUpdates.ts';

const noop = (): (() => void) => () => {};

/** Settings › Updates in the Android app: the update track this phone follows on its hub, and where it is. */
export function PhoneUpdateSettings(): ReactNode {
  const updater = useSyncExternalStore(subscribePhoneUpdater, currentPhoneUpdater, () => null);
  return (
    <>
      <SectionTitle>Updates</SectionTitle>
      {updater ? (
        <Status updater={updater} />
      ) : (
        <Card className="p-4 text-sm text-muted">This phone takes interface updates from its hub once it is connected to one.</Card>
      )}
    </>
  );
}

function Status(props: { updater: PhoneUpdater }): ReactNode {
  const { updater } = props;
  const s = useSyncExternalStore(
    (l) => updater.subscribe(l),
    () => updater.status,
    () => updater.status,
  );
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<void>) => {
    setBusy(true);
    void f().finally(() => setBusy(false));
  };
  const working = busy || s.phase === 'checking' || s.phase === 'downloading' || s.phase === 'switching';
  return (
    <Card className="grid gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1">
          Interface <span className="font-mono">{s.running ? `v${s.running}` : 'unknown version'}</span>
        </span>
        <Badge>{s.downloaded ? 'from the hub' : 'built into the app'}</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-28 shrink-0 text-muted">Update track</span>
        <Segmented<UpdateTrack>
          size="sm"
          value={s.track}
          onChange={(t) => run(() => updater.setTrack(t))}
          items={s.tracks.map((t) => ({ value: t, label: TRACK_LABEL[t] }))}
        />
      </div>
      <p className="text-xs text-muted">
        {TRACK_HINT[s.track]} New interface builds come from your hub; a new app (APK) is still installed by hand from the release page.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" icon="refresh" busy={working && s.phase !== 'ready'} disabled={working} onClick={() => run(() => updater.check('manual'))}>
          Check now
        </Button>
        {s.phase === 'ready' ? (
          <Button size="sm" variant="primary" icon="refresh" onClick={() => run(() => updater.applyNow())}>
            Reload now
          </Button>
        ) : null}
        <span className={s.phase === 'error' || s.phase === 'failed' ? 'text-xs text-err' : 'text-xs text-muted'}>{statusLine(s)}</span>
      </div>
    </Card>
  );
}

function statusLine(s: PhoneUpdateStatus): string {
  const when = s.checkedAt ? ` · checked ${new Date(s.checkedAt).toLocaleTimeString()}` : '';
  if (s.phase === 'checking') return 'Checking the hub…';
  if (s.phase === 'idle') return '';
  return `${s.message ?? ''}${when}`;
}
