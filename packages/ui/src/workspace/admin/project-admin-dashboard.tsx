'use client';

/**
 * /workspaces/[id]/admin/<section> — Workspace settings, the one settings
 * surface per workspace (Workspaces ux.md section 4).
 *
 * One page, one rail in four groups (`WORKSPACE_SETTINGS_GROUPS`):
 *
 *  - **Workspace**: General, Branding, Git repo, Sandbox templates, Feature
 *    flags, API keys. General and Git repo are project panes that also carry
 *    the account's security policy and GitHub connections.
 *  - **Library**: the GLOBAL variant of every library page (Connectors,
 *    Secrets, Skills, Drives, Apps, Triggers, Models, Repo). A page below a
 *    section (a connector, `/admin/connectors/<app>`) renders in that
 *    section's pane through `content`.
 *  - **People** and **Billing**: the account hub's panes, which the host
 *    passes as `hostSections.account` (they live in `apps/web`). A workspace
 *    is one account and its project, so these are the workspace's people and
 *    billing.
 *
 * Who sees what does not change. A project row follows the rule its own
 * surface applied: the page gate `project.settings.write`, then
 * `capabilityAccess` (a library) or `isCustomizeSectionVisible` (a setting).
 * An account row follows the account hub's rule (`useAccountHubAccess`), for
 * a caller who is a member of the workspace's account. Nothing renders until
 * those probes, the `drives` flag and the project row answer, so a row never
 * appears and then leaves. A caller with no row at all sees "no access".
 *
 * The section is the path segment (`projectAdminHref`); `/admin` alone opens
 * General, else the first row the caller may open. Only the active section
 * mounts, each a lazy chunk. A section this caller cannot open, or a legacy
 * `?section=`, is rewritten to the section that opened.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, type ComponentType, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import type { AccountSection } from '../../internal/account-hub/sections';
import { invalidatePermissionProbes, qk } from '@kortix/sdk/react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import {
  SETTINGS_PAGE_COLUMN_CLASS,
  SettingsPageHeader,
  SettingsPageTitleProvider,
} from '../../primitives/settings-section-header';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { CapabilitiesSkeleton } from '../../customize/shared/capability-skeleton';

import { EmbeddedAccountHubProvider } from '../../internal/account-hub/account-hub-location';
import { AccountHubSheetProvider } from '../../internal/account-hub/hub-sheet';

import { useIsMobile } from '../../internal/hooks';
import { RAIL_HORIZONTAL_ROW_CLASS } from '../../internal/components/nav-rail';
import { SettingsNavProvider } from '../../internal/layout/settings-nav-context';
import { withStaleChunkRecovery } from '../../internal/lib/chunk-reload';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../internal/lib/utils';
import { useSettingsPanelStore } from '../../internal/stores/settings-panel-store';
import { useWorkspaceSettingsRailStore } from '../../internal/stores/workspace-settings-rail-store';
import { useSettingsSearchLanding } from './settings-search-landing';
import { railFromGroups, useWorkspaceSettingsRailGroups, type RailRow } from './workspace-settings-rail';

import { buildProjectAdminNav } from './project-admin-nav';
import {
  ACCOUNT_TAB_FOR_SECTION,
  DEFAULT_PROJECT_ADMIN_SECTION,
  isProjectAdminResource,
  isWorkspaceAccountSection,
  parseProjectAdminSection,
  projectAdminHref,
  RETIRED_SECTIONS,
  WORKSPACE_SETTINGS_GROUPS,
  type ProjectAdminResourceKey,
  type ProjectAdminSectionKey,
  type ProjectAdminSettingsKey,
} from '../../customize/project-settings/project-admin-sections';

export { buildProjectAdminNav } from './project-admin-nav';
export {
  DEFAULT_PROJECT_ADMIN_SECTION,
  parseProjectAdminSection,
  projectAdminHref,
  type ProjectAdminSectionKey,
} from '../../customize/project-settings/project-admin-sections';

/** `slot`: General renders it after the name and icon, before its Danger zone. */
type SectionPage = ComponentType<{ projectId: string; slot?: ReactNode }>;

