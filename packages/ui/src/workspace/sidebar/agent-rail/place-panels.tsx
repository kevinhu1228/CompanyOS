'use client';

import { isMyKortixAgentName, MY_KORTIX_DISPLAY_NAME } from '@kortix/shared';
import { setProjectAgentPick, useProjectConfig } from '@kortix/sdk/react';
import { CaretRightIcon, DotsThreeIcon, NavigationArrowIcon, type Icon as PhosphorIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { SECTION_ICON, useLocalizedAgentConfigCatalog } from '../../../customize/sections/view/agent-config-sections';
import { useTranslations } from '../../../i18n';
import { AgentMark, agentDisplayName } from '../../../internal/components/agent-mark';
import { isProjectAdminPath } from '../../../internal/layout/project-capability-nav';
import { agentHref } from '../../../internal/lib/capability-tab-routes';
import { useComposerPrefillStore } from '../../../internal/stores/composer-prefill-store';
import { newSessionHref } from '../../../lib/routes';
import { KortixLogo } from '../../../primitives/kortix-logo';
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '../../../primitives/sidebar';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';
import { UiLink as Link, useUiPathname, useUiSearchParams } from '../../../providers/ui-provider';
import { ProjectSessionList } from '../project-session-list';
import {
  AGENT_SETTINGS_MORE,
  AGENT_SETTINGS_ROWS,
  agentSettingsHref,
  currentAgentSettingsKey,
  routePlace,
  type AgentSettingsKey,
  type RailPlace,
} from './place';

/** The panel's title: the agent's mark and name, or Customize. */
export function PlaceTitle({ projectId, place }: { projectId: string; place: RailPlace }) {
  const t = useTranslations('sidebar');
  const config = useProjectConfig(projectId);
  if (place.kind === 'project') {
    return <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{t('customize')}</span>;
  }
  const mine = isMyKortixAgentName(place.name);
  const agent = config?.agents.find((a) => a.name === place.name);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {mine ? (
        <span className="bg-sidebar-accent text-foreground flex size-5 shrink-0 items-center justify-center rounded-sm">
          <KortixLogo variant="icon" size={11} />
        </span>
      ) : (
        <AgentMark slug={place.name} />
      )}
      <span className="text-foreground truncate text-sm font-medium">
        {mine ? MY_KORTIX_DISPLAY_NAME : agentDisplayName(place.name, agent?.title)}
      </span>
    </span>
  );
}

/**
 * An agent's sidebar: New session, the agent's settings right under it
 * (Instructions, Triggers, Connectors, Skills, and a More menu with the
 * rest), then its sessions (pinned first). The rows replace the
 * agent page's own rail. My Kortix is built in and has no page, so it has no
 * settings rows.
 */
