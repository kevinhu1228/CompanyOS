'use client';

import { ApiError, type App, type Artifact, type ArtifactListScope } from '@kortix/sdk';
import {
  useArtifactFolders,
  useArtifactMutations,
  useArtifacts,
  useFeatureFlag,
  useProjectConfig,
  useProjectTriggers,
  type useWorkspaceApps,
} from '@kortix/sdk/react';
import { cn, uiRoutes } from '@kortix/ui';
import { useUiViewerId } from '@kortix/ui/providers/ui-provider';
import { cardPreviewApp, gridApps, hiddenApps } from '@kortix/ui/apps';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { Hint } from '@kortix/ui/hint';
import { useSlashFocus } from '@kortix/ui/internal/hooks/use-slash-focus';
import { InputGroupSearch, InputGroupSearchClear, InputGroupSearchIcon, InputGroupSearchInput } from '@kortix/ui/input-group';
import Loading from '@kortix/ui/loading';
import { Skeleton } from '@kortix/ui/skeleton';
import { useStoredSort } from '@kortix/ui/sort-menu';
import { errorToast, successToast } from '@kortix/ui/toast';
import {
  ALL_SPACES,
  PROJECT_ACTIONS,
  ProjectPageHeader,
  SpaceFilterTabs,
  spaceFilterLabel,
  spaceScope,
  useProjectCan,
  useSpaceFilter,
  useSpacesEnabled,
} from '@kortix/ui/workspace';
import {
  ArrowsDownUpIcon,
  CaretDownIcon,
  CaretRightIcon,
  FolderPlusIcon,
  FunnelSimpleIcon,
  ListBulletsIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SquaresFourIcon,
} from '@phosphor-icons/react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useRef, useState } from 'react';

import { AppArtifactCard, AppRow, ArtifactCard, ArtifactRow, CreatingCard } from '@/features/artifacts/artifact-card';
import { folderChildren, folderPath } from '@/features/artifacts/artifact-folder-tree';
import {
  ArtifactFolderActions,
  ArtifactFolderCrumb,
  ArtifactFolderEditor,
  ArtifactFolderRow,
  ArtifactFolderTile,
} from '@/features/artifacts/artifact-folders';
import { artifactHref } from '@/features/artifacts/artifact-meta';
import { useTranslations } from '@/i18n/use-translations';

import { BackgroundApps, useBackgroundOpen } from './app-background-list';
import { APP_GRID_COLUMN_OPTIONS, APP_GRID_CONTAINER, useAppGridColumns } from './app-density';
import {
  KIND_ICON,
  LIBRARY_TABS,
  LibraryTabs,
  TAB_ICON,
  artifactKind,
  itemKey,
  itemName,
  itemTab,
  itemTimes,
  type LibraryItem,
  type LibraryTab,
} from './apps-library';

type LibrarySort = 'activity' | 'name' | 'created';
const SORTS: LibrarySort[] = ['activity', 'name', 'created'];
/** The page's layout: preview cards, or one row per item. */
type LibraryLayout = 'grid' | 'list';
const LAYOUTS: LibraryLayout[] = ['grid', 'list'];
const SCOPES: ArtifactListScope[] = ['all', 'mine', 'shared', 'pinned'];
/** Where there are no artifacts (no Files storage), the library is the project's Apps. */
const APP_TABS: readonly LibraryTab[] = ['all', 'app'];
/** The artifact list route's maximum page. A full page means older artifacts exist: then the server filters. */
const ARTIFACT_PAGE = 200;
/** What Create offers besides a doc and a folder: each starts a session on `/apps/new`, set to that kind. */
const SESSION_KINDS = ['slides', 'sheet', 'app'] as const;
const APP_ONLY = ['app'] as const;

/** The artifact list route's own filters (`listArtifacts` in the API), applied in the browser. */
function matchesArtifact(a: Artifact, scope: ArtifactListScope, q: string, viewerId: string | undefined): boolean {
  if (scope === 'mine' && a.created_by.user_id !== viewerId) return false;
  if (scope === 'shared' && a.created_by.user_id === viewerId) return false;
  if (scope === 'pinned' && !a.pinned) return false;
  return !q || a.title.toLowerCase().includes(q) || !!a.description?.toLowerCase().includes(q);
}

