// The Links tab (spec §11.5): what the agent's replies link to, so it can be opened without scrolling back.
import { useEffect, useMemo, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { shallowEqual } from '@bizzi/client';
import type { MessageItem } from '@bizzi/client';
import { copyText, openMenu } from '../../app/contextMenu.ts';
import type { MenuItem } from '../../app/contextMenu.ts';
import { useBizzi, useBizziContext } from '../../app/context.tsx';
import { navigate } from '../../app/hooks.ts';
import { requestJump } from '../../app/jump.ts';
import { Icon } from '../../components/icons.tsx';
import type { IconName } from '../../components/icons.tsx';
import { Empty, IconButton, Spinner } from '../../components/ui.tsx';
import { formatDateTime, formatRelative } from '../../lib/format.ts';
import { HTML_FILE_ATTR } from '../../lib/htmlFiles.ts';
import type { MarkdownRef } from '../../lib/markdown.ts';
import { linkMessages, sessionLinks } from '../../lib/sessionLinks.ts';
import type { LinkGroup, SessionLink } from '../../lib/sessionLinks.ts';
import { openHtmlFile, openHtmlFileMenu } from './htmlFileLinks.ts';

type Parse = (text: string) => MarkdownRef[];

const refs = new WeakMap<MessageItem, MarkdownRef[]>();

/** The session's links; null while they're being worked out. */
export function useSessionLinks(sessionId: string): SessionLink[] | null {
  const messages = useBizzi((s) => linkMessages(s.timelines[sessionId]), shallowEqual);
  const root = useBizzi((s) => s.workspaces?.[s.sessions[sessionId]?.workspaceId ?? '']?.path ?? '');
  // The markdown parser isn't in the main bundle; most replies are rendered in a worker.
  const [parse, setParse] = useState<Parse | null>(null);
  const need = messages.length > 0;
  useEffect(() => {
    if (!need) return;
    let alive = true;
    void import('../../lib/markdown.ts').then((m) => alive && setParse(() => m.markdownRefs));
    return () => {
      alive = false;
    };
  }, [need]);
  return useMemo(() => {
    if (!need) return [];
    if (!parse) return null;
    return sessionLinks(messages, root, (m) => {
      let r = refs.get(m);
      if (!r) refs.set(m, (r = parse(m.text)));
      return r;
    });
  }, [need, parse, messages, root]);
}

const GROUPS: readonly { group: LinkGroup; label: string; icon: IconName }[] = [
  { group: 'work', label: 'Pull requests and issues', icon: 'branch' },
  { group: 'files', label: 'Files', icon: 'file' },
  { group: 'web', label: 'Web', icon: 'link' },
];

export function LinksPanel(props: { sessionId: string; links: SessionLink[] | null }): ReactNode {
  const { sessionId, links } = props;
  if (!links)
    return (
      <div className="flex justify-center p-6 text-muted">
        <Spinner />
      </div>
    );
  if (links.length === 0)
    return (
      <div className="h-full overflow-y-auto p-4">
        <Empty icon="link" title="No links yet">
          Pull requests, pages and HTML files the agent links to show up here.
        </Empty>
      </div>
    );
  return (
    <div className="scrollbar-thin flex h-full flex-col gap-4 overflow-y-auto py-3">
      {GROUPS.map(({ group, label, icon }) => {
        const rows = links.filter((l) => l.group === group);
        if (rows.length === 0) return null;
        return (
          <section key={group} aria-label={label}>
            <h3 className="mb-1 px-4 text-xs font-semibold tracking-wide text-muted uppercase">{label}</h3>
            <ul>
              {rows.map((l) => (
                <LinkRow key={l.key} sessionId={sessionId} link={l} icon={icon} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function LinkRow(props: { sessionId: string; link: SessionLink; icon: IconName }): ReactNode {
  const { sessionId, link } = props;
  const { store, client } = useBizziContext();
  const file = link.group === 'files';

  const show = (): void => {
    const target = CSS.escape(link.target);
    const selector = file ? `[${HTML_FILE_ATTR}="${target}"]` : `a[href="${target}"]`;
    // On a narrow window the chat isn't on screen; it jumps once it is.
    if (!requestJump({ sessionId, itemId: link.itemId, selector })) navigate({ name: 'session', sessionId, tab: 'chat' }, { replace: true });
  };
  const menu = (e: MouseEvent): void => {
    e.preventDefault();
    const at = { x: e.clientX, y: e.clientY };
    const showItem: MenuItem = { label: 'Show in conversation', icon: 'chat', onSelect: show };
    if (file) return openHtmlFileMenu(store, client, sessionId, link.target, at, [showItem]);
    openMenu({
      ...at,
      title: link.title,
      items: [
        { label: 'Open', icon: 'external', onSelect: () => void window.open(link.target, '_blank', 'noopener,noreferrer') },
        { label: 'Copy link', icon: 'copy', onSelect: () => copyText(link.target, 'link') },
        showItem,
      ],
    });
  };

  const body = (
    <>
      <Icon name={props.icon} size={15} className="mt-0.5 shrink-0 text-muted" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{link.title}</span>
        <span className="flex gap-2 text-xs text-muted">
          {link.detail ? <span className="min-w-0 truncate">{link.detail}</span> : null}
          <span className="shrink-0" title={formatDateTime(link.ts)}>
            {formatRelative(link.ts)}
          </span>
        </span>
      </span>
    </>
  );
  const main = 'flex min-w-0 flex-1 items-start gap-2.5 py-1.5 pl-4 text-left';
  return (
    <li className="flex items-center gap-1 pr-2 hover:bg-panel-2" onContextMenu={menu}>
      {file ? (
        <button type="button" className={main} title={link.detail} onClick={() => openHtmlFile(store, client, sessionId, link.target)}>
          {body}
        </button>
      ) : (
        <a className={main} href={link.target} title={link.target} target="_blank" rel="noopener noreferrer">
          {body}
        </a>
      )}
      <IconButton icon="chat" label="Show in conversation" onClick={show} />
    </li>
  );
}
