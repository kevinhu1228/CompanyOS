'use client';

import { Button } from '@kortix/ui/button';
import { Checkbox } from '@kortix/ui/checkbox';
import { Switch } from '@kortix/ui/switch';
import { plainGrantSwitch } from '@kortix/ui/customize/shared/agent-resource-scope';
import { Badge } from '@kortix/ui/badge';
// Leaf modules, never `customize/agents/agent-page`: that module is the whole
// agent editor, and this screen is also the project-wide `/apps` route.
import { appGrantRows } from '@kortix/ui/customize/agents/agent-apps-grant';
import {
  type AgentGrant,
  GrantModeTabs,
  withCatalog,
  grantOrphans,
  type ResourceScope,
} from '@kortix/ui/customize/shared/agent-resource-scope';
import { CapabilityPageShell } from '@kortix/ui/customize/shared/capability-page-shell';
import { Hint } from '@kortix/ui/hint';

import { ButtonGroup } from '@kortix/ui/button-group';
import { ExpandableSearch } from '@kortix/ui/expandable-search';
import { relativeTime } from '@kortix/ui/internal/lib/relative-time';
import { uiRoutes } from '@kortix/ui';
import { Skeleton } from '@kortix/ui/skeleton';
import { SortMenu, useStoredSort } from '@kortix/ui/sort-menu';
import { errorToast } from '@kortix/ui/toast';

import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { ProjectPageHeader, PROJECT_ACTIONS, useProjectCan } from '@kortix/ui/workspace';
import { useLocale, useTranslations } from '@/i18n/use-translations';

import { useDebounce, cn } from '@kortix/ui';
import { ApiError, createAppAccessSession, type App } from '@kortix/sdk';
import { useAppAccess, useArtifacts, useProjectApps, useProjectTriggers } from '@kortix/sdk/react';
import {
  HardDrivesIcon,
  InfoIcon,
  ListBulletsIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SquaresFourIcon,
} from '@phosphor-icons/react';

import Link from '@/components/site-link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import {
  AppPreview,
  PREVIEW_TILE_ASPECT,
  appCan,
  appStatus,
  cardPreviewApp,
  gridApps,
  hiddenApps,
} from '@kortix/ui/apps';
import { APP_GRID_CONTAINER, APP_GRID_COLUMN_OPTIONS, AppGridColumnsControl, useAppGridColumns, type AppGridColumns } from './app-density';
import { AppDetailModal } from './app-detail';
import {
  ArtifactTile,
  LIBRARY_TABS,
  LibraryTabs,
  artifactKind,
  itemKey,
  itemName,
  itemTimes,
  type LibraryItem,
  type LibraryTab,
} from './apps-library';
import { artifactHref } from '@/features/artifacts/artifact-meta';
import { useDesktopTabsEnabled } from '@/features/desktop-tabs/desktop-tabs-gate';
import { BackgroundApps } from './app-background-list';
export { DEPLOYMENT_COPY, deployNotice, appHost } from '@kortix/ui/apps';
export { AppPreview, AppPreviewOverlay, PREVIEW_SPINNER_DELAY_MS, scheduleSlowPreview, PREVIEW_VIEWPORT_WIDTH, PREVIEW_VIEWPORT_HEIGHT, PREVIEW_TILE_ASPECT, previewScale } from '@kortix/ui/apps';
export { APP_GRID_CONTAINER, APP_GRID_DEFAULT_COLUMNS, APP_GRID_COLUMN_OPTIONS, APP_GRID_COLUMN_ORDER, APP_GRID_COLUMNS_STORAGE_KEY, parseAppGridColumns, type AppGridColumns } from './app-density';

type AppSort = 'activity' | 'name' | 'created';
/** The artifact list route's maximum page. */
const ARTIFACT_PAGE = 200;
/** The page's layout: preview tiles, or one row per App. */
type AppView = 'grid' | 'list';
const APP_VIEWS: AppView[] = ['grid', 'list'];
const APP_SORTS: AppSort[] = ['activity', 'name', 'created'];

