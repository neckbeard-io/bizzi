import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { activeTurnHasInput, selectMachineOnline } from '@bizzi/client';
import type { InputBlock } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useHasKeyboard } from '../../app/device.ts';
import { useAction, useFocusOnOpen } from '../../app/hooks.ts';
import { usePane } from '../../app/panes.ts';
import { CompletionMenu } from '../../components/CompletionMenu.tsx';
import { ModelPicker, useSessionEfforts } from '../../components/ModelPicker.tsx';
import { VoiceButton } from '../../components/Voice.tsx';
import { insertAt } from '../../lib/attachments.ts';
import { Button, ChipSelect, ErrorText, Spinner, cx } from '../../components/ui.tsx';
import { fitTextarea } from '../../lib/autoGrow.ts';
import { useDraft } from '../../lib/drafts.ts';
import { formatCost, formatTokens, isBusy } from '../../lib/format.ts';
import { isStopKey } from '../../lib/hotkeys.ts';
import { applyCommand, builtinCommand, commandDetail, effortCommand, effortQuery, effortRefusal, effortStart, matchCommands, matchEfforts, sessionCommands, slashQuery } from '../../lib/slash.ts';
import type { SlashCommand } from '../../lib/slash.ts';
import { AttachImageButton, AttachmentTray, useDraftAttachments } from './Attachments.tsx';
import { McpServersModal } from './McpChip.tsx';
import { LoginEndsNotice } from './SignIn.tsx';