/** An App has no owner or pin: only All lists it, and a search matches its name or slug. */
function matchesApp(app: App, scope: ArtifactListScope, q: string): boolean {
  return scope === 'all' && (!q || app.name.toLowerCase().includes(q) || app.slug.toLowerCase().includes(q));
}

function sortItems(items: LibraryItem[], sort: LibrarySort): LibraryItem[] {
  const sorted = [...items];
  if (sort === 'name') return sorted.sort((a, b) => itemName(a).localeCompare(itemName(b), undefined, { sensitivity: 'base' }));
  const at = (item: LibraryItem) => (sort === 'created' ? itemTimes(item).created : itemTimes(item).updated);
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

/** A 403 on one read leaf (`project.app.read`, `project.artifact.read`) leaves that kind out; anything else is a failure. */
const failed = (query: { isError: boolean; error: unknown }) =>
  query.isError && !(query.error instanceof ApiError && query.error.status === 403);

/**
 * `/workspaces/<id>/apps`: everything agents make, in one Library. The Apps they
 * deploy and the docs, decks, sheets, PDFs and pages they publish share one grid (or list), one
 * order, one search and one set of folders. A tab per kind narrows it; a folder holds any kind.
 *
 * At the root, All shows the folders and what is filed in none of them. A kind tab, a search or a
 * scope searches every folder. Inside a folder, everything narrows that folder.
 */
export function LibraryView({
  projectId,
  apps,
  onOpenApp,
  canWrite,
  canAdmin,
  canCreate,
  hidden = false,
}: {
  projectId: string;
  /** The project's App list and its mutations (`useWorkspaceApps`), owned by the page with the App detail. */
  apps: ReturnType<typeof useWorkspaceApps>;
  onOpenApp: (appId: string) => void;
  /** project.app.write: may file an App in a folder. */
  canWrite: boolean;
  /** project.app.admin: sees the admins-only Apps. */
  canAdmin: boolean;
  /** project.session.start: Create may start a session for slides, a sheet or an App. */
  canCreate: boolean;
  /** An App open in this tab covers the library: it stays mounted, so tab, scope and search survive. */
  hidden?: boolean;
}) {
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const tSort = useTranslations('listSort');
  const tCommon = useTranslations('common');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // One list of up to 200 artifacts, filtered here: a tab, a search or a folder changes what
  // shows, not what loads. It loads whatever the flag says, as the Apps page always did: where the
  // project has no artifacts (no Files storage, or no artifact read) the API answers 403, and the
  // library is the project's Apps: no folder, no kind tab but Apps.
  const flag = useFeatureFlag(projectId, 'artifacts');
  const artifacts = useArtifacts(projectId, { scope: 'all', limit: ARTIFACT_PAGE });
  // A 403 wins over the flag: no artifact read means no folders and no kind tabs.
  const artifactsDenied = artifacts.error instanceof ApiError && artifacts.error.status === 403;
  const artifactsOn = (flag.enabled === true || artifacts.isSuccess) && !artifactsDenied;
  const canWriteArtifacts = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE).allowed === true;

  // The open folder is `?folder=<id>`: a reload, Back and a copied link keep it.
  const folderId = artifactsOn ? searchParams.get('folder') : null;
  const setFolderId = (id: string | null) => {
    const params = new URLSearchParams(searchParams.toString());
    if (id) params.set('folder', id);
    else params.delete('folder');
    router.push(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false });
  };
  const folders = useArtifactFolders(artifactsOn ? projectId : null);
  const allFolders = folders.data ?? [];
  const currentFolder = allFolders.find((f) => f.folder_id === folderId);
  const ancestors = folderPath(allFolders, folderId).slice(0, -1);
  const childFolders = folderChildren(allFolders, currentFolder ? currentFolder.folder_id : null);
  const [creatingFolder, setCreatingFolder] = useState(false);

  const [pickedTab, setTab] = useState<LibraryTab>('all');
  const [pickedScope, setScope] = useState<ArtifactListScope>('all');
  const [q, setQ] = useState('');
  // The search: "/" jumps to it.
  const searchRef = useRef<HTMLInputElement>(null);
  useSlashFocus(searchRef, !hidden);
  const [sort, setSort] = useStoredSort<LibrarySort>('kortix:apps-sort', SORTS, 'activity');
  const [layout, setLayout] = useStoredSort<LibraryLayout>('kortix:apps-view', LAYOUTS, 'grid');
  const [gridColumns] = useAppGridColumns();
  const sortLabel: Record<LibrarySort, string> = {
    activity: tSort('lastActivity'),
    name: tSort('name'),
    created: tSort('created'),
  };
  const tabs = artifactsOn || flag.isLoading ? LIBRARY_TABS : APP_TABS;
  // A project without artifacts has no kind tab to stay on.
  const tab: LibraryTab = tabs.includes(pickedTab) ? pickedTab : 'all';
  // Nor a scope: the scope menu is gone, so a scope picked earlier must not hide every App.
  const scope: ArtifactListScope = artifactsOn ? pickedScope : 'all';
  const query = q.trim().toLowerCase();
  const filtered = !!query || scope !== 'all';
  // At the root, a kind tab or a filter looks in every folder; All with no filter shows the folders.
  const flat = tab !== 'all' || filtered;

  // A full list may leave older artifacts out: there the server filters too.
  const viewerId = useUiViewerId();
  const listFull = (artifacts.data?.length ?? 0) >= ARTIFACT_PAGE;
  const server = useArtifacts(listFull ? projectId : null, {
    scope,
    q: query || undefined,
    folder_id: folderId ?? (flat ? undefined : 'root'),
    limit: ARTIFACT_PAGE,
  });
  // Keep the loaded cards while the first server page is in flight.
  const useServer = listFull && (server.data !== undefined || server.isError);
  const artifactQuery = useServer ? server : artifacts;
  // A 403 after a load (read revoked) drops the cards it had cached.
  const artifactSource = artifactsDenied ? [] : (artifactQuery.data ?? []);
  const inView = (folder: string | null | undefined) => (folderId ? folder === folderId : flat || !folder);
  const shownArtifacts = useServer
    ? artifactSource
    : artifactSource.filter((a) => inView(a.folder_id) && matchesArtifact(a, scope, query, viewerId));

  // The App list holds only the Apps the viewer may open (the API filters it). A card is an App
  // the project lists; its tabs and the background Apps are not cards (`gridApps`).
  const cardApps = apps.data ? gridApps(apps.data, canAdmin) : [];
  // Without artifacts there are no folders to be in: every App is at the root.
  const shownApps = cardApps.filter((app) => (!artifactsOn || inView(app.folder_id)) && matchesApp(app, scope, query));

  // An item sits in its bound space, else its agent's space, else Project-wide. Spaces are work
  // in progress: with them off the page shows no filter, chip or "Move to space".
  const config = useProjectConfig(projectId);
  const spacesOn = useSpacesEnabled(projectId);
  const { spaces, groups, spaceOf } = spaceScope<Artifact | App>(
    [...artifactSource, ...cardApps],
    config,
    spacesOn,
    (item) => ('artifact_id' in item ? item : item.display),
  );
  const spaceLabels = new Map(groups.map((group) => [group.name, group.label]));
  const [space, setSpace] = useSpaceFilter(projectId);
  const inSpace = (item: Artifact | App) => space === ALL_SPACES || spaceOf(item) === space;
  const chip = (item: Artifact | App) => (spacesOn && space === ALL_SPACES ? spaceLabels.get(spaceOf(item)) : undefined);

  const items = sortItems(
    [
      ...shownApps.filter(inSpace).map((app): LibraryItem => ({ type: 'app', app })),
      ...shownArtifacts.filter(inSpace).map((artifact): LibraryItem => ({ type: 'artifact', artifact, kind: artifactKind(artifact) })),
    ].filter((item) => tab === 'all' || itemTab(item) === tab),
    sort,
  );
  const showFolders = artifactsOn && !filtered && tab === 'all';
  const shownFolders = showFolders ? childFolders : [];
  // The Apps that run in the background: at the root, under All and Apps.
  const background =
    apps.data && !folderId && scope === 'all' && (tab === 'all' || tab === 'app')
      ? hiddenApps(apps.data, canAdmin).filter((app) => matchesApp(app, scope, query) && inSpace(app))
      : [];
  const triggers = useProjectTriggers(projectId);
  // Open or closed is the reader's call. Until they choose, it opens only with nothing above it.
  const [backgroundOpen, setBackgroundOpen] = useBackgroundOpen(projectId, items.length === 0);

  const { create } = useArtifactMutations(projectId);
  const newDoc = async () => {
    // The new doc shows where you are: a kind tab that hides docs goes back to All.
    if (tab !== 'all' && tab !== 'doc') setTab('all');
    try {
      const a = await create.mutateAsync({ folder_id: folderId, files: { 'index.md': { content: `# ${t('untitledDoc')}\n\n` } } });
      successToast(t('docCreated'), { actions: [{ label: t('open'), onClick: () => router.push(artifactHref(projectId, a.artifact_id)) }] });
    } catch {
      errorToast(t('docCreateFailed'));
    }
  };
  // Filing is grouping only: it changes neither the App nor its `updated_at`.
  const moveApp = canWrite
    ? (app: App, target: string | null) => {
        if ((app.folder_id ?? null) === target) return;
        const name = target ? allFolders.find((f) => f.folder_id === target)?.name : tApps('library');
        apps.update.mutate(
          { appId: app.app_id, input: { folder_id: target } },
          {
            onSuccess: () => successToast(name ? t('movedToFolder', { name }) : t('moved')),
            onError: () => errorToast(t('moveFailed')),
          },
        );
      }
    : undefined;

  const folderReady = !folderId || !!currentFolder;
  const canFile = artifactsOn && canWriteArtifacts && folderReady;
  const newHref = `${uiRoutes().project(projectId)}/apps/new`;
  // Apps show only at the root under All and Apps, and in folders under All and Apps; a kind tab or
  // a scope other than All lists no App, so the App list neither holds nor fails that view.
  const appsInView = scope === 'all' && (tab === 'all' || tab === 'app');
  const loading =
    (appsInView && apps.isLoading) || flag.isLoading || artifacts.isLoading || (!!folderId && folders.isLoading);
  const appsFailed = appsInView && failed(apps) && !apps.data;
  const artifactsFailed = failed(artifactQuery) && !artifactQuery.data;
  const anything = !!apps.data?.length || !!artifacts.data?.length || allFolders.length > 0;
  const clearFilters = () => {
    setQ('');
    setScope('all');
  };

  const folderMissing = !!folderId && (folders.isError || (folders.isSuccess && !currentFolder));
  const empty = !items.length && !shownFolders.length && !background.length && !create.isPending;

  return (
    <div role="region" aria-label={tApps('library')} hidden={hidden} className="flex h-svh flex-col overflow-hidden">
      {creatingFolder ? <ArtifactFolderEditor projectId={projectId} parent={currentFolder ?? null} onClose={() => setCreatingFolder(false)} /> : null}
      <ProjectPageHeader
        // In a folder the header is its path: Artifacts › parents › the folder (the h1), then its menu.
        title={
          !folderId
            ? tApps('library')
            : (currentFolder?.name ?? (folders.isError ? t('folderLoadFailed') : folders.isSuccess ? t('folderUnavailable') : ''))
        }
        breadcrumb={
          folderId ? (
            <nav aria-label={t('folderNavigation')} className="me-0.5 flex min-w-0 shrink items-center gap-2">
              {/* A phone shows only the parent crumb: the open folder's name keeps the room. */}
              <span className={cn('min-w-0 shrink items-center', ancestors.length ? 'hidden sm:flex' : 'flex')}>
                <ArtifactFolderCrumb projectId={projectId} folderId={null} name={tApps('library')} onOpen={() => setFolderId(null)} back={!ancestors.length} />
              </span>
              {ancestors.map((folder, index) => (
                <span key={folder.folder_id} className={cn('min-w-0 shrink items-center gap-2', index === ancestors.length - 1 ? 'flex' : 'hidden sm:flex')}>
                  <CaretRightIcon className="text-muted-foreground hidden size-3 shrink-0 sm:block" aria-hidden />
                  <ArtifactFolderCrumb
                    projectId={projectId}
                    folderId={folder.folder_id}
                    name={folder.name}
                    onOpen={() => setFolderId(folder.folder_id)}
                    back={index === ancestors.length - 1}
                  />
                </span>
              ))}
              <CaretRightIcon className="text-muted-foreground hidden size-3 shrink-0 sm:block" aria-hidden />
            </nav>
          ) : undefined
        }
        titleAccessory={
          folderId && !currentFolder && !folders.isSuccess && !folders.isError ? (
            <span role="status" aria-label={tCommon('loading')}>
              <Loading className="size-3.5" />
            </span>
          ) : currentFolder ? (
            <span className="ms-0.5 flex shrink-0">
              <ArtifactFolderActions folder={currentFolder} folders={allFolders} projectId={projectId} />
            </span>
          ) : undefined
        }
      >
        {anything ? (
          <>
            <ViewMenu
              sort={sort}
              onSortChange={setSort}
              sortOptions={SORTS.map((mode) => ({ value: mode, label: sortLabel[mode] }))}
              sortName={tSort('sortBy', { mode: sortLabel[sort] })}
              scope={artifactsOn ? scope : undefined}
              onScopeChange={setScope}
            />
            <LayoutControl value={layout} onChange={setLayout} />
          </>
        ) : null}
        <CreateMenu
          pending={create.isPending}
          onDoc={canFile ? newDoc : undefined}
          onFolder={canFile ? () => setCreatingFolder(true) : undefined}
          sessionHref={canCreate ? newHref : undefined}
          sessionKinds={artifactsOn ? SESSION_KINDS : APP_ONLY}
        />
      </ProjectPageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* The grid measures this column (`@container/apps`), not the window: it already accounts
            for the cap, the gutter and the sidebar. `min-h-full flex-col` lets an empty or error
            state centre in the space below the filters. */}
        <div className={cn('mx-auto flex min-h-full w-full max-w-7xl flex-col gap-6 px-4 py-6 pb-20 md:px-8', APP_GRID_CONTAINER)}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <LibraryTabs value={tab} onValueChange={setTab} tabs={tabs} />
              <div className="flex min-w-0 items-center gap-2">
                <InputGroupSearch className="w-full min-w-0 sm:w-64">
                  <InputGroupSearchIcon>
                    <MagnifyingGlassIcon />
                  </InputGroupSearchIcon>
                  <InputGroupSearchInput
                    ref={searchRef}
                    placeholder={t('search')}
                    aria-label={t('search')}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    variant="popover"
                    size="sm"
                  />
                  {q ? <InputGroupSearchClear className="size-7" aria-label={tCommon('clear')} onClick={() => setQ('')} /> : null}
                </InputGroupSearch>
              </div>
            </div>
            <SpaceFilterTabs spaces={spaces} groups={groups} value={space} onValueChange={setSpace} />
          </div>

          {!folderId && failed(folders) ? (
            <ErrorState
              size="sm"
              title={t('folderLoadFailed')}
              action={
                <Button variant="outline" size="sm" onClick={() => folders.refetch()}>
                  {t('retry')}
                </Button>
              }
            />
          ) : null}
          {folderMissing ? (
            folders.isError ? (
              <ErrorState
                title={t('folderLoadFailed')}
                action={
                  <Button size="sm" variant="outline" onClick={() => folders.refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : (
              <ErrorState
                title={t('folderUnavailable')}
                action={
                  <Button size="sm" variant="outline" onClick={() => setFolderId(null)}>
                    {tApps('library')}
                  </Button>
                }
              />
            )
          ) : loading ? (
            <LibrarySkeleton layout={layout} columns={gridColumns} />
          ) : (
            <>
              {appsFailed || artifactsFailed ? (
                <ErrorState
                  size="sm"
                  title={appsFailed && !artifactsFailed ? t('appsLoadFailed') : t('loadError')}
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
                      {t('retry')}
                    </Button>
                  }
                />
              ) : null}
              {empty && !appsFailed && !artifactsFailed ? (
                filtered ? (
                  <EmptyState
                    size="sm"
                    icon={MagnifyingGlassIcon}
                    title={t('emptyFiltered')}
                    action={
                      <Button size="sm" variant="outline" onClick={clearFilters}>
                        {t('clearFilters')}
                      </Button>
                    }
                  />
                ) : space !== ALL_SPACES ? (
                  <EmptyState
                    size="sm"
                    title={t('spaceEmpty', { space: spaceFilterLabel(space, spaces, t('projectWide')) })}
                    action={
                      <Button size="sm" variant="outline" onClick={() => setSpace(ALL_SPACES)}>
                        {t('showAll')}
                      </Button>
                    }
                  />
                ) : folderId ? (
                  <EmptyState size="sm" title={t('emptyFolder')} />
                ) : tab === 'all' && artifactsOn ? (
                  <EmptyState icon={TAB_ICON.all} title={t('empty')} description={t('emptyHint')} />
                ) : tab === 'all' ? (
                  // Apps only: no doc to start, so the Apps copy.
                  <EmptyState icon={TAB_ICON.app} title={tApps('empty.app.title')} description={tApps('empty.app.description')} />
                ) : (
                  <EmptyState icon={TAB_ICON[tab]} title={tApps(`empty.${tab}.title`)} description={tApps(`empty.${tab}.description`)} />
                )
              ) : null}
              {layout === 'list' && (items.length || shownFolders.length) ? (
                <div className="bg-background overflow-hidden rounded-lg border" data-testid="apps-list">
                  <div className="text-muted-foreground flex items-center gap-3 border-b px-3 py-2 text-xs" aria-hidden>
                    <span className="w-5 shrink-0" />
                    <span className="min-w-0 flex-1">{tApps('columnName')}</span>
                    <span className="w-20 shrink-0">{tApps('columnKind')}</span>
                    <span className="hidden w-28 shrink-0 sm:block">{tApps('columnStatus')}</span>
                    <span className="hidden w-32 shrink-0 text-end md:block">{tApps('columnUpdated')}</span>
                    <span className="w-7 shrink-0" />
                  </div>
                  <ul className="divide-border divide-y">
                    {shownFolders.map((folder) => (
                      <ArtifactFolderRow
                        key={folder.folder_id}
                        folder={folder}
                        folders={allFolders}
                        projectId={projectId}
                        onOpen={() => setFolderId(folder.folder_id)}
                      />
                    ))}
                    {items.map((item) =>
                      item.type === 'app' ? (
                        <AppRow key={itemKey(item)} projectId={projectId} app={item.app} folders={allFolders} onOpen={onOpenApp} onMoveToFolder={moveApp} />
                      ) : (
                        <ArtifactRow
                          key={itemKey(item)}
                          projectId={projectId}
                          artifact={item.artifact}
                          kind={item.kind}
                          current={spaceOf(item.artifact)}
                          spaces={spaces}
                          folders={allFolders}
                        />
                      ),
                    )}
                  </ul>
                </div>
              ) : layout === 'grid' ? (
                <>
                  {shownFolders.length ? (
                    <div className={cn('grid gap-3', APP_GRID_COLUMN_OPTIONS[gridColumns].grid)} aria-label={tApps('kind.folder')}>
                      {shownFolders.map((folder) => (
                        <ArtifactFolderTile
                          key={folder.folder_id}
                          folder={folder}
                          folders={allFolders}
                          projectId={projectId}
                          onOpen={() => setFolderId(folder.folder_id)}
                        />
                      ))}
                    </div>
                  ) : null}
                  {items.length || create.isPending ? (
                    // `gap-y` is larger than `gap-x`: each caption hangs below its preview with no
                    // border to close it off, so an equal gap would crowd the next row into it.
                    <div className={cn('grid gap-x-6 gap-y-8', APP_GRID_COLUMN_OPTIONS[gridColumns].grid)} data-testid="apps-grid">
                      {/* The new doc while the server writes it: the click shows at once. */}
                      {create.isPending ? <CreatingCard /> : null}
                      {items.map((item) =>
                        item.type === 'app' ? (
                          <AppArtifactCard
                            key={itemKey(item)}
                            projectId={projectId}
                            app={item.app}
                            shown={cardPreviewApp(apps.data ?? [], item.app, canAdmin)}
                            space={chip(item.app)}
                            folders={allFolders}
                            onOpen={onOpenApp}
                            onMoveToFolder={moveApp}
                          />
                        ) : (
                          <ArtifactCard
                            key={itemKey(item)}
                            projectId={projectId}
                            artifact={item.artifact}
                            kind={item.kind}
                            space={chip(item.artifact)}
                            current={spaceOf(item.artifact)}
                            spaces={spaces}
                            folders={allFolders}
                          />
                        ),
                      )}
                    </div>
                  ) : null}
                </>
              ) : null}
              {!items.length && background.length ? (
                <p className="text-muted-foreground text-sm text-pretty">{tI18nComplete.raw('text0d209cd1f377')}</p>
              ) : null}
              {background.length ? (
                <section aria-label={tI18nComplete.raw('textea2b8a878841')} data-testid="apps-background">
                  <BackgroundApps
                    apps={background}
                    triggers={triggers.data?.triggers ?? []}
                    open={backgroundOpen}
                    onOpenChange={setBackgroundOpen}
                    onOpen={onOpenApp}
                  />
                </section>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Create: a blank doc where you are, slides, a sheet or an App (each starts a session on
 * `/apps/new`), or a folder where you are. Only what the viewer may make is listed; with
 * nothing, there is no button.
 */
function CreateMenu({
  pending,
  onDoc,
  onFolder,
  sessionHref,
  sessionKinds,
}: {
  pending: boolean;
  onDoc?: () => void;
  onFolder?: () => void;
  sessionHref?: string;
  /** What a session may make here: Slides and Sheet only where artifacts list. */
  sessionKinds: readonly (typeof SESSION_KINDS)[number][];
}) {
  const tApps = useTranslations('appsList');
  const router = useRouter();
  if (!onDoc && !onFolder && !sessionHref) return null;
  const DocGlyph = KIND_ICON.doc;
  // Create itself opens the Create page (a doc where no session may start); the caret lists every kind.
  const primary = sessionHref ? () => router.push(sessionHref) : onDoc;
  const label = (
    <>
      {pending ? <Loading className="size-3.5 shrink-0" /> : <PlusIcon className="size-3.5 shrink-0" aria-hidden />}
      {/* Roobert's caps sit below the middle of their line box; trimmed to cap height, the word
          centres on the button's middle, level with the plus. */}
      <span className="[text-box:trim-both_cap_alphabetic]">{tApps('createMenu')}</span>
    </>
  );
  return (
    <DropdownMenu>
      {primary ? (
        <ButtonGroup type="attached">
          {/* The plus glyph carries its own side bearing, so the icon side takes a quarter step less
              padding than the text side; the two read equal. */}
          <Button
            size="sm"
            className="gap-1.5 has-[>svg]:pl-2.25"
            aria-busy={pending || undefined}
            disabled={pending}
            onClick={primary}
            data-testid="library-create"
          >
            {label}
          </Button>
          <DropdownMenuTrigger asChild>
            <Button size="sm" className="px-2" aria-label={tApps('createMore')} data-testid="library-create-menu">
              <CaretDownIcon className="size-3 shrink-0" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </ButtonGroup>
      ) : (
        <DropdownMenuTrigger asChild>
          <Button size="sm" className="gap-1.5" aria-busy={pending || undefined} data-testid="library-create">
            {label}
            <CaretDownIcon className="size-3 shrink-0 opacity-70" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="w-44">
        {onDoc ? (
          <DropdownMenuItem onSelect={onDoc} disabled={pending}>
            <DocGlyph /> {tApps('kind.doc')}
          </DropdownMenuItem>
        ) : null}
        {sessionHref
          ? sessionKinds.map((kind) => {
              const Glyph = KIND_ICON[kind];
              return (
                <DropdownMenuItem key={kind} onSelect={() => router.push(`${sessionHref}?kind=${kind}`)}>
                  <Glyph /> {tApps(`kind.${kind}`)}
                </DropdownMenuItem>
              );
            })
          : null}
        {onFolder ? (
          <>
            {onDoc || sessionHref ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem onSelect={onFolder}>
              <FolderPlusIcon /> {tApps('kind.folder')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The header's one view control: the order (always) and, with artifacts on, whose items show
 * (all, yours, shared, pinned). Marked while the scope narrows the page.
 */
function ViewMenu({
  sort,
  onSortChange,
  sortOptions,
  sortName,
  scope,
  onScopeChange,
}: {
  sort: LibrarySort;
  onSortChange: (next: LibrarySort) => void;
  sortOptions: { value: LibrarySort; label: string }[];
  sortName: string;
  /** Absent when artifacts are off: the menu then holds only the order. */
  scope?: ArtifactListScope;
  onScopeChange: (next: ArtifactListScope) => void;
}) {
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const active = scope !== undefined && scope !== 'all';
  const label = active ? `${sortName} · ${tApps('filterBy', { scope: t(`scope.${scope}`) })}` : sortName;
  return (
    <DropdownMenu>
      <Hint label={label}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon-base"
            aria-label={label}
            data-active={active || undefined}
            data-testid="library-view-menu"
            className="text-muted-foreground hover:text-foreground data-[active]:bg-secondary data-[active]:text-foreground shrink-0"
          >
            {active ? <FunnelSimpleIcon className="size-4" weight="fill" /> : <ArrowsDownUpIcon className="size-4" />}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="w-48">
        {scope !== undefined ? <DropdownMenuLabel>{tApps('sortSection')}</DropdownMenuLabel> : null}
        <DropdownMenuRadioGroup value={sort} onValueChange={(next) => onSortChange(next as LibrarySort)}>
          {sortOptions.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} className="cursor-pointer">
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {scope !== undefined ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{tApps('showSection')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={scope} onValueChange={(next) => onScopeChange(next as ArtifactListScope)}>
              {SCOPES.map((value) => (
                <DropdownMenuRadioItem key={value} value={value} className="cursor-pointer">
                  {t(`scope.${value}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Grid or list: two outline icon buttons, the chosen one filled (as the sort beside it). */
function LayoutControl({ value, onChange }: { value: LibraryLayout; onChange: (next: LibraryLayout) => void }) {
  const tApps = useTranslations('appsList');
  const options = {
    grid: { label: tApps('viewGrid'), icon: SquaresFourIcon },
    list: { label: tApps('viewList'), icon: ListBulletsIcon },
  };
  return (
    <ButtonGroup aria-label={tApps('viewLabel')}>
      {LAYOUTS.map((key) => {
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

/** The placeholder in the shape of what loads: the same grid and card (preview plus two caption lines), or the list's rows. */
function LibrarySkeleton({ layout, columns }: { layout: LibraryLayout; columns: keyof typeof APP_GRID_COLUMN_OPTIONS }) {
  if (layout === 'list') {
    return (
      <div className="overflow-hidden rounded-lg border">
        <div className="border-b px-3 py-2">
          <Skeleton className="h-3 w-24 rounded-sm py-0" />
        </div>
        <div className="divide-border divide-y">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="flex h-11 items-center gap-3 px-3">
              <Skeleton className="size-4 rounded-sm py-0" />
              <Skeleton className="h-3.5 w-48 rounded-sm py-0" />
              <Skeleton className="ms-auto h-3 w-20 rounded-sm py-0" />
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className={cn('grid gap-x-6 gap-y-8', APP_GRID_COLUMN_OPTIONS[columns].grid)}>
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="flex flex-col gap-2.5">
          <Skeleton className="aspect-[16/10] w-full rounded-lg" />
          <div className="flex flex-col gap-1.5 px-0.5">
            <Skeleton className="h-3.5 w-1/2 rounded-sm" />
            <Skeleton className="h-3 w-1/3 rounded-sm" />
          </div>
        </div>
      ))}
    </div>
  );
}