/** Apps in the picked order: last change, name, or newest first. */
function sortApps(apps: App[], sort: AppSort): App[] {
  const sorted = [...apps];
  if (sort === 'name') return sorted.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const at = (app: App) => (sort === 'created' ? app.created_at : app.updated_at);
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

/** Apps and artifacts together, in the picked order. */
function sortItems(items: LibraryItem[], sort: AppSort): LibraryItem[] {
  const sorted = [...items];
  if (sort === 'name') return sorted.sort((a, b) => itemName(a).localeCompare(itemName(b), undefined, { sensitivity: 'base' }));
  const at = (item: LibraryItem) => (sort === 'created' ? itemTimes(item).created : itemTimes(item).updated);
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

function AppsControls({
  columns,
  onColumnsChange,
  showColumns,
}: {
  columns: AppGridColumns;
  onColumnsChange: (next: AppGridColumns) => void;
  /**
   * The control only exists to reshape a grid, so it is absent whenever there
   * is no grid — the feature gate, the error state and the empty state each
   * fill the page on their own, and a column picker over any of them is a dead
   * switch. It stays visible over the SKELETON: a control that appears once
   * loading finishes moves the header controls beside it on every page load.
   */
  showColumns: boolean;
}) {
  return showColumns ? (
    <div className="flex shrink-0 items-center">
      <AppGridColumnsControl value={columns} onChange={onColumnsChange} />
    </div>
  ) : null;
}

/**
 * The Apps screen in two variants (the agent editor's resource-page contract,
 * `packages/ui/src/customize/shared/agent-resource-scope.tsx`):
 *
 *  - `global` (default): `/workspaces/<id>/apps`, every App in the project.
 *  - `agent`: the same screen on one agent's page, inside the agent editor's
 *    pane. Every App carries a checkbox that grants it to the agent
 *    (`agents.<name>.apps`, by slug), driven by `grant`; the page's All ·
 *    Specific · None tabs set the mode. Everything else — the grid, the
 *    background list, Add, the detail modal — is the global screen.
 */
export function AppsView({
  projectId,
  surface = { kind: 'global' },
  grant,
  needsAppRead = false,
}: {
  projectId: string;
  surface?: ResourceScope;
  /** Required in `agent` scope: the agent's `apps` grant. */
  grant?: AgentGrant;
  /** Agent scope: the agent's Kortix permissions lack `project.app.read`. */
  needsAppRead?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tAgentApps = useTranslations('agentApps');
  const tAgentScope = useTranslations('agentScope');
  const agentGrant = surface.kind === 'agent' ? grant : undefined;
  const apps = useProjectApps(projectId);
  const searchParams = useSearchParams();
  // Apps own their leaves — the routes assert project.app.write for policy and
  // shape changes and project.app.deploy for anything that changes what the
  // public hostname serves. Gating on a broader settings leaf let a custom role
  // that granted Apps still render read-only, and one that revoked Apps still
  // render the controls.
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_WRITE).allowed === true;
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY).allowed === true;
  // Exec, a volume restore or destroy: project.app.admin.
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  // Create app opens `/apps/new`, whose composer starts a session.
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const newAppHref = `${uiRoutes().project(projectId)}/apps/new`;
  // Which App the detail modal is showing. Held by id, not by object, so a
  // refetch (a lifecycle toggle, a rollback) re-renders the modal against the
  // fresh row instead of a stale copy captured at click time. `?app=<id>`
  // opens one on arrival: the links the CLI prints and the retired
  // `/backends/<id>` routes land here.
  const [openAppId, setOpenAppId] = useState<string | null>(() => searchParams.get('app'));
  // An App opens in its tab only where there are tabs (desktop, flag on).
  const inlineApp = useDesktopTabsEnabled(projectId);
  // A link to `?app=<id>` followed while this page is open (the sidebar Apps
  // card) does not remount it, so the initializer above never sees it. Only a
  // new id opens: the mirror below writes the same key back, and removing it
  // on close is not a request to open anything.
  const requestedAppId = searchParams.get('app');
  useEffect(() => {
    if (requestedAppId) setOpenAppId(requestedAppId);
  }, [requestedAppId]);
  const [gridColumns, setGridColumns] = useAppGridColumns();
  const triggers = useProjectTriggers(projectId);
  // The page's header search and order. The agent editor's pane has no header: its list stays as served.
  const tApps = useTranslations('appsList');
  const tSort = useTranslations('listSort');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useStoredSort<AppSort>('kortix:apps-sort', APP_SORTS, 'activity');
  // The agent editor's pane keeps the grid: its grant switch lives in the tile caption.
  const [storedView, setView] = useStoredSort<AppView>('kortix:apps-view', APP_VIEWS, 'grid');
  const view: AppView = agentGrant ? 'grid' : storedView;
  const sortLabel: Record<AppSort, string> = {
    activity: tSort('lastActivity'),
    name: tSort('name'),
    created: tSort('created'),
  };
  const query = agentGrant ? '' : search.trim().toLowerCase();
  const arrange = (list: App[]) =>
    agentGrant
      ? list
      : sortApps(
          list.filter((app) => !query || app.name.toLowerCase().includes(query) || app.slug.toLowerCase().includes(query)),
          sort,
        );
  const grid = apps.data ? arrange(gridApps(apps.data, canAdmin)) : [];
  const background = apps.data ? arrange(hiddenApps(apps.data, canAdmin)) : [];
  // The project page also lists the artifacts agents publish, a tab per kind.
  // The agent editor's pane grants Apps only: no artifacts, no tabs.
  const [tab, setTab] = useState<LibraryTab>('all');
  // The list route serves at most 200 newest-first and has no cursor. A full
  // list means older artifacts exist: a search then asks the server, as the
  // Artifacts gallery does, so they still match.
  const artifacts = useArtifacts(agentGrant ? null : projectId, { scope: 'all', limit: ARTIFACT_PAGE });
  const listFull = (artifacts.data?.length ?? 0) >= ARTIFACT_PAGE;
  const searched = useArtifacts(listFull && query ? projectId : null, { scope: 'all', q: query, limit: ARTIFACT_PAGE });
  const serverSearch = listFull && !!query;
  const searchSource = serverSearch ? (searched.data ?? []) : (artifacts.data ?? []);
  // The artifact query the page is showing: the list, or the server search over it.
  const artifactQuery = serverSearch ? searched : artifacts;
  const artifactEntries = searchSource
    .filter((artifact) => !query || artifact.title.toLowerCase().includes(query))
    .map((artifact): LibraryItem => ({ type: 'artifact', artifact, kind: artifactKind(artifact) }));
  // A picked kind with nothing left in it (a delete elsewhere) shows All: its tab is gone.
  const kindCount = (key: LibraryTab) =>
    key === 'app' ? (apps.data ? gridApps(apps.data, canAdmin).length : 0) : (artifacts.data ?? []).filter((a) => artifactKind(a) === key).length;
  if (tab !== 'all' && !apps.isLoading && !artifacts.isLoading && kindCount(tab) === 0) setTab('all');
  const showApps = tab === 'all' || tab === 'app';
  const appItems = grid.map((app): LibraryItem => ({ type: 'app', app }));
  const tabArtifacts = artifactEntries.filter((item) => tab === 'all' || (item.type === 'artifact' && item.kind === tab));
  const items: LibraryItem[] = agentGrant
    ? appItems
    : sortItems([...(showApps ? appItems : []), ...tabArtifacts], sort);
  // Which tabs exist: the project's kinds, not what the search leaves.
  const counts = Object.fromEntries(
    LIBRARY_TABS.map((key) => [key, key === 'all' ? 1 : kindCount(key)]),
  ) as Record<LibraryTab, number>;
  const loading = apps.isLoading || (!agentGrant && (artifacts.isLoading || (serverSearch && searched.isLoading)));
  // Apps and artifacts are separate read leaves (`project.app.read`,
  // `project.artifact.read`): on the project page a 403 on one leaves that kind
  // out, and the other still lists. The agent editor's pane lists Apps only.
  const failed = (query: { isError: boolean; error: unknown }) =>
    query.isError && (!!agentGrant || !(query.error instanceof ApiError && query.error.status === 403));
  const appsFailed = failed(apps);
  const artifactsFailed = !agentGrant && failed(artifactQuery);
  const shownBackground = showApps ? background : [];
  const hasApps = (apps.data?.length ?? 0) > 0 || (artifacts.data?.length ?? 0) > 0;
  // Open or closed is the reader's call and survives a reload. Until they
  // choose, it opens only when there is no grid above it to look at instead.
  const backgroundKey = `kortix:apps:background-open:${projectId}`;
  const [backgroundChoice, setBackgroundChoice] = useState<boolean | null>(null);
  // Read after mount: the server render has no storage, and the first client
  // render must match it.
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(backgroundKey);
      if (stored !== null) setBackgroundChoice(stored === '1');
    } catch {
      // Blocked storage: keep the default.
    }
  }, [backgroundKey]);
  const backgroundOpen = backgroundChoice ?? grid.length === 0;
  const setBackgroundOpen = (next: boolean) => {
    setBackgroundChoice(next);
    try {
      window.localStorage.setItem(backgroundKey, next ? '1' : '0');
    } catch {
      // Private window or blocked storage: the choice lasts until reload.
    }
  };
  // `?app=` takes the id or the slug: a trigger run links to its App by slug.
  const openApp = apps.data?.find((item) => item.app_id === openAppId)
    ?? apps.data?.find((item) => item.slug === openAppId)
    ?? null;
  // `?event=<id>`: the App's log opens on that one event (a trigger run's link).
  const focusEventId = searchParams.get('event');
  // Agent scope: the per-App grant control. The grant stores slugs
  // (`appGrantRows`). An App whose access mode admits agents without it is
  // still grantable, and its card says so.
  const grantNeeded = new Set(appGrantRows(apps.data).filter((r) => r.needsGrant).map((r) => r.id));
  // One switch per App in every mode, like every Access view: turning one off
  // under All keeps the rest (`plainGrantSwitch`).
  const grantSwitch = agentGrant?.set
    ? plainGrantSwitch(agentGrant.value, (apps.data ?? []).map((item) => item.slug), agentGrant.set)
    : null;
  const selectFor = (app: App): AppSelect | undefined => {
    if (!grantSwitch) return undefined;
    const control = grantSwitch(app.slug);
    return {
      checked: control.checked ?? false,
      disabled: false,
      onToggle: () => control.onCheckedChange?.(!control.checked),
      label: tI18nComplete('textd4170e74c3b0', { value0: app.name }),
      note: grantNeeded.has(app.slug) ? null : tAgentApps('openWithoutGrant'),
    };
  };
  // Mirror the open App into `?app=` so a reload or a copied link reopens it.
  // Debounced so a fast open/close writes one history entry, not two.
  // `replaceState` touches only the `app` key and does not re-run the route.
  const { debouncedValue: urlAppId } = useDebounce(openAppId, 200);
  useEffect(() => {
    const url = new URL(window.location.href);
    if ((url.searchParams.get('app') ?? null) === urlAppId) return;
    if (urlAppId) url.searchParams.set('app', urlAppId);
    else {
      url.searchParams.delete('app');
      url.searchParams.delete('event');
    }
    window.history.replaceState(window.history.state, '', url);
  }, [urlAppId]);

  useEffect(() => {
    const target = searchParams.get('open_app');
    if (!target || !apps.data) return;
    const app = apps.data.find((item) => item.app_id === target);
    if (!app) return;
    void createAppAccessSession(projectId, app.app_id)
      .then((session) => window.location.replace(session.url))
      .catch((error) =>
        errorToast(error instanceof Error ? error.message : tI18nComplete.raw('texta68c25790cbe')),
      );
  }, [apps.data, projectId, searchParams, tI18nComplete]);

  const controls = (
    <AppsControls
      columns={gridColumns}
      onColumnsChange={setGridColumns}
      showColumns={apps.isLoading || grid.length > 0}
    />
  );
  const body = (
    <>
          {loading ? (
            view === 'list' ? <AppListSkeleton /> : <AppGridSkeleton columns={gridColumns} />
          ) : appsFailed || artifactsFailed ? (
            <ErrorState
              size="sm"
              title={tI18nComplete.raw('text17168ad2af4a')}
              description={(appsFailed ? apps.error : artifactQuery.error)?.message}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    if (appsFailed) void apps.refetch();
                    if (artifactsFailed) void artifactQuery.refetch();
                  }}
                >
                  {tI18nComplete.raw('text942087cc2d41')}
                </Button>
              }
            />
          ) : items.length && view === 'list' ? (
            <AppList projectId={projectId} items={items} onOpen={setOpenAppId} />
          ) : items.length ? (
            /* A gallery grid, sized by the space it has rather than by the
               window (`APP_GRID_COLUMN_OPTIONS`). `gap-y` is larger than `gap-x`
               because each tile's caption hangs BELOW it with no border to
               close it off — an equal gap would let the next row's thumbnail
               crowd the previous row's text. */
            <ul className={cn('grid gap-6', APP_GRID_COLUMN_OPTIONS[gridColumns].grid)}>
              {items.map((item) =>
                item.type === 'app' ? (
                  <AppCard
                    key={itemKey(item)}
                    projectId={projectId}
                    app={item.app}
                    shown={cardPreviewApp(apps.data!, item.app, canAdmin)}
                    onOpen={() => setOpenAppId(item.app.app_id)}
                    select={selectFor(item.app)}
                  />
                ) : (
                  <ArtifactTile key={itemKey(item)} projectId={projectId} artifact={item.artifact} kind={item.kind} />
                ),
              )}
            </ul>
          ) : query && !shownBackground.length ? (
            <EmptyState size="sm" icon={MagnifyingGlassIcon} title={tApps('noMatch')} />
          ) : shownBackground.length ? (
            <p className="text-muted-foreground mb-7 text-sm text-pretty">{tI18nComplete.raw('text0d209cd1f377')}</p>
          ) : (
            <AppsEmptyState createHref={canCreate && !agentGrant ? newAppHref : null} />
          )}
          {shownBackground.length && !apps.isLoading ? (
            <section className={cn(items.length && 'mt-10')} aria-label={tI18nComplete.raw('textea2b8a878841')} data-testid="apps-background">
              <BackgroundApps
                apps={shownBackground}
                triggers={triggers.data?.triggers ?? []}
                open={backgroundOpen}
                onOpenChange={setBackgroundOpen}
                onOpen={setOpenAppId}
                select={agentGrant ? selectFor : undefined}
              />
            </section>
          ) : null}
    </>
  );
  const overlays = (
    <>
      {openApp ? (
        <AppDetailModal
          key={openApp.app_id}
          projectId={projectId}
          app={openApp}
          canWrite={canWrite}
          canDeploy={canDeploy}
          canAdmin={canAdmin}
          focusEventId={focusEventId}
          open
          onOpenChange={(next) => {
            if (!next) setOpenAppId(null);
          }}
        />
      ) : null}
    </>
  );

  // Desktop: an open App takes the page, in its tab under the tab strip, with
  // the sidebar beside it, instead of a sheet over the whole window. Close
  // returns to the grid in the same tab.
  if (openApp && inlineApp && !agentGrant) {
    return (
      <AppDetailModal
        key={openApp.app_id}
        projectId={projectId}
        app={openApp}
        canWrite={canWrite}
        canDeploy={canDeploy}
        canAdmin={canAdmin}
        focusEventId={focusEventId}
        open
        inline
        onOpenChange={(next) => {
          if (!next) setOpenAppId(null);
        }}
      />
    );
  }

  if (agentGrant) {
    // Granted slugs with no App behind them (deleted, or renamed): listed
    // above the grid with a Missing mark, so the grant can be revoked.
    const missing = apps.data ? grantOrphans(agentGrant.value, apps.data.map((app) => app.slug)) : [];
    // Inside the agent editor's pane: the capability shell is the scroller and
    // the heading, the grant mode its filter row. The grid measures the shell's
    // column (`@container/apps`), as it measures the page's column below.
    return (
      <CapabilityPageShell
        wide
        title={tI18nComplete.raw('text89dd748442c1')}
        description={tAgentApps('description')}
        action={<div className="flex shrink-0 items-center">{controls}</div>}
        filters={<GrantModeTabs grant={withCatalog(agentGrant, (apps.data ?? []).map((item) => item.slug))} label={tAgentScope('appsAccess')} />}
      >
        {needsAppRead ? <p className="text-muted-foreground mb-4 text-xs">{tAgentApps('grantNote')}</p> : null}
        {missing.length > 0 ? (
          <section className="mb-6 space-y-2">
            <h2 className="text-sm font-medium">{tAgentScope('missingApps')}</h2>
            <ul className="space-y-1.5">
              {missing.map((slug) => (
                <li key={slug} className="flex min-w-0 items-center gap-3">
                  <Checkbox
                    checked={agentGrant.isGranted(slug)}
                    disabled={agentGrant.mode !== 'specific'}
                    onCheckedChange={() => agentGrant.toggle(slug)}
                    aria-label={tI18nComplete('textd4170e74c3b0', { value0: slug })}
                  />
                  <code className="text-foreground truncate font-mono text-xs">{slug}</code>
                  <Badge variant="destructive" size="xs">
                    {tI18nComplete.raw('text6be36ca49ee8')}
                  </Badge>
                  <span className="text-muted-foreground hidden truncate text-xs sm:block">
                    {tI18nComplete.raw('textfecc36d012be')}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <div className={cn('flex flex-col', APP_GRID_CONTAINER)}>{body}</div>
        {overlays}
      </CapabilityPageShell>
    );
  }

  return (
    // `h-svh`, for the same reason the `(capabilities)` layout carries it:
    // nothing above this box has a definite height (every ancestor from
    // `<body>` down is `min-h-*` or `flex-1 overflow-hidden`), so without one
    // the body below would never have a bound to scroll within and the WINDOW
    // would scroll — taking the header bar with it. Bounded here, the bar needs
    // no `sticky` and no `fixed`: it is a sibling above the only scrolling
    // element on the page, so it structurally cannot move. `svh` (not `dvh`)
    // assumes mobile browser chrome is visible, so the bar can never be pushed
    // under a toolbar that reappears.
    <div className="flex h-svh flex-col overflow-hidden">
      <ProjectPageHeader
        title={tI18nComplete.raw('text89dd748442c1')}
        titleAccessory={
          <Hint label={tI18nComplete.raw('text7af023c43013')}>
            <Link
              href="/docs/developers#apps-reference"
              target="_blank"
              rel="noopener noreferrer"
              prefetch={false}
              aria-label={tI18nComplete.raw('text7af023c43013')}
              className="text-muted-foreground hover:text-foreground flex shrink-0 items-center transition-colors"
            >
              <InfoIcon className="size-3.5" aria-hidden />
            </Link>
          </Hint>
        }
       
      >
        {hasApps ? (
          <>
            <ExpandableSearch
              value={search}
              onValueChange={setSearch}
              label={tApps('search')}
              size="sm"
              buttonVariant="outline"
              className="w-40 sm:w-56"
            />
            <SortMenu
              value={sort}
              onValueChange={setSort}
              options={APP_SORTS.map((mode) => ({ value: mode, label: sortLabel[mode] }))}
              label={tSort('sortBy', { mode: sortLabel[sort] })}
            />
            <AppViewControl value={view} onChange={setView} />
            {canCreate ? (
              <Button asChild size="sm" className="gap-1.5">
                <Link href={newAppHref} prefetch={false}>
                  <PlusIcon className="size-3.5 shrink-0" aria-hidden />
                  {tApps('create')}
                </Link>
              </Button>
            ) : null}
          </>
        ) : null}
      </ProjectPageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* `max-w-7xl px-4` — the gallery's column, and the CONTAINER the grid
            measures itself against (`@container/apps`). Putting the container
            here and not on the scroll box is the point: this is the element
            whose width the tiles actually divide, so it already accounts for
            the cap, the gutter, and the sidebar. `px-4` matches
            `CapabilityPageShell`'s gutter so the grid never presses flush
            against the browser edge.

            `flex min-h-full flex-col` so the one child that asks for height
            gets it: `EmptyState`/`ErrorState` are built on `Empty`, which is
            `flex-1 … justify-center`, and with no bound to grow into they
            collapsed to their own content and clung to the top of a tall,
            otherwise blank page. The grid, the skeleton and the feature gate
            take their natural height and stay at the top, unaffected. */}
        <div
          className={cn(
            'mx-auto flex min-h-full w-full max-w-7xl flex-col px-4 py-6 pb-20 md:px-8',
            APP_GRID_CONTAINER,
          )}
        >
          {hasApps ? (
            <div className="mb-6">
              <LibraryTabs value={tab} onValueChange={setTab} counts={loading ? null : counts} />
            </div>
          ) : null}
          {body}
        </div>
      </div>
      {overlays}
    </div>
  );
}

/**
 * Shape-matched placeholder: same grid, same 16:9 tile, same ONE-line caption
 * hanging below it as `AppCard`. It takes the SAME column count as the real
 * grid — a skeleton laid out three across in front of a grid that resolves to
 * four is a layout shift dressed as a loading state.
 *
 * Nine tiles: three full rows at the default three columns, so the placeholder
 * fills the page it stands in for instead of trailing off half way down it.
 *
 * The second caption bar went when the card's hostname line did. A skeleton
 * taller than the thing it stands in for is a layout shift dressed as a
 * loading state.
 */
function AppGridSkeleton({ columns }: { columns: AppGridColumns }) {
  return (
    <ul className={cn('grid gap-6', APP_GRID_COLUMN_OPTIONS[columns].grid)}>
      {Array.from({ length: 9 }).map((_, index) => (
        <li key={index}>
          <Skeleton className={cn(PREVIEW_TILE_ASPECT, 'w-full rounded-lg')} />
          <Skeleton className="mt-3 h-3.5 w-1/2 rounded-sm" />
        </li>
      ))}
    </ul>
  );
}

/**
 * Nothing here yet — so hand over the exact command that changes that.
 *
 * The old empty state described the feature and stopped, which left the one
 * question it raises ("how do I get an App onto this page?") unanswered on the
 * one screen that has room to answer it. The command is copyable, not prose:
 * `kortix apps deploy .` run in a project directory is the whole path from
 * this screen to a card.
 */
function AppsEmptyState({ createHref }: { createHref: string | null }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tApps = useTranslations('appsList');
  // The header hides Create app while there is nothing to search: the empty
  // state carries it instead, for a viewer who may start a session.
  return (
    <EmptyState
      icon={SquaresFourIcon}
      title={tI18nComplete.raw('textdb4764b8b3e7')}
      description={tI18nComplete.raw('texta7a8d2a5fb25')}
      action={
        createHref ? (
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link href={createHref} prefetch={false}>
              <PlusIcon className="size-3.5 shrink-0" aria-hidden />
              {tApps('create')}
            </Link>
          </Button>
        ) : undefined
      }
    />
  );
}

/** Grid or list: two outline icon buttons, the chosen one filled (as the search and sort beside it). */
function AppViewControl({ value, onChange }: { value: AppView; onChange: (next: AppView) => void }) {
  const tApps = useTranslations('appsList');
  const options = { grid: { label: tApps('viewGrid'), icon: SquaresFourIcon }, list: { label: tApps('viewList'), icon: ListBulletsIcon } };
  return (
    <ButtonGroup aria-label={tApps('viewLabel')}>
      {APP_VIEWS.map((key) => {
        const Glyph = options[key].icon;
        const active = value === key;
        return (
          <Hint key={key} side="bottom" label={options[key].label}>
            <Button
              type="button"
              variant="outline"
              size="icon-base"
              aria-pressed={active}
              aria-label={options[key].label}
              onClick={() => onChange(key)}
              className={active ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}
              data-testid={`apps-view-${key}`}
            >
              <Glyph className="size-4" />
            </Button>
          </Hint>
        );
      })}
    </ButtonGroup>
  );
}

/**
 * List layout: one row per App or artifact: its name, its kind, its state
 * (an App: whether it is up; an artifact: who can see it), and when it last
 * changed. An App row opens the App; an artifact row opens the artifact.
 */
function AppList({ projectId, items, onOpen }: { projectId: string; items: LibraryItem[]; onOpen: (appId: string) => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tApps = useTranslations('appsList');
  const tArtifacts = useTranslations('artifacts');
  const locale = useLocale();
  const row = 'hover:bg-hover focus-visible:bg-hover flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-(--duration-fast) outline-none';
  return (
    <div className="bg-background overflow-hidden rounded-lg border" data-testid="apps-list">
      <div className="text-muted-foreground flex items-center gap-3 border-b px-4 py-2 text-xs" aria-hidden>
        <span className="min-w-0 flex-1">{tApps('columnName')}</span>
        <span className="hidden w-20 shrink-0 sm:block">{tApps('columnKind')}</span>
        <span className="w-28 shrink-0">{tApps('columnStatus')}</span>
        <span className="hidden w-24 shrink-0 text-right md:block">{tApps('columnUpdated')}</span>
      </div>
      <ul className="divide-border divide-y">
        {items.map((item) => {
          const cells =
            item.type === 'app' ? (
              (() => {
                const status = appStatus(item.app, tI18nComplete);
                return (
                  <>
                    <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{item.app.name}</span>
                    <span className="text-muted-foreground hidden w-20 shrink-0 text-xs sm:block">{tApps('kind.app')}</span>
                    <span className="text-muted-foreground flex w-28 shrink-0 items-center gap-1.5 text-xs">
                      {item.app.external_url ? null : <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', status.dot)} />}
                      <span className="truncate">{status.label}</span>
                    </span>
                  </>
                );
              })()
            ) : (
              <>
                <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{item.artifact.title}</span>
                <span className="text-muted-foreground hidden w-20 shrink-0 text-xs sm:block">{tApps(`kind.${item.kind}`)}</span>
                <span className="text-muted-foreground w-28 shrink-0 truncate text-xs">
                  {tArtifacts(`visibility.${item.artifact.visibility}`)}
                </span>
              </>
            );
          const updated = (
            <span className="text-muted-foreground hidden w-24 shrink-0 text-right text-xs tabular-nums md:block">
              {relativeTime(itemTimes(item).updated, locale)}
            </span>
          );
          return (
            <li key={itemKey(item)}>
              {item.type === 'app' ? (
                <button type="button" onClick={() => onOpen(item.app.app_id)} aria-label={`Open ${item.app.name}`} className={row}>
                  {cells}
                  {updated}
                </button>
              ) : (
                <Link href={artifactHref(projectId, item.artifact.artifact_id)} className={row} data-kind={item.kind}>
                  {cells}
                  {updated}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The list's placeholder: the same frame and row height as `AppList`. */
function AppListSkeleton() {
  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="border-b px-4 py-2">
        <Skeleton className="h-3 w-24 rounded-sm" />
      </div>
      <div className="divide-border divide-y">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="h-3.5 w-48 rounded-sm" />
            <Skeleton className="ml-auto h-3 w-20 rounded-sm" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Agent scope: one App's grant checkbox, and the note for an App that
 *  admits agents without a grant. */
export interface AppSelect {
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  label: string;
  note: string | null;
}

export function AppCard({
  projectId,
  app,
  shown,
  onOpen,
  select,
}: {
  projectId: string;
  app: App;
  shown: App | null;
  onOpen: () => void;
  select?: AppSelect;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // `shown` is the App whose live preview the card frames: the App itself, or
  // the first tab of one that hides its own (a backend shows its dashboard).
  // Null: an icon. The session URL is minted only for an App with capability
  // `preview`.
  const preview = !!shown && appCan(shown, 'preview');
  // SESSION only, and only when the viewer may actually open the framed App.
  // The access POLICY is an administrative read that 403s for an ordinary
  // member, and the card never renders it — the detail modal asks. The SESSION
  // 403s for any App the viewer may see but not open, which is a state the
  // server now reports up front instead of leaving the card to discover it by
  // failing.
  const canAccess = shown?.viewer_can_access !== false;
  const access = useAppAccess(projectId, shown?.app_id ?? app.app_id, { policy: false, session: canAccess && preview });
  const status = appStatus(app, tI18nComplete);
  const captionText = (
    <>
      <h3 className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{app.name}</h3>
      <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
        {app.external_url ? null : <span aria-hidden className={cn('size-1.5 rounded-full', status.dot)} />}
        {status.label}
      </span>
    </>
  );

  return (
    <li>
      {/* Still ONE control per card, and that is why there is no hover `⋯`
          menu on the tile: the whole card is the button, and a second button
          inside it is invalid HTML and a nested hit area. Every per-App action
          lives in the detail modal's header instead. */}
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ${app.name}`}
        className="group w-full text-left focus-visible:outline-none"
      >
        {/* The thumbnail is the ONLY bordered surface. The card used to be one
            panel with the text inside it under a divider, which framed the
            name and the host as card chrome; here they sit on the page like a
            caption under a picture, and the picture is the object. */}
        <div
          className={cn(
            'duration-normal relative overflow-hidden rounded-lg border transition-transform ease-out group-hover:-translate-y-1',
          )}
        >
          {shown ? (
            <AppPreview
              key={shown.active_deployment_id ?? shown.app_id}
              app={shown}
              url={access.session.data?.url ?? null}
              accessError={!canAccess || access.session.isError}
              interactive={false}
            />
          ) : (
            <div className={cn(PREVIEW_TILE_ASPECT, 'bg-muted/20 text-muted-foreground flex items-center justify-center')} data-testid="app-preview-icon">
              <HardDrivesIcon className="size-8" aria-hidden />
            </div>
          )}
        </div>

        {/* The caption: the App's name and whether it is up. One line. No padding of its own — it is page
            text, not the inside of a panel.

            The hostname used to sit under the name in monospace. It is the
            same `<generated-key>.apps.<domain>` shape on every card, so a
            column of them is a column of near-identical strings that differ in
            a random token nobody reads or types — noise measured in a third of
            the caption's height, on the surface whose whole job is to show the
            App. The full URL is still one click away in the detail layer,
            beside the control that opens it, which is where someone who wants
            to copy it is already going. */}
        {select ? null : <div className="mt-3 flex items-center gap-2">{captionText}</div>}
      </button>
      {/* Agent scope: the checkbox is a sibling of the card's button, never
          inside it, so the caption moves out beside it. The thumbnail still
          opens the App. */}
      {select ? (
        <div className="mt-3 flex items-center gap-2">
          {/* The caption opens the App as the thumbnail does: its own button,
              a sibling of the switch. */}
          <button
            type="button"
            onClick={onOpen}
            className="focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left focus-visible:ring-2 focus-visible:outline-none"
          >
            {captionText}
          </button>
          {select.note ? (
            <Badge variant="muted" size="xs">
              {select.note}
            </Badge>
          ) : null}
          <Switch
            checked={select.checked}
            disabled={select.disabled}
            onCheckedChange={select.onToggle}
            aria-label={select.label}
          />
        </div>
      ) : null}
    </li>
  );
}