/**
 * An account pane of the host (`apps/web` renders the account hub's panes).
 * `companion`: drawn under a project pane in the same section (General, Git
 * repo), so it carries no title of its own. `title`: the section label, for a
 * pane that stands alone in a section a project pane would lead.
 */
export type WorkspaceAccountPane = ComponentType<{
  projectId: string;
  accountId: string;
  tab: AccountSection;
  companion: boolean;
  title?: string;
}>;

/** Pages that live in the host app (`apps/web`), passed in by its route. */
export type ProjectAdminHostSections = Partial<Record<'apps', SectionPage>> & {
  /** The account hub's panes. Without it, no account row is listed. */
  account?: WorkspaceAccountPane;
  /** Drawn in General after the name and icon, before the Danger zone (Pause all triggers). */
  generalExtras?: ComponentType<{ projectId: string; accountId: string }>;
};

function lazyPage<M>(load: () => Promise<M>, pick: (mod: M) => SectionPage) {
  return lazy(withStaleChunkRecovery(() => load().then((mod) => ({ default: pick(mod) }))));
}

/* The package's own pages, one lazy chunk each, mounted exactly as their
   Customize routes mount them. */
const RESOURCE_PAGES: Partial<Record<ProjectAdminResourceKey, SectionPage>> = {
  agents: lazyPage(() => import('../../customize/agents/agents-page'), (m) => m.AgentsPage),
  connectors: lazyPage(() => import('../../customize/connectors/connectors-page'), (m) => m.ConnectorsPage),
  skills: lazyPage(() => import('../../customize/skills/skills-page'), (m) => m.SkillsPage),
  drives: lazyPage(() => import('../../customize/agents/agent-drives-section'), (m) => m.AgentDrivesSection),
  triggers: lazyPage(() => import('../../customize/triggers/triggers-page'), (m) => m.TriggersPage),
  events: lazyPage(() => import('../../customize/triggers/events/events-page'), (m) => m.EventsPage),
  evals: lazyPage(() => import('../../customize/evals/evals-page'), (m) => m.EvalsPage),
  'eval-datasets': lazyPage(() => import('../../customize/evals/eval-datasets-page'), (m) => m.EvalDatasetsPage),
  'eval-tasks': lazyPage(() => import('../../customize/evals/eval-tasks-page'), (m) => m.EvalTasksPage),
  'eval-jobs': lazyPage(() => import('../../customize/evals/eval-jobs-page'), (m) => m.EvalJobsPage),
  models: lazyPage(() => import('../../customize/models/models-page'), (m) => m.ModelsPage),
  secrets: lazyPage(() => import('../../customize/secrets/secrets-page'), (m) => m.SecretsPage),
  repo: lazyPage(() => import('../layout/project-files-view'), (m) => m.ProjectFilesView),
};

/* A host page owns a full-viewport root (`AppsView` is `h-svh`). Inside this
   pane that box would overflow by the header's height and clip its last row,
   so the pane bounds its direct child to the pane's own height. */
const HOST_PANE_CLASS = '*:h-full';

/* The Settings page's panes, mounted with the same props and in the same
   order `ProjectSettingsSectionPane` mounts them. */
const SETTINGS_PAGES: Record<ProjectAdminSettingsKey, SectionPage> = {
  general: lazyPage(() => import('../../customize/settings/tabs/general-tab'), (m) => {
    const { GeneralTab } = m;
    return function GeneralSection(props) {
      return <GeneralTab {...props} part="settings" />;
    };
  }),
  'danger-zone': lazyPage(() => import('../../customize/settings/tabs/general-tab'), (m) => {
    const { GeneralTab } = m;
    return function DangerZoneSection({ projectId }) {
      return <GeneralTab projectId={projectId} part="danger" />;
    };
  }),
  git: lazyPage(() => import('../../customize/sections/view/git-view'), (m) => {
    const { GitView } = m;
    return function GitSection({ projectId }) {
      const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
      return (
        <div className="mx-auto w-full max-w-2xl space-y-8">
          <SettingsPageHeader
            title={tI18nComplete.raw('text95ddc9c4dfd3')}
            description={tI18nComplete.raw('texte0d7209f4c07')}
          />
          <GitView projectId={projectId} />
        </div>
      );
    };
  }),
  sandbox: lazyPage(
    () =>
      Promise.all([
        import('../../customize/settings/tabs/sandbox-tab'),
        import('../../customize/settings/tabs/snapshots-tab'),
      ]),
    ([sandbox, snapshots]) => {
      const { SandboxTab } = sandbox;
      const { SnapshotsTab } = snapshots;
      return function SandboxSection({ projectId }) {
        return (
          <div className="space-y-8">
            <SandboxTab projectId={projectId} />
            <SnapshotsTab projectId={projectId} />
          </div>
        );
      };
    },
  ),
  'feature-flags': lazyPage(
    () => import('../../customize/settings/tabs/experimental-tab'),
    (m) => m.ExperimentalTab,
  ),
};

