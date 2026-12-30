// Clicks on the HTML file links in a reply (spec §11.5; lib/markdown.ts makes them). On the desktop app the
// shell opens the file, or a copy of it when the session runs on another machine. Everywhere else, only its
// path can be copied: agent-written HTML never runs on bizzi's own origin.
import { useMemo } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import type { BizziClient, BizziStore } from '@bizzi/client';
import { BizziError } from '@bizzi/protocol';
import { copyText, openMenu, showToast } from '../../app/contextMenu.ts';
import type { MenuItem, ToastAction } from '../../app/contextMenu.ts';
import { useBizziContext } from '../../app/context.tsx';
import { HTML_FILE_ATTR, failureText, fileName, planHtmlFile, revealLabel } from '../../lib/htmlFiles.ts';
import type { HtmlFilePlan, HtmlFileResult } from '../../lib/htmlFiles.ts';

/**
 * Largest file copied from another machine. A hub or node drops a connection with more than 16 MB waiting to
 * be sent, and JSON escaping can double the text.
 */
const MAX_COPY_MB = 6;

interface Planned {
  plan: HtmlFilePlan;
  machineId: string;
  workspaceId: string;
  machine: string;
}

async function planFor(store: BizziStore, sessionId: string, path: string): Promise<Planned | null> {
  const s = store.getState();
  const session = s.sessions[sessionId];
  const ws = session && s.workspaces?.[session.workspaceId];
  if (!session || !ws) return null;
  const bridge = window.bizzi?.htmlFiles;
  // The window may show a hub: the session is on this computer only when the app's own core says it has that id.
  const sameMachine = (await bridge?.machineId()) === session.machineId;
  const container = ws.kind === 'container';
  // `~` is the home folder on the session's machine; this computer's app fills in its own.
  const home =
    bridge && !sameMachine && !container && /^~[\\/]/.test(path)
      ? await store.browseDirs({ machineId: session.machineId }).then(
          (r) => r.home,
          () => undefined,
        )
      : undefined;
  const plan = planHtmlFile(path, {
    app: bridge ? 'ok' : window.bizzi ? 'old' : 'none',
    sameMachine,
    container,
    root: ws.path,
    ...(home ? { home } : {}),
  });
  return { plan, machineId: session.machineId, workspaceId: ws.id, machine: s.machines[session.machineId]?.name ?? 'its machine' };
}

function copyAction(path: string): ToastAction {
  return { label: 'Copy path', run: () => void copyText(path, 'path').catch(() => showToast("Couldn't copy the path", 'err')) };
}

function report(path: string, r: HtmlFileResult): void {
  if (!r.ok) showToast(failureText(fileName(path), r), 'err', r.reason === 'missing' ? undefined : copyAction(path));
}

async function openPlanned(client: BizziClient, p: Planned): Promise<void> {
  const { plan } = p;
  const name = fileName(plan.path);
  if (plan.kind === 'copy') {
    const why = {
      'no-app': `Open ${name} from the bizzi desktop app`,
      'old-app': `Update the bizzi app to open ${name}`,
      outside: `${name} is on ${p.machine}, outside the workspace`,
      container: `${name} is in the session's container`,
    }[plan.why];
    showToast(why, 'ok', copyAction(plan.path));
    return;
  }
  const bridge = window.bizzi?.htmlFiles;
  if (!bridge) return;
  if (plan.kind === 'local') return report(plan.path, await bridge.open({ machineId: p.machineId, path: plan.path }));
  let file;
  try {
    file = await client.request('fs.read', { workspaceId: p.workspaceId, path: plan.rel, maxBytes: MAX_COPY_MB * 1024 * 1024 }, { timeoutMs: 120_000 });
  } catch (e) {
    if (e instanceof BizziError && e.code === 'not_found') return report(plan.path, { ok: false, reason: 'missing' });
    throw e;
  }
  if (file.truncated) {
    showToast(`${name} is over ${MAX_COPY_MB} MB, too big to copy from ${p.machine}`, 'err', copyAction(plan.path));
    return;
  }
  const r = await bridge.openCopy({ name, content: file.content, encoding: file.encoding });
  if (r.ok) showToast("Opened a copy, without the images, styles or scripts next to it", 'ok', copyAction(plan.path));
  else report(plan.path, r);
}

const fail = (e: unknown): void => showToast(e instanceof Error ? e.message : String(e), 'err');

/** Opens the HTML file at `path` (as the agent wrote it), or says why it can't be. */
export function openHtmlFile(store: BizziStore, client: BizziClient, sessionId: string, path: string): void {
  void planFor(store, sessionId, path)
    .then((p) => p && openPlanned(client, p))
    .catch(fail);
}

/** The menu of an HTML file; `extra` goes at its end. */
export function openHtmlFileMenu(store: BizziStore, client: BizziClient, sessionId: string, path: string, at: { x: number; y: number }, extra: MenuItem[] = []): void {
  void planFor(store, sessionId, path)
    .then((p) => {
      if (!p) return;
      const { plan } = p;
      const items: MenuItem[] = [];
      if (plan.kind !== 'copy') items.push({ label: plan.kind === 'local' ? 'Open' : 'Open a copy', icon: 'file', onSelect: () => openPlanned(client, p) });
      items.push({ label: 'Copy path', icon: 'copy', onSelect: () => copyText(plan.path, 'path') });
      if (plan.kind === 'local')
        items.push({
          label: revealLabel(window.bizzi?.platform),
          icon: 'folder',
          onSelect: async () => {
            const r = await window.bizzi?.htmlFiles?.reveal({ machineId: p.machineId, path: plan.path });
            if (r) report(plan.path, r);
          },
        });
      openMenu({ ...at, title: fileName(plan.path), items: [...items, ...extra] });
    })
    .catch(fail);
}

/** Handlers for the element around a rendered reply. */
export function useHtmlFileLinks(sessionId: string): {
  onClick: (e: MouseEvent) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  onContextMenu: (e: MouseEvent) => void;
} {
  const { store, client } = useBizziContext();
  return useMemo(() => {
    const pathAt = (e: { target: EventTarget }): string | null =>
      e.target instanceof Element ? (e.target.closest(`[${HTML_FILE_ATTR}]`)?.getAttribute(HTML_FILE_ATTR) ?? null) : null;
    return {
      onClick: (e) => {
        const path = pathAt(e);
        // Dragging over a link to select its text isn't a click on it.
        if (path && (window.getSelection()?.isCollapsed ?? true)) openHtmlFile(store, client, sessionId, path);
      },
      onKeyDown: (e) => {
        const path = e.key === 'Enter' ? pathAt(e) : null;
        if (!path) return;
        e.preventDefault();
        openHtmlFile(store, client, sessionId, path);
      },
      onContextMenu: (e) => {
        const path = pathAt(e);
        if (!path) return;
        e.preventDefault();
        openHtmlFileMenu(store, client, sessionId, path, { x: e.clientX, y: e.clientY });
      },
    };
  }, [store, client, sessionId]);
}
