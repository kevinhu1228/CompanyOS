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

import { Skeleton } from '@kortix/ui/skeleton';
import { errorToast } from '@kortix/ui/toast';

import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { PROJECT_ACTIONS, useProjectCan } from '@kortix/ui/workspace';
import { useTranslations } from '@/i18n/use-translations';

import { useDebounce, cn } from '@kortix/ui';
import { createAppAccessSession, type App } from '@kortix/sdk';
import { useAppAccess, useProjectApps, useProjectTriggers } from '@kortix/sdk/react';
import { HardDrivesIcon, SquaresFourIcon } from '@phosphor-icons/react';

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
import { useDesktopTabsEnabled } from '@/features/desktop-tabs/desktop-tabs-gate';
import { BackgroundApps, useBackgroundOpen } from './app-background-list';
import { LibraryView } from './library-view';
export { DEPLOYMENT_COPY, deployNotice, appHost } from '@kortix/ui/apps';
export { AppPreview, AppPreviewOverlay, PREVIEW_SPINNER_DELAY_MS, scheduleSlowPreview, PREVIEW_VIEWPORT_WIDTH, PREVIEW_VIEWPORT_HEIGHT, PREVIEW_TILE_ASPECT, previewScale } from '@kortix/ui/apps';
export { APP_GRID_CONTAINER, APP_GRID_DEFAULT_COLUMNS, APP_GRID_COLUMN_OPTIONS, APP_GRID_COLUMN_ORDER, APP_GRID_COLUMNS_STORAGE_KEY, parseAppGridColumns, type AppGridColumns } from './app-density';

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
 *  - `global` (default): `/workspaces/<id>/apps`, the project's library
 *    (`LibraryView`): its Apps and its artifacts in one gallery, by kind and
 *    in folders.
 *  - `agent`: the project's Apps on one agent's page, inside the agent
 *    editor's pane. Every App carries a switch that grants it to the agent
 *    (`agents.<name>.apps`, by slug), driven by `grant`; the page's All ·
 *    Specific · None tabs set the mode.
 *
 * Both open an App's detail here: `?app=<id or slug>` on arrival (the links
 * the CLI prints and trigger runs use), and `?open_app=<id>` opens the App
 * itself.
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
  // Create opens `/apps/new`, whose composer starts a session.
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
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
  const triggers = useProjectTriggers(agentGrant ? projectId : null);
  // Agent scope: the App cards in the project's order, and the Apps that run in the background.
  const grid = apps.data ? gridApps(apps.data, canAdmin) : [];
  const background = apps.data ? hiddenApps(apps.data, canAdmin) : [];
  // Open or closed is the reader's call and survives a reload. Until they
  // choose, it opens only when there is no grid above it to look at instead.
  const [backgroundOpen, setBackgroundOpen] = useBackgroundOpen(projectId, grid.length === 0);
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

  const detail = (inline: boolean) =>
    openApp ? (
      <AppDetailModal
        key={openApp.app_id}
        projectId={projectId}
        app={openApp}
        canWrite={canWrite}
        canDeploy={canDeploy}
        canAdmin={canAdmin}
        focusEventId={focusEventId}
        open
        inline={inline || undefined}
        onOpenChange={(next) => {
          if (!next) setOpenAppId(null);
        }}
      />
    ) : null;

  // Desktop: an open App takes the page, in its tab under the tab strip, with
  // the sidebar beside it, instead of a sheet over the whole window. Close
  // returns to the library in the same tab.
  if (!agentGrant) {
    const appTab = !!openApp && inlineApp;
    return (
      <>
        <LibraryView
          hidden={appTab}
          projectId={projectId}
          apps={apps}
          onOpenApp={setOpenAppId}
          canWrite={canWrite}
          canAdmin={canAdmin}
          canCreate={canCreate}
        />
        {detail(appTab)}
      </>
    );
  }

  // Granted slugs with no App behind them (deleted, or renamed): listed
  // above the grid with a Missing mark, so the grant can be revoked.
  const missing = apps.data ? grantOrphans(agentGrant.value, apps.data.map((app) => app.slug)) : [];
  // Inside the agent editor's pane: the capability shell is the scroller and
  // the heading, the grant mode its filter row. The grid measures the shell's
  // column (`@container/apps`).
  return (
    <CapabilityPageShell
      wide
      title={tI18nComplete.raw('text89dd748442c1')}
      description={tAgentApps('description')}
      action={
        <div className="flex shrink-0 items-center">
          <AppsControls columns={gridColumns} onColumnsChange={setGridColumns} showColumns={apps.isLoading || grid.length > 0} />
        </div>
      }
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
      <div className={cn('flex flex-col', APP_GRID_CONTAINER)}>
        {apps.isLoading ? (
          <AppGridSkeleton columns={gridColumns} />
        ) : apps.isError ? (
          <ErrorState
            size="sm"
            title={tI18nComplete.raw('text17168ad2af4a')}
            description={apps.error?.message}
            action={
              <Button size="sm" variant="outline" onClick={() => void apps.refetch()}>
                {tI18nComplete.raw('text942087cc2d41')}
              </Button>
            }
          />
        ) : grid.length ? (
          <ul className={cn('grid gap-6', APP_GRID_COLUMN_OPTIONS[gridColumns].grid)}>
            {grid.map((app) => (
              <AppCard
                key={app.app_id}
                projectId={projectId}
                app={app}
                shown={cardPreviewApp(apps.data!, app, canAdmin)}
                onOpen={() => setOpenAppId(app.app_id)}
                select={selectFor(app)}
              />
            ))}
          </ul>
        ) : background.length ? (
          <p className="text-muted-foreground mb-7 text-sm text-pretty">{tI18nComplete.raw('text0d209cd1f377')}</p>
        ) : (
          <AppsEmptyState />
        )}
        {background.length && !apps.isLoading ? (
          <section className={cn(grid.length && 'mt-10')} aria-label={tI18nComplete.raw('textea2b8a878841')} data-testid="apps-background">
            <BackgroundApps
              apps={background}
              triggers={triggers.data?.triggers ?? []}
              open={backgroundOpen}
              onOpenChange={setBackgroundOpen}
              onOpen={setOpenAppId}
              select={selectFor}
            />
          </section>
        ) : null}
      </div>
      {detail(false)}
    </CapabilityPageShell>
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

/** No App yet: the agent pane grants Apps, it does not make them. */
function AppsEmptyState() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <EmptyState
      icon={SquaresFourIcon}
      title={tI18nComplete.raw('textdb4764b8b3e7')}
      description={tI18nComplete.raw('texta7a8d2a5fb25')}
    />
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
