'use client';

import { uiRoutes } from '../../../lib/routes';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { HoverPrefetchLink } from '../../../internal/components/hover-prefetch-link';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { appStatus, gridApps } from '../../../apps/app-shared';
import { Popover, PopoverAnchor } from '../../../primitives/popover';
import {
  InputGroupSearch,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../../primitives/input-group';
import { menuRow } from '../../../primitives/menu-recipe';
import { cn } from '../../../lib/utils';
import { NavHoverCardContent, NavHoverCardList, useNavHoverCard } from '../../../internal/layout/nav-hover-card';
import { useArtifacts, useFeatureFlag, useProjectApps } from '@kortix/sdk/react';
import type { App, Artifact, ArtifactType } from '@kortix/sdk';
import { BooksIcon, BrowserIcon, FileTextIcon, MagnifyingGlassIcon, type Icon } from '@phosphor-icons/react';
import { useUiPathname } from '../../../providers/ui-provider';
import { useRef, useState } from 'react';
import { desktopTabsMounted, railPanelPageOf } from '../rail-page-panel';

/** Above this many items the card gets a search field. */
const SEARCH_THRESHOLD = 10;
/** The artifact list's page size (the API default). A full page may hold more: a search there asks the server. */
const LIST_PAGE = 100;

/** The glyph the artifact's own header draws for its type (`artifact-session.tsx`). */
const TYPE_ICON: Record<ArtifactType, Icon> = { doc: FileTextIcon, html: BrowserIcon };

/**
 * The Apps row is the project's library: its Apps and its artifacts
 * (KRTX-5370; the page has a tab per type). It shows to a caller who can
 * deploy an App, while the project has an App they can open, and wherever the
 * project has Artifacts (the `artifacts` flag, where the Artifacts row used to
 * show). A member who can do none of these got an empty page that told them
 * to "ask an agent to build one". Nothing shows until the answers land, so
 * the row never appears and then vanishes.
 */
export function useAppsRowVisible(projectId: string | undefined): boolean {
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  if (canDeploy.allowed === true || artifactsOn) return true;
  if (canDeploy.isLoading) return false;
  return (apps.data?.length ?? 0) > 0;
}

/**
 * The Apps row, with a hover card of what the page shows: the Apps it shows
 * as cards (`gridApps`), then the artifacts, newest change first, so one
 * click opens one. An App lands on `?app=<id>`, which opens its detail on the
 * page; an artifact on its own page. The artifact list is the Artifacts
 * gallery's own query (`scope: 'all'`), so the card and the gallery share one
 * cache entry. The row is the current page on an artifact too.
 */
export function ProjectAppsNavItem({ projectId }: { projectId: string }) {
  const tLibrary = useTranslations('appsList');
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const visible = useAppsRowVisible(projectId);
  const apps = useProjectApps(projectId);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  const artifacts = useArtifacts(artifactsOn ? projectId : null, { scope: 'all' });
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  const listedApps = apps.data ? gridApps(apps.data, canAdmin) : [];
  const listedArtifacts = artifacts.data ?? [];
  const total = listedApps.length + listedArtifacts.length;
  const card = useNavHoverCard({ enabled: total > 0, holdRef: searchRef });
  const showSearch = total > SEARCH_THRESHOLD;
  const needle = query.trim().toLowerCase();
  const shownApps = needle
    ? listedApps.filter((app) => app.name.toLowerCase().includes(needle) || app.slug.includes(needle))
    : listedApps;
  // Same split as the gallery: a full page filters on the server, a shorter list here.
  const paged = listedArtifacts.length >= LIST_PAGE;
  const server = useArtifacts(paged && needle ? projectId : null, { scope: 'all', q: needle || undefined });
  // Title or description, as the server's `q` matches. The loaded page shows until the server
  // answers this query (not a previous one's placeholder), and when it fails.
  const localArtifacts = needle
    ? listedArtifacts.filter(
        (artifact) =>
          artifact.title.toLowerCase().includes(needle) || !!artifact.description?.toLowerCase().includes(needle),
      )
    : listedArtifacts;
  const shownArtifacts = paged && needle && server.data && !server.isPlaceholderData ? server.data : localArtifacts;

  const href = projectId ? uiRoutes().apps(projectId) : null;
  const artifactsHref = uiRoutes().artifacts(projectId);
  if (!href || !visible) return null;
  // The library: Apps and artifacts, named Library.
  const label = tLibrary('library');
  const close = () => card.setOpen(false);
  return (
    <Popover
      open={card.open}
      onOpenChange={(next) => {
        card.setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverAnchor virtualRef={card.anchorRef} />
      <ProjectNavRow
        active={railPanelPageOf(projectId, pathname) === 'apps'}
        label={label}
        href={href}
        prefetch
        {...card.rowProps}
      >
        {/* shrink-0 so the glyph keeps its box when the label is long or the
                sidebar is narrow — the sibling rows wrap their icons the same way. */}
        <span className="shrink-0">
          {/* regular, lighter than the app-wide bold: the Library glyph reads too heavy at bold. */}
          <BooksIcon weight="regular" />
        </span>
        {label}
      </ProjectNavRow>
      <NavHoverCardContent {...card.contentProps} className="w-80">
        {showSearch ? (
          <div className="border-border border-b p-1">
            <InputGroupSearch>
              <InputGroupSearchIcon>
                <MagnifyingGlassIcon />
              </InputGroupSearchIcon>
              <InputGroupSearchInput
                ref={searchRef}
                variant="popover"
                size="xs"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('searchApps')}
                aria-label={t('searchApps')}
              />
            </InputGroupSearch>
          </div>
        ) : null}
        <NavHoverCardList className="max-h-80 overflow-x-hidden overflow-y-auto overscroll-contain">
          {shownApps.map((app) => (
            <li key={app.app_id}>
              <AppRow app={app} href={`${href}?app=${encodeURIComponent(app.app_id)}`} onOpen={close} />
            </li>
          ))}
          {artifactsHref
            ? shownArtifacts.map((artifact) => (
                <li key={artifact.artifact_id}>
                  <ArtifactRow
                    artifact={artifact}
                    href={`${artifactsHref}/${encodeURIComponent(artifact.artifact_id)}`}
                    onOpen={close}
                  />
                </li>
              ))
            : null}
          {shownApps.length + shownArtifacts.length === 0 ? (
            <li className={menuRow('sm', 'default', 'text-muted-foreground pointer-events-none')}>
              {t('appsNoMatches')}
            </li>
          ) : null}
        </NavHoverCardList>
      </NavHoverCardContent>
    </Popover>
  );
}

/** One App: its name and the status dot the Apps page draws under its card. */
function AppRow({ app, href, onOpen }: { app: App; href: string; onOpen: () => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const status = appStatus(app, tI18nComplete);
  return (
    <HoverPrefetchLink href={href} onClick={onOpen} className={menuRow('sm', 'default', 'cursor-pointer')}>
      <span className="flex size-4 shrink-0 items-center justify-center" title={status.label}>
        <span aria-hidden className={cn('size-1.5 rounded-full', status.dot)} />
      </span>
      <span className="min-w-0 flex-1 truncate">{app.name}</span>
      <span className="sr-only">{status.label}</span>
    </HoverPrefetchLink>
  );
}

/** One artifact: its type glyph and its title. */
function ArtifactRow({ artifact, href, onOpen }: { artifact: Artifact; href: string; onOpen: () => void }) {
  const Glyph = TYPE_ICON[artifact.type];
  return (
    <HoverPrefetchLink
      href={href}
      onClick={onOpen}
      // Desktop with tabs: this list goes TO the artifact, in its own tab.
      // Without the mark, a click while a session is open opened it in that
      // session's side panel (localhost-link-interceptor), and the session tab
      // turned into an artifact viewer. The strip marks <html> while mounted.
      data-no-panel={desktopTabsMounted() ? '' : undefined}
      className={menuRow('sm', 'default', 'cursor-pointer')}
    >
      <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
    </HoverPrefetchLink>
  );
}