const NO_HOST_SECTIONS: ProjectAdminHostSections = {};

export function ProjectAdminDashboard({
  projectId,
  section,
  content,
  hostSections = NO_HOST_SECTIONS,
}: {
  projectId: string;
  /** The `/admin/<section>` segment. Absent: General, else the first section the caller may open. */
  section?: string;
  /** A page below the section (`/admin/connectors/<app>`), shown in its pane. */
  content?: ReactNode;
  hostSections?: ProjectAdminHostSections;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tSettings = useI18nTranslations('workspaces.settings');
  const isMobile = useIsMobile();
  const searchParams = useUiSearchParams();
  const router = useUiRouter();
  const queryClient = useQueryClient();

  // The rail's rows, by the rule the sidebar's Customize list shares (`workspace-settings-rail.tsx`).
  const { groups, settled, accessCheckFailed, accountId, isAccountMember } = useWorkspaceSettingsRailGroups(projectId, {
    account: !!hostSections.account,
    apps: !!hostSections.apps,
  });
  const accountPane = hostSections.account;

  // The sections of this page; a link-out row (Capture) is never active.
  const rows = groups.flatMap((group) => group.rows).filter((row) => !row.href);
  const linkOut = groups.flatMap((group) => group.rows).find((row) => row.href && row.key === section);

  // A section named in the URL but not listed for this caller falls back to
  // General, else the first listed row, so a stale link lands on a real pane.
  // A legacy `?section=` still names one.
  const named = section ?? searchParams.get('section');
  const requested = parseProjectAdminSection(named);
  const active: ProjectAdminSectionKey | undefined =
    (requested && rows.some((r) => r.key === requested) ? requested : undefined) ??
    (rows.some((r) => r.key === DEFAULT_PROJECT_ADMIN_SECTION) ? DEFAULT_PROJECT_ADMIN_SECTION : rows[0]?.key);
  const activeRow = rows.find((row) => row.key === active);

  // The rail is final once `settled`: move a legacy `?section=` or a fallen-
  // back segment onto `/admin/<section>`, so a copied link names the pane on
  // screen. A page below a section (`content`) keeps its own URL. The query
  // (a drill-down such as `?accountMember=`) survives the move.
  const legacyQuery = searchParams.get('section') !== null;
  const retired = named !== null && named !== undefined && RETIRED_SECTIONS.includes(named);
  useEffect(() => {
    // A retired section (Tools, Extensions) is switched per agent: open the Agents list.
    if (retired) {
      router.replace(capabilityTabHref(projectId, 'agent'));
      return;
    }
    // `/admin/capture` opens the Capture area the row links to.
    if (linkOut?.href) {
      router.replace(linkOut.href);
      return;
    }
    if (!settled || !active || content) return;
    if (!legacyQuery && named === active) return;
    const query = new URLSearchParams(searchParams.toString());
    query.delete('section');
    router.replace(projectAdminHref(projectId, active, Object.fromEntries(query.entries())));
  }, [retired, linkOut, settled, active, named, legacyQuery, content, projectId, router, searchParams]);

  // A narrow window shows the rail as one horizontal strip. Scroll the
  // selected row into it, so a section opened from a link, the palette or a
  // click on a partly hidden row is visible. Only the strip scrolls, never the page.
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    if (!isMobile || !settled || !strip) return;
    const tab = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!tab) return;
    const stripBox = strip.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    if (tabBox.left >= stripBox.left && tabBox.right <= stripBox.right) return;
    strip.scrollLeft += tabBox.left - stripBox.left - (stripBox.width - tabBox.width) / 2;
  }, [isMobile, settled, active]);

  // Publish the rail: the project sidebar drills into it (Back, then these
  // groups). On the desktop the rail lives only there, open or closed with
  // the sidebar: the page never draws a second one.
  const setRail = useWorkspaceSettingsRailStore((s) => s.setRail);
  useEffect(() => {
    // The gate probe failed: publish no rows, so the sidebar shows Back
    // beside the error instead of a skeleton that never ends.
    if (accessCheckFailed) {
      setRail({ projectId, groups: [], footer: null, active: undefined });
      return;
    }
    if (!settled) return;
    setRail(railFromGroups(projectId, groups, (id) => tSettings(`groups.${id}`), active));
  }, [accessCheckFailed, settled, groups, active, projectId, setRail, tSettings]);

  // A settings search result scrolls to the card it names once its pane renders.
  const mainRef = useRef<HTMLElement>(null);
  useSettingsSearchLanding(projectId, settled ? active : undefined, mainRef);

  const membersTab = useSettingsPanelStore((s) => s.membersTab);
  const navigateTo = useCallback((href: string) => router.push(href), [router]);
  const settingsNav = useMemo(
    () =>
      buildProjectAdminNav({
        projectId,
        section: active ?? DEFAULT_PROJECT_ADMIN_SECTION,
        membersTab,
        accountId,
        navigateTo,
      }),
    [projectId, active, membersTab, accountId, navigateTo],
  );

  // The gate probe failed: say so once, instead of guessing either way.
  if (accessCheckFailed) {
    return (
      <AdminAccessCheckFailed
        onRetry={() => {
          void invalidatePermissionProbes(queryClient, { accountId });
          void queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
        }}
      />
    );
  }

  if (settled && rows.length === 0) {
    return <AdminAccessDenied projectId={projectId} />;
  }

  const ProjectPage =
    !active || isWorkspaceAccountSection(active)
      ? null
      : isProjectAdminResource(active)
        ? (RESOURCE_PAGES[active] ?? hostSections[active as 'apps'] ?? null)
        : active === 'capture'
          ? null
          : SETTINGS_PAGES[active];
  const accountTab = active ? ACCOUNT_TAB_FOR_SECTION[active] : undefined;
  const AccountPage = activeRow?.account && accountTab && accountId ? accountPane : undefined;
  const title = tSettings('title');
  // The account half of a project section (General, Git repo).
  const GeneralExtras = hostSections.generalExtras;
  const companionPane =
    active === 'general' && GeneralExtras && accountId && isAccountMember ? (
      <GeneralExtras projectId={projectId} accountId={accountId} />
    ) : AccountPage && accountTab && accountId ? (
      <EmbeddedAccountHubProvider value={{ accountId, tab: accountTab }}>
        <AccountPage projectId={projectId} accountId={accountId} tab={accountTab} companion />
      </EmbeddedAccountHubProvider>
    ) : null;

  return (
    <SettingsNavProvider value={settingsNav}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {isMobile ? (
          // The frame's title bar names the panel; this row is the rail only.
          <nav aria-label={title} className="border-border bg-background flex shrink-0 flex-col border-b">
            <FadedScrollArea ref={stripRef} orientation="horizontal" fadeColor="from-background" className="min-w-0 flex-1 py-2">
              {settled ? (
                <div className="flex w-fit items-center gap-2">
                  <Tabs value={active} className="w-fit">
                    <TabsList orientation="horizontal" className="w-fit">
                      {groups.flatMap((group) => group.rows).map((row) => (
                        <RailTrigger key={row.key} projectId={projectId} row={row} />
                      ))}
                    </TabsList>
                  </Tabs>
                </div>
              ) : (
                <Skeleton className="mx-3 h-7 w-64 rounded-md" />
              )}
            </FadedScrollArea>
          </nav>
        ) : null}

        <main ref={mainRef} className="bg-background flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {settled && active && activeRow && (ProjectPage || AccountPage) ? (
            // Every page header in the pane reads its title from the rail row,
            // so the page is named exactly like the row that opened it. A page
            // below a section (a connector) names itself.
            <SettingsPageTitleProvider value={content ? null : activeRow.label}>
              <Suspense key={active} fallback={<CapabilitiesSkeleton />}>
                {isProjectAdminResource(active) && ProjectPage ? (
                  <div
                    className={cn(
                      'flex min-h-0 flex-1 flex-col overflow-hidden',
                      active === 'apps' && HOST_PANE_CLASS,
                    )}
                  >
                    {content ?? <ProjectPage projectId={projectId} />}
                  </div>
                ) : (
                  // Bounded, not scrolling: the account panes' split sheet
                  // (Invite, New key) splits this column, and the page and the
                  // sheet each scroll inside their own half.
                  <div className="min-h-0 flex-1">
                    <AccountHubSheetProvider>
                      {activeRow.project && ProjectPage ? (
                        <div className={SETTINGS_PAGE_COLUMN_CLASS}>
                          <div className="flex w-full max-w-2xl flex-col space-y-6">
                            {/* General places the account half before its
                                Danger zone; every other section appends it. */}
                            {active === 'general' ? (
                              <ProjectPage projectId={projectId} slot={companionPane} />
                            ) : (
                              <>
                                <ProjectPage projectId={projectId} />
                                {companionPane}
                              </>
                            )}
                          </div>
                        </div>
                      ) : AccountPage && accountTab && accountId ? (
                        <EmbeddedAccountHubProvider value={{ accountId, tab: accountTab }}>
                          <AccountPage
                            projectId={projectId}
                            accountId={accountId}
                            tab={accountTab}
                            companion={false}
                            title={isWorkspaceAccountSection(active) ? undefined : activeRow.label}
                          />
                        </EmbeddedAccountHubProvider>
                      ) : null}
                    </AccountHubSheetProvider>
                  </div>
                )}
              </Suspense>
            </SettingsPageTitleProvider>
          ) : (
            <CapabilitiesSkeleton />
          )}
        </main>
      </div>
    </SettingsNavProvider>
  );
}