export function AgentPlacePanel({
  projectId,
  agentName,
  filterSlot,
  onNavigate,
}: {
  projectId: string;
  agentName: string;
  /** The panel title row's right edge: the session list draws its view options there. */
  filterSlot: HTMLElement | null;
  onNavigate: () => void;
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const pathname = useUiPathname();
  const search = useUiSearchParams();
  const config = useProjectConfig(projectId);
  const openAgentComposer = useAgentComposer(projectId);
  const labelOf = useAgentSettingsLabel();
  const hasPage = !isMyKortixAgentName(agentName) && !!config?.agents.some((a) => a.name === agentName && !a.platform);
  const page = agentHref(projectId, agentName);
  const routed = routePlace(pathname, projectId);
  const onPage = !!routed && routed !== 'session' && routed.kind === 'agent' && routed.name === agentName && isProjectAdminPath(pathname);
  const current: AgentSettingsKey | null = onPage ? currentAgentSettingsKey(search?.toString() ?? '') : null;
  const row = (key: AgentSettingsKey) => (
    <SettingsRow
      key={key}
      href={agentSettingsHref(page, key)}
      label={labelOf(key)}
      icon={SECTION_ICON[key === 'overview' ? 'instructions' : key]}
      active={current === key}
      onNavigate={onNavigate}
    />
  );

  return (
    <>
      <SidebarGroup className="py-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild className="text-sidebar-foreground">
              <Link
                href={newSessionHref(projectId)}
                prefetch
                onClick={() => {
                  openAgentComposer(agentName);
                  onNavigate();
                }}
              >
                <span className="shrink-0">
                  <NavigationArrowIcon className="rotate-90" />
                </span>
                <span>{t('newSession')}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {hasPage ? (
            <>
              {AGENT_SETTINGS_ROWS.map(row)}
              <MoreMenu
                label={tRail('more')}
                active={!!current && AGENT_SETTINGS_MORE.includes(current)}
                rows={AGENT_SETTINGS_MORE.map((key) => ({
                  key,
                  href: agentSettingsHref(page, key),
                  label: labelOf(key),
                  icon: SECTION_ICON[key === 'overview' ? 'instructions' : key],
                  active: current === key,
                }))}
                onNavigate={onNavigate}
              />
            </>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>

      <SidebarGroup className="min-h-0 flex-1 flex-col py-0">
        <ProjectSessionList projectId={projectId} agent={agentName} hideSpaces filterSlot={filterSlot} />
      </SidebarGroup>
    </>
  );
}

/** The name of one settings row: the sidebar's own word where it has one, else the agent page's. */
function useAgentSettingsLabel(): (key: AgentSettingsKey) => string {
  const tRows = useTranslations('sidebar.agentRail.agentRows');
  const catalog = useLocalizedAgentConfigCatalog();
  return (key) => {
    switch (key) {
      case 'overview':
        return tRows('instructions');
      case 'triggers':
      case 'connectors':
      case 'skills':
      case 'apps':
      case 'subagents':
      case 'people':
        return tRows(key);
      default:
        return catalog.sections.find((section) => section.key === key)?.label ?? key;
    }
  };
}

/**
 * Opens the new-session composer on an agent without creating a session. The
 * workspace's remembered pick makes a new composer open on it at once; a
 * one-shot prefill picks it in a composer already on screen and leaves any
 * draft as it is.
 */
export function useAgentComposer(projectId: string): (agentName: string) => void {
  const setPrefill = useComposerPrefillStore((s) => s.setPrefill);
  return (agentName) => {
    setProjectAgentPick(projectId, agentName);
    setPrefill(projectId, '', { options: { agent: agentName }, restoreDraft: true });
  };
}

/**
 * More: the agent's other settings in a menu beside the sidebar, so the
 * sidebar keeps four rows. The row is current while one of its pages is open.
 */
function MoreMenu({
  label,
  active,
  rows,
  onNavigate,
}: {
  label: string;
  active: boolean;
  rows: { key: string; href: string; label: string; icon: PhosphorIcon; active: boolean }[];
  onNavigate: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <SidebarMenuItem>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <SidebarMenuButton isActive={active || open} className="text-sidebar-foreground">
            <span className="shrink-0">
              <DotsThreeIcon weight="bold" />
            </span>
            <span className="flex-1 truncate">{label}</span>
            <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5! shrink-0" />
          </SidebarMenuButton>
        </PopoverTrigger>
        <PopoverContent side="right" align="start" className="w-56 p-1">
          <SidebarMenu>
            {rows.map((row) => (
              <SettingsRow
                key={row.key}
                href={row.href}
                label={row.label}
                icon={row.icon}
                active={row.active}
                onNavigate={() => {
                  setOpen(false);
                  onNavigate();
                }}
              />
            ))}
          </SidebarMenu>
        </PopoverContent>
      </Popover>
    </SidebarMenuItem>
  );
}

function SettingsRow({
  href,
  label,
  icon: Icon,
  active,
  onNavigate,
}: {
  href: string;
  label: string;
  icon: PhosphorIcon;
  active: boolean;
  onNavigate: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} className="text-sidebar-foreground">
        <Link href={href} prefetch={false} onClick={onNavigate} aria-current={active ? 'page' : undefined}>
          <span className="shrink-0">
            <Icon />
          </span>
          <span className="truncate">{label}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
