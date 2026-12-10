import type { ReactNode } from 'react';
import { selectKnowledgeSuggestionCount } from '@bizzi/client';
import { useBizzi } from '../app/context.tsx';
import { Icon } from '../components/icons.tsx';
import type { IconName } from '../components/icons.tsx';
import { Page, PageHeader } from '../components/layout.tsx';
import { Card } from '../components/ui.tsx';
import { routeHref } from '../lib/router.ts';
import type { Route } from '../lib/router.ts';

/**
 * The phone's "More" tab: what you reach for now and then, kept out of the bottom nav (Now · Ask · Machines ·
 * More). Wide screens have these in the sidebar header, so `#/more` opens Settings there.
 */
export function MoreView(): ReactNode {
  const suggestions = useBizzi(selectKnowledgeSuggestionCount);
  const machine = useBizzi((s) => s.machine);
  const role = useBizzi((s) => s.role);
  const version = useBizzi((s) => s.connection.serverVersion);
  return (
    <Page header={<PageHeader title="More" />}>
      <Card className="flex flex-col divide-y divide-border">
        <Row route={{ name: 'knowledge' }} icon="book" label="Knowledge" detail="Rules and memories every agent shares" badge={suggestions > 0 ? `${suggestions} to review` : null} />
        <Row route={{ name: 'settings', section: 'general' }} icon="settings" label="Settings" detail="Appearance, permissions, devices, updates" />
        <Row route={{ name: 'settings', section: 'connection' }} icon="link" label="Connection" detail={`${role === 'hub' ? 'Hub' : 'Node'} ${machine?.name ?? ''}${version ? ` · ${version}` : ''}`} />
      </Card>
    </Page>
  );
}

function Row(props: { route: Route; icon: IconName; label: string; detail: string; badge?: string | null }): ReactNode {
  return (
    <a href={routeHref(props.route)} className="flex min-h-14 items-center gap-3 px-4 py-2 active:bg-panel-2">
      <Icon name={props.icon} size={20} className="shrink-0 text-muted" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{props.label}</span>
        <span className="block truncate text-xs text-muted">{props.detail}</span>
      </span>
      {props.badge ? <span className="shrink-0 rounded-full bg-panel-2 px-2 text-[11px] text-muted">{props.badge}</span> : null}
      <Icon name="chevronRight" size={16} className="shrink-0 text-muted" />
    </a>
  );
}