/* ------------------------------------------------------------------ rail */

/** One row: a real link inside the trigger, since the section is URL state. */
function RailTrigger({
  projectId,
  row,
}: {
  projectId: string;
  row: RailRow;
}) {
  const Glyph = row.icon;
  return (
    <TabsTrigger value={row.key} asChild className={RAIL_HORIZONTAL_ROW_CLASS}>
      <Link href={row.href ?? projectAdminHref(projectId, row.key)} prefetch>
        <Glyph className="size-4 shrink-0" />
        <span>{row.label}</span>
      </Link>
    </TabsTrigger>
  );
}

/* ----------------------------------------------------------------- states */

function AdminAccessDenied({ projectId }: { projectId: string }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  // The voice rule for a refused action (voice-and-tone.md section 4): name
  // the grant in mono once, then say who can grant it.
  const [beforeGrant, afterGrant] = tI18nComplete.raw('textb24d48611918').split('{grant}');
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-8">
      <EmptyState
        size="sm"
        title={tI18nComplete.raw('text078931e34187')}
        description={
          <>
            {beforeGrant}
            <code className="font-mono">{PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE}</code>
            {afterGrant}
          </>
        }
        action={
          <Button asChild variant="outline" size="sm">
            <Link href={`/workspaces/${projectId}`}>{tI18nComplete.raw('text37737d817d12')}</Link>
          </Button>
        }
      />
    </div>
  );
}

function AdminAccessCheckFailed({ onRetry }: { onRetry: () => void }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-8">
      <ErrorState
        size="sm"
        title={tI18nComplete.raw('text9eebeabf6094')}
        description={tI18nComplete.raw('texta0c2cc1374d9')}
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            {tI18nComplete.raw('textd8b8392e2c54')}
          </Button>
        }
      />
    </div>
  );
}