export function Composer(props: { sessionId: string }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const keyboard = useHasKeyboard();
  const caps = useBizzi((s) => s.capabilities[sessionId] ?? null);
  const status = useBizzi((s) => s.timelines[sessionId]?.status ?? s.sessions[sessionId]?.status ?? null);
  const activeTurn = useBizzi((s) => s.timelines[sessionId]?.activeTurnId ?? null);
  const online = useBizzi((s) => selectMachineOnline(s, s.sessions[sessionId]?.machineId));
  const advertised = useBizzi((s) => s.timelines[sessionId]?.info.commands);
  const hasMcpList = useBizzi((s) => (s.timelines[sessionId]?.info.mcpServers?.length ?? 0) > 0 || (s.capabilities[sessionId]?.mcpControl?.length ?? 0) > 0);
  const [mcpOpen, setMcpOpen] = useState(false);
  // Unsent text survives reloads and app restarts.
  const [text, setText] = useDraft(sessionId);
  const [caret, setCaret] = useState(0);
  // null until moved: the menu picks where it starts.
  const [menuAt, setMenuIndex] = useState<number | null>(null);
  const [menuClosed, setMenuClosed] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  // A send that failed on this side may still have reached the agent (a machine waking from sleep answers after
  // the client gave up): once its message shows up as the running turn, it went through, so the box clears
  // (unless it has been edited since).
  const failed = useRef<InputBlock[] | null>(null);
  const edit = (value: string, pos: number): void => {
    failed.current = null;
    setText(value);
    setCaret(pos);
    setMenuClosed(false);
    setMenuIndex(null);
  };
  const draft = useDraftAttachments({ id: sessionId, text, onChange: edit, textarea: ref, images: caps?.images ?? true });

  const efforts = useSessionEfforts(sessionId);
  const effort = useBizzi((s) => s.sessions[sessionId]?.effort);
  const hasEfforts = efforts.length > 0;
  const builtins = useMemo(() => ({ mcp: hasMcpList, effort: hasEfforts }), [hasMcpList, hasEfforts]);
  const commands = useMemo(() => sessionCommands(advertised, builtins), [advertised, builtins]);
  const machineId = useBizzi((s) => s.sessions[sessionId]?.machineId ?? null);
  const workspaceId = useBizzi((s) => s.sessions[sessionId]?.workspaceId);
  const dictated = (said: string): void => {
    const el = ref.current;
    const next = insertAt(text, el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, said);
    pendingCaret.current = next.caret;
    edit(next.text, next.caret);
    // On touch, focusing would bring up the on-screen keyboard.
    if (keyboard) el?.focus();
  };
  const query = menuClosed ? null : slashQuery(text, caret);
  const menu = useMemo(
    () => (query === null ? [] : matchCommands(commands, query).map((c) => {
            const detail = commandDetail(c);
            return { ...c, key: c.name, label: c.name, prefix: '/', ...(detail ? { detail } : {}) };
          })),
    [commands, query],
  );
  // After `/effort `, the levels of the model the session runs.
  const levelQuery = menuClosed ? null : effortQuery(text, caret);
  const levels = useMemo(() => (levelQuery === null ? [] : matchEfforts(efforts, levelQuery)), [efforts, levelQuery]);
  const levelMenu = levels.map((l) => ({ key: l, label: l, ...(l === effort ? { detail: 'current' } : {}) }));
  const menuSize = menu.length || levels.length;
  const menuIndex = Math.min(menuAt ?? effortStart(levels, levelQuery ?? '', effort), Math.max(0, menuSize - 1));

  const busy = activeTurn !== null || isBusy(status);
  // Only a closed session is read-only: after a crash ('failed') the next message starts the agent again.
  const closed = status === 'ended' || !online;
  const canSteer = busy && (caps?.steer ?? false);
  const canInterrupt = busy && (caps?.interrupt ?? false);
  // Opening a session (new or switched to) puts the caret here; waits until the box takes input.
  useFocusOnOpen(ref, !closed);

  const setEffort = useAction(async (level: string) => {
    await store.setSession(sessionId, { effort: level });
    setText('');
  });
  const send = useAction(async () => {
    const builtin = builtinCommand(text, builtins);
    if (builtin === 'mcp') {
      setMcpOpen(true);
      setText('');
      return;
    }
    if (builtin === 'effort') {
      // No level yet: list them.
      if (text !== '/effort ') pendingCaret.current = '/effort '.length;
      edit('/effort ', '/effort '.length);
      return;
    }
    const level = effortCommand(text, efforts);
    if (level) {
      await setEffort.run(level);
      return;
    }
    const refused = effortRefusal(text, efforts, advertised);
    if (refused) throw new Error(refused);
    if (builtin === 'clear') {
      if (busy) throw new Error('The agent is working: wait for it or stop it before clearing.');
      await store.clearSession(sessionId);
      setText('');
      draft.clear();
      return;
    }
    if (draft.pending > 0 || draft.blocked || !draft.hasContent(text)) return;
    const input = draft.build(text);
    if (input.length === 0) return;
    if (busy) {
      await store.steer(sessionId, input);
    } else {
      failed.current = null;
      try {
        await store.send(sessionId, input);
      } catch (err) {
        // The retry of a send that did arrive: its turn is already running.
        if (!activeTurnHasInput(store.getState().timelines[sessionId], input)) {
          failed.current = input;
          throw err;
        }
      }
    }
    setText('');
    draft.clear();
  });
  const sentAfterAll = useBizzi((s) => failed.current !== null && activeTurnHasInput(s.timelines[sessionId], failed.current));
  useEffect(() => {
    if (!sentAfterAll || !send.error) return;
    failed.current = null;
    setText('');
    draft.clear();
    send.reset();
  }, [sentAfterAll, send.error]);
  const ready = draft.hasContent(text) && draft.pending === 0 && !draft.blocked;
  const interrupt = useAction(() => store.interrupt(sessionId));
  const interruptRef = useRef(interrupt);
  interruptRef.current = interrupt;
  // With several panes open, Esc is for the focused one's session only.
  const pane = usePane();
  const paneFocused = useRef(true);
  paneFocused.current = pane?.focused ?? true;

  // Esc stops the turn, from the message box or anywhere in the session that isn't taking keys itself: another
  // text field, a terminal, or an open dialog, menu or list (their Esc closes them instead).
  useEffect(() => {
    if (!canInterrupt) return;
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (!isStopKey(e) || !paneFocused.current) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && target !== ref.current && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .xterm')) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      if (interruptRef.current.busy) return;
      e.preventDefault();
      void interruptRef.current.run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canInterrupt]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    fitTextarea(el, 200);
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text]);

  const pick = (c: SlashCommand): void => {
    const next = applyCommand(text, c);
    pendingCaret.current = next.caret;
    setText(next.text);
    setCaret(next.caret);
    setMenuIndex(null);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (menuSize > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        setMenuIndex((menuIndex + d + menuSize) % menuSize);
        return;
      }
      const l = levels[menuIndex];
      // Tab fills the level in; Enter sets it.
      if (l && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing))) {
        e.preventDefault();
        if (e.key === 'Enter') void setEffort.run(l);
        else edit(`/effort ${l}`, `/effort ${l}`.length);
        return;
      }
      const c = menu[menuIndex];
      // Tab completes; Enter completes too, unless the command is already typed out (then it runs; /effort lists its levels).
      if (c && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && (query !== c.name || (c.builtin && c.name === 'effort'))))) {
        e.preventDefault();
        pick(c);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenuClosed(true);
        return;
      }
    }
    if (draft.onKeyDown(e)) return;
    // With a hardware keyboard Enter sends and Shift+Enter adds a line; touch-only, Enter adds a line and the button sends.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && keyboard) {
      e.preventDefault();
      if (!busy || canSteer) void send.run();
    }
  };

  const disabled = closed || (busy && !canSteer);
  const placeholder = !online
    ? 'Machine offline: read-only until it reconnects'
    : closed
    ? 'Session ended: reopen it to send messages'
    : busy
      ? canSteer
        ? 'Steer the agent while it works…'
        : 'The agent is working…'
      : status === 'failed'
        ? 'The agent stopped. Send a message to resume it…'
        : 'Message the agent… (/ for commands)';

  return (
    <div className="pb-safe shrink-0 border-t border-border bg-panel">
      {mcpOpen ? <McpServersModal sessionId={sessionId} onClose={() => setMcpOpen(false)} /> : null}
      <div className="mx-auto max-w-3xl px-3 pt-2 pb-2 md:px-5">
        <LoginEndsNotice sessionId={sessionId} />
        <ErrorText error={send.error ?? setEffort.error ?? interrupt.error ?? draft.error ?? draft.blocked} />
        <div className="relative">
          {menu.length > 0 ? <CompletionMenu title="Commands" items={menu} index={menuIndex} onPick={pick} onHover={setMenuIndex} /> : null}
          {levelMenu.length > 0 ? <CompletionMenu title="Effort" items={levelMenu} index={menuIndex} onPick={(l) => void setEffort.run(l.key)} onHover={setMenuIndex} /> : null}
          <div
            className={cx('rounded-xl border border-border bg-bg px-2 py-1.5 focus-within:border-accent', disabled && 'opacity-70')}
            onDragOver={closed ? undefined : draft.onDragOver}
            onDrop={closed ? undefined : draft.onDrop}
          >
            <AttachmentTray draft={draft} />
            <textarea
              ref={ref}
              rows={1}
              value={text}
              onChange={(e) => edit(e.target.value, e.target.selectionStart)}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onKeyDown={onKey}
              onPaste={draft.onPaste}
              placeholder={placeholder}
              disabled={closed}
              className="block max-h-[200px] min-h-[36px] w-full resize-none bg-transparent px-1.5 py-1.5 text-[15px] leading-6 placeholder:text-muted/80 focus:outline-none md:text-sm"
              aria-label="Message"
              data-message-box={sessionId}
            />
            <div className="flex items-center gap-1">
              {caps?.images !== false ? <AttachImageButton draft={draft} disabled={closed} /> : null}
              <VoiceButton key={`voice:${sessionId}`} machineId={machineId} workspaceId={workspaceId} draftId={sessionId} onText={dictated} disabled={closed} />
              <SessionChips key={sessionId} sessionId={sessionId} disabled={closed} />
              <UsageText sessionId={sessionId} />
              {canInterrupt ? (
                <Button size="sm" variant="secondary" icon="stop" busy={interrupt.busy} onClick={() => void interrupt.run()} title="Interrupt the current turn (Esc)">
                  <span className="hidden sm:inline">Stop</span>
                </Button>
              ) : null}
              <Button size="sm" variant="primary" icon="send" busy={send.busy} disabled={disabled || !ready} onClick={() => void send.run()} title={draft.blocked ?? (busy ? 'Steer' : 'Send')}>
                <span className="hidden sm:inline">{busy ? 'Steer' : 'Send'}</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Model and effort as chips in the message box's toolbar, each shown only when the agent can change it
 * mid-session. A picked option applies at once; a typed model id on blur / Enter.
 */
function SessionChips(props: { sessionId: string; disabled: boolean }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const caps = useBizzi((s) => s.capabilities[sessionId] ?? null);
  const session = useBizzi((s) => s.sessions[sessionId] ?? null);
  const set = useAction((patch: { model?: string; effort?: string }) => store.setSession(sessionId, patch));
  const [draft, setDraft] = useState<string | null>(null);
  const canModel = !!caps && !!session && session.mode === 'structured' && caps.setModelMidSession && (caps.models === 'dynamic' || caps.models.length > 0);
  const efforts = useSessionEfforts(sessionId);
  if (!caps || !session || session.mode !== 'structured') return null;
  const model = session.model ?? '';
  const error = set.error ? (set.error instanceof Error ? set.error.message : String(set.error)) : undefined;
  return (
    <div className={cx('flex min-w-0 items-center', props.disabled && 'pointer-events-none opacity-60')}>
      {canModel ? (
        <ModelPicker
          bare
          className="min-w-0"
          machineId={session.machineId}
          agent={session.agent}
          value={draft ?? model}
          defaultLabel="default model"
          onChange={setDraft}
          onCommit={(next) => {
            setDraft(null);
            if (next !== model) void set.run({ model: next });
          }}
          {...(Array.isArray(caps.models) ? { fixed: caps.models } : {})}
        />
      ) : null}
      {efforts.length > 0 ? (
        <ChipSelect display={session.effort ?? 'default effort'} title="Effort" aria-label="Effort" value={session.effort ?? ''} onChange={(e) => void set.run({ effort: e.target.value })}>
          {!session.effort ? <option value="">default effort</option> : null}
          {session.effort && !efforts.includes(session.effort) ? <option value={session.effort}>{session.effort}</option> : null}
          {efforts.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </ChipSelect>
      ) : null}
      {set.busy ? <Spinner size={11} className="ml-1 text-muted" /> : null}
      {error ? (
        <span className="ml-1 text-[11px] text-err" title={error}>
          couldn't switch
        </span>
      ) : null}
    </div>
  );
}

/**
 * Tokens and cost of the session, filling the toolbar's middle and pushing the buttons right. Context lives
 * in the header's context bar (usage.md §1.3), never estimated here.
 */
function UsageText(props: { sessionId: string }): ReactNode {
  const usage = useBizzi((s) => s.timelines[props.sessionId]?.usage ?? null);
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-3 truncate px-2 text-[11px] text-muted">
      {usage ? (
        <>
          <span className="hidden sm:inline" title="input / output tokens">
            {formatTokens(usage.inputTokens)} in · {formatTokens(usage.outputTokens)} out
          </span>
          {usage.cacheReadTokens ? <span className="hidden md:inline">{formatTokens(usage.cacheReadTokens)} cached</span> : null}
          {usage.costUsd !== undefined ? <span>{formatCost(usage.costUsd)}</span> : null}
        </>
      ) : null}
    </div>
  );
}
