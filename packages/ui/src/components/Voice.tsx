import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { VoiceStatus } from '@bizzi/protocol';
import { useBizzi, useStore } from '../app/context.tsx';
import { useAction } from '../app/hooks.ts';
import { insertAt } from '../lib/attachments.ts';
import { editDraft } from '../lib/drafts.ts';
import { errorInfo } from '../lib/format.ts';
import { MAX_RECORDING_MS, canRecord, downloadPercent, elapsed, megabytes, microphoneError, startRecording } from '../lib/voice.ts';
import type { Recording } from '../lib/voice.ts';
import { Icon } from './icons.tsx';
import { Button, Card, ErrorText, Modal, Spinner, cx } from './ui.tsx';

/** A machine's voice input, kept fresh while its model downloads. */
function useVoice(machineId: string | null): { voice: VoiceStatus | null; error: unknown; busy: boolean; act: (action: 'install' | 'uninstall') => void } {
  const store = useStore();
  const [voice, setVoice] = useState<VoiceStatus | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const load = useCallback(() => store.voice('status', machineId).then(setVoice, setFailed), [store, machineId]);
  useEffect(() => {
    setVoice(null);
    setFailed(null);
    void load();
  }, [load]);
  const downloading = voice?.state === 'downloading';
  useEffect(() => {
    if (!downloading) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [downloading, load]);
  const act = useAction(async (action: 'install' | 'uninstall') => setVoice(await store.voice(action, machineId)));
  return { voice, error: act.error ?? failed, busy: act.busy, act: (a) => void act.run(a) };
}

function Progress(props: { voice: VoiceStatus }): ReactNode {
  const pct = downloadPercent(props.voice);
  return (
    <div className="flex items-center gap-3 text-sm">
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-panel-2" role="progressbar" aria-valuenow={pct} aria-label="Speech model download">
        <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
      </div>
      <span className="tabular-nums text-muted">
        {pct}% of {megabytes(props.voice.sizeBytes)}
      </span>
    </div>
  );
}

/** The machine page's voice input settings: get or remove the speech model. */
export function VoicePanel(props: { machineId: string; online: boolean }): ReactNode {
  return props.online ? <VoiceSettings key={props.machineId} machineId={props.machineId} /> : <Card className="p-4 text-sm text-muted">Available when the machine is online.</Card>;
}

function VoiceSettings(props: { machineId: string }): ReactNode {
  const { voice, error, busy, act } = useVoice(props.machineId);
  if (!voice) return <Card className="p-4 text-sm text-muted">{error ? 'Voice input needs a newer bizzi on this machine.' : <Spinner size={14} />}</Card>;
  if (voice.state === 'unsupported') return <Card className="p-4 text-sm text-muted">Voice input doesn't run on this kind of machine.</Card>;
  return (
    <Card className="flex flex-col gap-3 p-4 text-sm">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          {voice.state === 'ready'
            ? `Ready. What you say in this machine's sessions is turned into text here, with ${voice.model}.`
            : voice.state === 'downloading'
              ? `Downloading ${voice.model}…`
              : `Turns what you say into text on this machine; recordings go nowhere else. Needs the ${voice.model} speech model (${megabytes(voice.sizeBytes)}).`}
        </div>
        {voice.state === 'missing' ? (
          <Button size="sm" variant="primary" icon="download" busy={busy} onClick={() => act('install')}>
            Download
          </Button>
        ) : (
          <Button size="sm" variant="ghost" busy={busy} onClick={() => act('uninstall')}>
            {voice.state === 'ready' ? 'Remove' : 'Stop'}
          </Button>
        )}
      </div>
      {voice.state === 'downloading' ? <Progress voice={voice} /> : null}
      <ErrorText error={error ?? voice.error} />
    </Card>
  );
}

function VoiceSetup(props: { machineId: string | null; machineName: string; onClose: () => void }): ReactNode {
  const { voice, error, busy, act } = useVoice(props.machineId);
  return (
    <Modal title="Voice input" onClose={props.onClose}>
      <div className="flex flex-col gap-4 text-sm">
        {!voice ? (
          error ? null : <Spinner />
        ) : voice.state === 'ready' ? (
          <p>Ready. Tap the microphone and talk.</p>
        ) : voice.state === 'downloading' ? (
          <>
            <p>Downloading the speech model to {props.machineName}. You can close this; it carries on.</p>
            <Progress voice={voice} />
          </>
        ) : (
          <p>
            {props.machineName} needs a speech model first: {voice.model}, a {megabytes(voice.sizeBytes)} download. What you say is turned into text on that machine and goes nowhere else.
          </p>
        )}
        <ErrorText error={error ?? voice?.error} />
        <div className="flex justify-end gap-2">
          {voice?.state === 'missing' ? (
            <>
              <Button variant="ghost" onClick={props.onClose}>
                Not now
              </Button>
              <Button variant="primary" icon="download" busy={busy} onClick={() => act('install')}>
                Download
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={props.onClose}>
              {voice?.state === 'ready' ? 'Done' : 'Close'}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

type State = { is: 'idle' } | { is: 'starting' } | { is: 'recording'; since: number } | { is: 'writing' };

/**
 * Tap to talk, tap to stop: the words land in the message box, to edit and send. The machine that runs the
 * session turns them into text. Leaving while recording stops it; the text then goes to the draft.
 */
export function VoiceButton(props: {
  machineId: string | null;
  workspaceId?: string | undefined;
  /** Where the text goes when this box is gone by the time it's ready. */
  draftId?: string;
  onText: (text: string) => void;
  disabled?: boolean;
}): ReactNode {
  const store = useStore();
  const machineName = useBizzi((s) => (props.machineId ? s.machines[props.machineId]?.name : null) ?? s.machine?.name ?? 'the machine');
  const [state, setState] = useState<State>({ is: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  const [, tick] = useState(0);
  const recording = useRef<Recording | null>(null);
  const mounted = useRef(false);
  const latest = useRef(props);
  latest.current = props;

  const finish = useCallback(async () => {
    const r = recording.current;
    if (!r) return;
    recording.current = null;
    const { machineId, workspaceId, draftId } = latest.current;
    if (mounted.current) setState({ is: 'writing' });
    try {
      const pcmBase64 = await r.finish();
      const text = pcmBase64 ? await store.transcribe({ machineId, pcmBase64, ...(workspaceId ? { workspaceId } : {}) }) : '';
      if (text && mounted.current) latest.current.onText(text);
      else if (text && draftId) editDraft(draftId, (t) => insertAt(t, t.length, t.length, text).text);
      else if (mounted.current) setError("Didn't hear anything. Check that the right microphone is on.");
    } catch (e) {
      if (mounted.current) setError(errorInfo(e).message);
    } finally {
      if (mounted.current) setState({ is: 'idle' });
    }
  }, [store]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void finish();
    };
  }, [finish]);

  const since = state.is === 'recording' ? state.since : null;
  useEffect(() => {
    if (since === null) return;
    const t = setInterval(() => {
      if (Date.now() - since > MAX_RECORDING_MS) void finish();
      else tick((n) => n + 1);
    }, 500);
    return () => clearInterval(t);
  }, [since, finish]);

  const start = async (): Promise<void> => {
    setError(null);
    setState({ is: 'starting' });
    let next: State = { is: 'idle' };
    try {
      const v = await store.voice('status', props.machineId);
      if (v.state === 'unsupported') setError(`Voice input doesn't run on ${machineName}.`);
      else if (v.state !== 'ready') setSetup(true);
      else {
        const r = await startRecording().catch((e: unknown) => {
          throw new Error(microphoneError(e));
        });
        // Left while the permission prompt was up.
        if (!mounted.current) return r.cancel();
        recording.current = r;
        next = { is: 'recording', since: Date.now() };
      }
    } catch (e) {
      const info = errorInfo(e);
      setError((e as { code?: string }).code === 'unsupported' ? `Voice input needs a newer bizzi on ${machineName}.` : info.message);
    }
    if (mounted.current) setState(next);
  };

  const cancel = (): void => {
    recording.current?.cancel();
    recording.current = null;
    setState({ is: 'idle' });
  };

  if (!canRecord()) return null;
  return (
    <span className="relative flex shrink-0 items-center">
      {error ? (
        <span role="alert" className="absolute bottom-full left-0 z-20 mb-2 flex w-64 items-start gap-2 rounded-lg border border-err/40 bg-panel px-3 py-2 text-xs text-err shadow-lg">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setError(null)}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ) : null}
      {state.is === 'recording' ? (
        <>
          <button type="button" onClick={() => void finish()} title="Stop and write it down" aria-label="Stop recording" className="flex h-8 items-center gap-1.5 rounded-md bg-err/15 px-2 text-sm text-err">
            <span className="h-2 w-2 animate-pulse rounded-full bg-err" />
            <span className="tabular-nums">{elapsed(Date.now() - state.since)}</span>
            <Icon name="stop" size={14} />
          </button>
          <button type="button" onClick={cancel} title="Throw the recording away" aria-label="Cancel recording" className="flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg">
            <Icon name="x" size={15} />
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => void start()}
          disabled={props.disabled || state.is !== 'idle'}
          title={state.is === 'writing' ? 'Writing it down…' : 'Talk instead of typing'}
          aria-label="Voice input"
          className={cx('flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg', state.is === 'idle' && 'disabled:opacity-50')}
        >
          {state.is === 'idle' ? <Icon name="mic" size={17} /> : <Spinner size={15} />}
        </button>
      )}
      {setup ? <VoiceSetup machineId={props.machineId} machineName={machineName} onClose={() => setSetup(false)} /> : null}
    </span>
  );
}
