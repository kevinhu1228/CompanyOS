'use client';

import { ProjectAppsNavItem } from './footer/project-apps-nav';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { ProjectCalendarNavItem } from './footer/project-calendar-nav';
import { ProjectGoalsNavItem } from './footer/project-goals-nav';
import { ProjectFilesNavItem } from './footer/project-files-nav';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { PinnableRow, type PinnablePage } from './rail-pins';
import {
  CustomizeGlyph,
  useCapabilityAccess,
} from '../../internal/layout/project-settings-nav';
import { isProjectAdminPath, useOpenNewAgent } from '../../internal/layout/project-capability-nav';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useIsMobile } from '../../internal/hooks';
import { useTranslations } from '../../i18n';
import { PlusIcon } from '@phosphor-icons/react';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { adminPath } from '../../lib/routes';

/**
 * The nav rows under New session, in one fixed order. Each row applies its
 * own flag and permission gate and renders nothing when the project does not
 * offer it. Spaces are the channel sidebar under the `chat` flag
 * (project-spaces-nav.tsx).
 *
 * `review` is first: it is the one row that counts what waits on you (change
 * requests, agent questions, approvals), as Review is first in the Spaces
 * list and a top row of the mobile drawer.
 *
 * `apps` is the one library of Apps and artifacts (KRTX-5370): its page has a
 * tab per type, so there is no Artifacts row beside it.
 *
 * `bots` (`kortix_bot`) leads: the Bot is the point of contact. The icon rail
 * (`sidebar_rail`) draws its own Bots button, so its More menu leaves it out.
 */
const NAV_ROWS = ['bots', 'review', 'customize', 'files', 'apps', 'calendar', 'goals'] as const;
type NavRowId = (typeof NAV_ROWS)[number];

/** `review={false}`: the host shows the Review row elsewhere (`chat` on: first in `ProjectSpacesNav`). */
export function ProjectNavItems({
  projectId,
  review = true,
  bots = true,
  customize = true,
  pin,
  counts = true,
}: {
  projectId: string;
  review?: boolean;
  /** False: the host shows the Bots row elsewhere (`chat` on: first in `ProjectSpacesNav`; the icon rail: its own button). */
  bots?: boolean;
  /** False: Customize has its own control (the icon rail's, `sidebar_rail`). */
  customize?: boolean;
  /** The rail's More menu: each row gets a pin button that shows the page on the rail. */
  pin?: { pins: readonly PinnablePage[]; toggle: (id: PinnablePage) => void };
  /** False (the rail's More menu): no count badges. */
  counts?: boolean;
}) {
  return (
    <>
      {NAV_ROWS.filter((id) => (review || id !== 'review') && (customize || id !== 'customize') && (bots && !pin ? true : id !== 'bots')).map((id) =>
        pin && id !== 'customize' && id !== 'bots' ? (
          <PinnableRow key={id} pinned={pin.pins.includes(id)} onToggle={() => pin.toggle(id)}>
            <NavItem id={id} projectId={projectId} counts={counts} />
          </PinnableRow>
        ) : (
          <NavItem key={id} id={id} projectId={projectId} counts={counts} />
        ),
      )}
    </>
  );
}

/**
 * Review, for the people who decide: the caller may read Review and act on
 * it (approve a change request, answer an agent). The Customize access rule's
 * `review` tab, the rule the mobile drawer's Review row applies too.
 */
function ReviewNavEntry({ projectId, counts }: { projectId: string; counts: boolean }) {
  const access = useCapabilityAccess(projectId);
  if (!access.settled || !access.tabs.includes('review')) return null;
  return <ProjectReviewNavItem projectId={projectId} bare={!counts} />;
}

/**
 * Customize, for the people who may configure the project: one link into
 * Workspace settings, on Agents when the caller may read them (Customize is
 * agent-centric). Since 2026-11-08 Customize IS that panel, so there is no
 * disclosure here: the panel's rail lists Agents, Models, Skills and the
 * rest. Review is its own row (`ReviewNavEntry`). On hover, the row's right
 * edge holds + (New agent). Absent when the caller may open no capability page.
 */
function CustomizeNavEntry({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const tTabs = useTranslations('agentEditor.tabs');
  const pathname = useUiPathname();
  const access = useCapabilityAccess(projectId);
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE).allowed === true;
  const openNewAgent = useOpenNewAgent();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();

  if (!access.settled || access.tabs.length === 0) return null;
  const hasAgents = access.tabs.includes('agent');
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenuItem className="group/customize">
      <SidebarMenuButton asChild isActive={isProjectAdminPath(pathname)} className="text-sidebar-foreground pr-8">
        {/* Prefetched: the sidebar swaps to the panel's rail on the click,
            and the page should be there when the swap lands. */}
        {/* `data-kx-settings-entry`: the desktop tab strip sends this link to
            the settings tab you were last in (apps/web desktop-tabs-gate.tsx). */}
        <Link
          href={hasAgents ? adminPath(projectId, 'agents') : adminPath(projectId)}
          prefetch
          onClick={close}
          data-kx-settings-entry=""
        >
          <span className="shrink-0">
            <CustomizeGlyph />
          </span>
          <span className="truncate">{t('customize')}</span>
        </Link>
      </SidebarMenuButton>
      {hasAgents && canCreate && openNewAgent ? (
        <Hint side="top" label={tTabs('newAgent')}>
          <Button
            variant="secondary"
            size="icon-xs"
            type="button"
            aria-label={tTabs('newAgent')}
            className="absolute top-1/2 right-1 -translate-y-1/2 opacity-100 transition-opacity group-focus-within/customize:opacity-100 group-hover/customize:opacity-100 md:opacity-0"
            onClick={() => {
              close();
              openNewAgent();
            }}
          >
            <PlusIcon className="size-4" />
          </Button>
        </Hint>
      ) : null}
    </SidebarMenuItem>
  );
}

function NavItem({ id, projectId, counts }: { id: NavRowId; projectId: string; counts: boolean }) {
  switch (id) {
    case 'bots':
      return <ProjectBotsNavItem projectId={projectId} />;
    case 'review':
      return <ReviewNavEntry projectId={projectId} counts={counts} />;
    case 'customize':
      return <CustomizeNavEntry projectId={projectId} />;
    case 'apps':
      return <ProjectAppsNavItem projectId={projectId} />;
    case 'files':
      return <ProjectFilesNavItem projectId={projectId} showCount={counts} />;
    case 'calendar':
      return <ProjectCalendarNavItem projectId={projectId} />;
    case 'goals':
      return <ProjectGoalsNavItem projectId={projectId} />;
  }
}
