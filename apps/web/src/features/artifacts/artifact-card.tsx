'use client';

import {
  PROJECT_WIDE_SPACE,
  type App,
  type Artifact,
  type ArtifactFolder,
  type ArtifactKind,
  type ManifestSpace,
} from '@kortix/sdk';
import { prefetchArtifact, useAppAccess, useArtifactMutations } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { cn, uiRoutes } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import Loading from '@kortix/ui/loading';
import { errorToast, successToast } from '@kortix/ui/toast';
import {
  ArrowSquareOutIcon,
  DotsThreeIcon,
  FolderIcon,
  PushPinIcon,
  PushPinSlashIcon,
  ShareNetworkIcon,
  StackSimpleIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import Link from 'next/link';
import { memo, useState, type ReactNode } from 'react';

import { AppPreview, appCan, appStatus, pruneFrames } from '@kortix/ui/apps';
import { ArtifactFrame, artifactFrameKey } from '@kortix/ui/artifacts';

import { KIND_ICON, type LibraryKind } from '@/features/apps/apps-library';
import { useLocale, useTranslations } from '@/i18n/use-translations';

import { VISIBILITY_ICON, artifactHref, relativeTime } from './artifact-meta';
import { FolderTreeRadioItems, ROOT_FOLDER } from './artifact-folder-tree';
import { ShareArtifactDialog } from './share-artifact-dialog';

/**
 * What a card or row carries while it is dragged onto a folder (or a crumb):
 * which item, and the folder it is in now. Artifacts and Apps file into the
 * same folders; each has its own drag type, so a drop target can tell them
 * apart during dragover, before it may read the payload.
 */
const ARTIFACT_DRAG_TYPE = 'application/x-kortix-artifact';
const APP_DRAG_TYPE = 'application/x-kortix-app';
export type LibraryDrag = { type: 'artifact' | 'app'; id: string; folderId: string | null };

function startLibraryDrag(event: React.DragEvent, drag: LibraryDrag) {
  event.dataTransfer.setData(drag.type === 'app' ? APP_DRAG_TYPE : ARTIFACT_DRAG_TYPE, JSON.stringify(drag));
  event.dataTransfer.effectAllowed = 'move';
}

export function readLibraryDrag(event: React.DragEvent): LibraryDrag | null {
  for (const type of [ARTIFACT_DRAG_TYPE, APP_DRAG_TYPE]) {
    try {
      const raw = event.dataTransfer.getData(type);
      if (raw) return JSON.parse(raw) as LibraryDrag;
    } catch {
      return null;
    }
  }
  return null;
}

export const isLibraryDrag = (event: React.DragEvent) =>
  event.dataTransfer.types.includes(ARTIFACT_DRAG_TYPE) || event.dataTransfer.types.includes(APP_DRAG_TYPE);

/** The drag handlers of one card or row: none when it may not move (no right, or no folder to move to). */
function useDragSource(drag: LibraryDrag | null) {
  const [dragging, setDragging] = useState(false);
  if (!drag) return { dragging: false, props: {} };
  return {
    dragging,
    props: {
      draggable: true,
      onDragStart: (event: React.DragEvent) => {
        startLibraryDrag(event, drag);
        setDragging(true);
      },
      onDragEnd: () => setDragging(false),
    },
  };
}

/** A card is the rounded preview, then a plain line under it: the name, "Kind · Updated …", the actions. */
const CARD = 'group relative flex flex-col gap-2.5';
const CARD_PREVIEW =
  'bg-background group-hover:border-foreground/20 group-focus-within:border-foreground/20 relative aspect-[16/10] overflow-hidden rounded-lg border transition-colors';
const CARD_FOOTER = 'flex items-start gap-2 px-0.5';
/** The name: a link or button whose ::after covers the whole card or row; the actions sit above it. */
const COVER =
  'truncate text-start outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring';

/**
 * One row of the list view, for an artifact, an App or a folder: the kind glyph, the name, the kind,
 * the state (who can see an artifact, whether an App is up), the last change, and the actions. The
 * column widths are fixed, so the columns line up down the list.
 */
export const LIBRARY_ROW =
  'group/row hover:bg-hover focus-within:bg-hover relative flex h-11 items-center gap-3 px-3 transition-colors duration-(--duration-fast)';
/** A row's ⋯: always there on touch, revealed by hover or focus where there is a pointer. */
export const ROW_ACTIONS =
  'pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-focus-within/row:opacity-100 data-[state=open]:opacity-100';

export function CreatingCard() {
  const t = useTranslations('artifacts');
  return (
    <div className={CARD} aria-busy>
      <div className={`${CARD_PREVIEW} grid place-items-center`}>
        <Loading />
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">{t('untitledDoc')}</span>
          <span className="text-muted-foreground truncate text-xs">{t('creating')}</span>
        </span>
      </div>
    </div>
  );
}

/** "[glyph] Slides · Updated 3 hours ago", then the item's own marks (who can see it, whether it is up). */
function ItemMeta({ kind, updatedAt, space, children }: { kind: LibraryKind; updatedAt: string; space?: string; children?: ReactNode }) {
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const locale = useLocale();
  const Glyph = KIND_ICON[kind];
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
      <Glyph className="size-3.5 shrink-0" aria-hidden />
      <span className="shrink-0">{tApps(`kind.${kind}`)}</span>
      <span aria-hidden>·</span>
      <span className="truncate">
        {t('updated', { time: relativeTime(updatedAt, locale) })}
        {space ? ` · ${space}` : null}
      </span>
      {children}
    </span>
  );
}

/** Who can see an artifact: its visibility glyph, named on hover and for screen readers. */
function VisibilityMark({ artifact }: { artifact: Artifact }) {
  const t = useTranslations('artifacts');
  const VisIcon = VISIBILITY_ICON[artifact.visibility];
  return (
    <Hint label={t(`visibility.${artifact.visibility}`)} side="top" sideOffset={4}>
      <span role="img" className="relative z-10 flex shrink-0" aria-label={t(`visibility.${artifact.visibility}`)}>
        <VisIcon weight="fill" className="size-3.5" aria-hidden />
      </span>
    </Hint>
  );
}

/** Whether an App is up: its status dot, named on hover and for screen readers. An external App claims nothing. */
function StatusMark({ app }: { app: App }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  if (app.external_url) return null;
  const status = appStatus(app, tI18nComplete);
  return (
    <Hint label={status.label} side="top" sideOffset={4}>
      <span role="img" aria-label={status.label} className="relative z-10 flex size-3.5 shrink-0 items-center justify-center">
        <span aria-hidden className={cn('size-1.5 rounded-full', status.dot)} />
      </span>
    </Hint>
  );
}

/**
 * An artifact's ⋯: open it in a new tab, pin it, and for its manager share it, file it in a folder,
 * bind it to a space, or remove it. The same menu on its card and on its row.
 */
export function ArtifactMenu({
  projectId,
  artifact,
  folders,
  current,
  spaces,
  className,
}: {
  projectId: string;
  artifact: Artifact;
  folders: ArtifactFolder[];
  /** The space the artifact resolves to now (`PROJECT_WIDE_SPACE`: project-wide). */
  current: string;
  /** Where "Move to space" can bind it. Empty (spaces off, or none): no submenu. */
  spaces: ManifestSpace[];
  className?: string;
}) {
  const t = useTranslations('artifacts');
  const mutations = useArtifactMutations(projectId);
  const [sharing, setSharing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const moveToFolder = (next: string | null) => {
    if (next === (artifact.folder_id ?? null)) return;
    const name = next ? folders.find((f) => f.folder_id === next)?.name : t('title');
    mutations.update.mutate(
      { artifactId: artifact.artifact_id, folder_id: next },
      {
        onSuccess: () => successToast(name ? t('movedToFolder', { name }) : t('moved')),
        onError: () => errorToast(t('moveFailed')),
      },
    );
  };
  // A space keeps the owning agent; Project-wide clears both, or the agent's own space would still claim it.
  const moveTo = (target: string | null) =>
    mutations.update.mutate(
      { artifactId: artifact.artifact_id, space: target, ...(target === null ? { agent: null } : {}) },
      { onSuccess: () => successToast(t('moved')), onError: () => errorToast(t('moveFailed')) },
    );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={t('actionsFor', { name: artifact.title })} className={cn('text-muted-foreground relative z-10 shrink-0', className)}>
            <DotsThreeIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => window.open(artifact.view_url, '_blank', 'noopener')}>
            <ArrowSquareOutIcon /> {t('openNewTab')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => mutations.pin.mutate({ artifactId: artifact.artifact_id, pinned: !artifact.pinned })}>
            {artifact.pinned ? <PushPinSlashIcon /> : <PushPinIcon />} {artifact.pinned ? t('unpin') : t('pin')}
          </DropdownMenuItem>
          {artifact.can_manage ? (
            <>
              <DropdownMenuItem onSelect={() => setSharing(true)}>
                <ShareNetworkIcon /> {t('share')}
              </DropdownMenuItem>
              {folders.length ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <FolderIcon /> {t('moveToFolder')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-64 overflow-y-auto">
                    <FolderTreeRadioItems folders={folders} value={artifact.folder_id ?? ROOT_FOLDER} onValueChange={moveToFolder} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {spaces.length ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <StackSimpleIcon /> {t('moveTo')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuRadioGroup
                      value={current}
                      onValueChange={(next) => {
                        if (next !== current) moveTo(next === PROJECT_WIDE_SPACE ? null : next);
                      }}
                    >
                      {spaces.map((target) => (
                        <DropdownMenuRadioItem key={target.name} value={target.name}>
                          {target.label || target.name}
                        </DropdownMenuRadioItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuRadioItem value={PROJECT_WIDE_SPACE}>{t('projectWide')}</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
                <XCircleIcon /> {t('remove')}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {sharing ? <ShareArtifactDialog projectId={projectId} artifact={artifact} open onOpenChange={setSharing} /> : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t('removeTitle')}
        description={t('removeHint')}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={mutations.remove.isPending}
        onConfirm={async () => {
          await mutations.remove.mutateAsync(artifact.artifact_id);
          pruneFrames(new Set(), (key) => key.startsWith(`artifact:${artifact.artifact_id}:`), true);
          setRemoving(false);
          successToast(t('removed'));
        }}
      />
    </>
  );
}

/**
 * An App's ⋯: open it in a new tab (an App the viewer may open that serves a page) and, for a
 * viewer who may edit Apps, file it in a folder. Every other App action is in its detail. No menu
 * when it would hold nothing.
 */
export function AppMenu({
  projectId,
  app,
  folders,
  onMoveToFolder,
  className,
}: {
  projectId: string;
  app: App;
  folders: ArtifactFolder[];
  /** Files the App (null: the root). Absent: the viewer may not edit Apps. */
  onMoveToFolder?: (folderId: string | null) => void;
  className?: string;
}) {
  const t = useTranslations('artifacts');
  const openable = app.viewer_can_access !== false && appCan(app, 'preview');
  const movable = !!onMoveToFolder && folders.length > 0;
  if (!openable && !movable) return <span aria-hidden className="size-7 shrink-0" />;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={t('actionsFor', { name: app.name })} className={cn('text-muted-foreground relative z-10 shrink-0', className)}>
          <DotsThreeIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {openable ? (
          // `?open_app=` mints the App's access session and replaces the new tab with the App.
          <DropdownMenuItem
            onSelect={() => window.open(`${uiRoutes().project(projectId)}/apps?open_app=${encodeURIComponent(app.app_id)}`, '_blank', 'noopener')}
          >
            <ArrowSquareOutIcon /> {t('openNewTab')}
          </DropdownMenuItem>
        ) : null}
        {movable ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderIcon /> {t('moveToFolder')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-64 overflow-y-auto">
              <FolderTreeRadioItems folders={folders} value={app.folder_id ?? ROOT_FOLDER} onValueChange={onMoveToFolder!} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Memoized: a tab, a search or another card's change does not re-render it (the list keeps each artifact's identity). */
export const ArtifactCard = memo(function ArtifactCard({
  projectId,
  artifact,
  kind,
  space,
  current,
  spaces,
  folders,
}: {
  projectId: string;
  artifact: Artifact;
  kind: ArtifactKind;
  /** The space chip: only while every space is shown. */
  space?: string;
  current: string;
  spaces: ManifestSpace[];
  folders: ArtifactFolder[];
}) {
  const t = useTranslations('artifacts');
  const queryClient = useQueryClient();
  const warm = () => void prefetchArtifact(queryClient, projectId, artifact.artifact_id).catch(() => {});
  // Drag a card onto a folder (or a crumb) to file it there.
  const drag = useDragSource(
    artifact.can_manage && folders.length ? { type: 'artifact', id: artifact.artifact_id, folderId: artifact.folder_id ?? null } : null,
  );
  return (
    <div className={cn(CARD, 'transition-opacity', drag.dragging && 'opacity-40')} data-kind={kind} {...drag.props}>
      <div className={CARD_PREVIEW}>
        {artifact.view_url ? (
          // The frame lives in the project's frame pool: a tab switch remounts the card, not the page.
          <ArtifactFrame
            frameKey={artifactFrameKey(artifact)}
            preview
            src={artifact.view_url}
            title={artifact.title}
            className="pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0"
          />
        ) : null}
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Link
            href={artifactHref(projectId, artifact.artifact_id)}
            // The card drags, not the link's URL.
            draggable={false}
            className={cn(COVER, 'text-sm font-medium after:rounded-lg')}
            // Warm the viewer's reads before the click lands.
            onPointerEnter={warm}
            onFocus={warm}
          >
            {artifact.title}
          </Link>
          <ItemMeta kind={kind} updatedAt={artifact.updated_at} space={space}>
            <span aria-hidden>·</span>
            <VisibilityMark artifact={artifact} />
            {artifact.pinned ? <PushPinIcon weight="fill" className="size-3.5 shrink-0" aria-label={t('pinned')} /> : null}
          </ItemMeta>
        </span>
        <ArtifactMenu projectId={projectId} artifact={artifact} folders={folders} current={current} spaces={spaces} className="-mt-0.5 -me-1.5" />
      </div>
    </div>
  );
});

/**
 * An App as a card: its live preview, its name, "App · Updated …" and whether it is up. The card
 * opens the App's detail (`onOpen`). `shown` is the App whose preview the card frames
 * (`cardPreviewApp`): the App itself, or the first tab of one that hides its own; null shows the
 * App glyph.
 */
export const AppArtifactCard = memo(function AppArtifactCard({
  projectId,
  app,
  shown,
  space,
  folders,
  onOpen,
  onMoveToFolder,
}: {
  projectId: string;
  app: App;
  shown: App | null;
  /** The space chip: only while every space is shown. */
  space?: string;
  folders: ArtifactFolder[];
  onOpen: (appId: string) => void;
  /** Absent: the viewer may not edit Apps, so the App neither drags nor shows Move to folder. */
  onMoveToFolder?: (app: App, folderId: string | null) => void;
}) {
  // A session only for an App the viewer may open and that offers a preview.
  const canAccess = shown?.viewer_can_access !== false;
  const access = useAppAccess(projectId, shown?.app_id ?? app.app_id, {
    policy: false,
    session: canAccess && !!shown && appCan(shown, 'preview'),
  });
  const drag = useDragSource(onMoveToFolder && folders.length ? { type: 'app', id: app.app_id, folderId: app.folder_id ?? null } : null);
  const AppGlyph = KIND_ICON.app;
  return (
    <div className={cn(CARD, 'transition-opacity', drag.dragging && 'opacity-40')} data-kind="app" {...drag.props}>
      <div className={CARD_PREVIEW}>
        {shown ? (
          <AppPreview
            key={shown.active_deployment_id ?? shown.app_id}
            app={shown}
            url={access.session.data?.url ?? null}
            accessError={!canAccess || access.session.isError}
            interactive={false}
            className="absolute inset-0 aspect-auto size-full"
          />
        ) : (
          <div className="bg-muted/20 text-muted-foreground absolute inset-0 grid place-items-center">
            <AppGlyph className="size-8" aria-hidden />
          </div>
        )}
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <button
            type="button"
            onClick={() => onOpen(app.app_id)}
            className={cn(COVER, 'text-sm font-medium after:rounded-lg')}
          >
            {app.name}
          </button>
          <ItemMeta kind="app" updatedAt={app.updated_at} space={space}>
            {app.external_url ? null : <span aria-hidden>·</span>}
            <StatusMark app={app} />
          </ItemMeta>
        </span>
        <AppMenu
          projectId={projectId}
          app={app}
          folders={folders}
          onMoveToFolder={onMoveToFolder ? (folderId) => onMoveToFolder(app, folderId) : undefined}
          className="-mt-0.5 -me-1.5"
        />
      </div>
    </div>
  );
});

/** The list view's row cells after the name: the kind, the state, the last change. */
function RowCells({ kind, state, updatedAt }: { kind: LibraryKind; state: ReactNode; updatedAt: string }) {
  const tApps = useTranslations('appsList');
  const locale = useLocale();
  return (
    <>
      <span className="text-muted-foreground w-20 shrink-0 truncate text-xs">{tApps(`kind.${kind}`)}</span>
      <span className="text-muted-foreground hidden w-28 shrink-0 items-center gap-1.5 text-xs sm:flex">{state}</span>
      <span className="text-muted-foreground hidden w-32 shrink-0 truncate text-end text-xs whitespace-nowrap tabular-nums md:block">
        {relativeTime(updatedAt, locale)}
      </span>
    </>
  );
}

function KindSlot({ kind }: { kind: LibraryKind }) {
  const Glyph = KIND_ICON[kind];
  return (
    <span className="text-muted-foreground flex w-5 shrink-0 justify-center">
      <Glyph className="size-4" aria-hidden />
    </span>
  );
}

export const ArtifactRow = memo(function ArtifactRow({
  projectId,
  artifact,
  kind,
  current,
  spaces,
  folders,
}: {
  projectId: string;
  artifact: Artifact;
  kind: ArtifactKind;
  current: string;
  spaces: ManifestSpace[];
  folders: ArtifactFolder[];
}) {
  const t = useTranslations('artifacts');
  const VisIcon = VISIBILITY_ICON[artifact.visibility];
  const drag = useDragSource(
    artifact.can_manage && folders.length ? { type: 'artifact', id: artifact.artifact_id, folderId: artifact.folder_id ?? null } : null,
  );
  return (
    <li className={cn(LIBRARY_ROW, drag.dragging && 'opacity-40')} data-kind={kind} {...drag.props}>
      <KindSlot kind={kind} />
      <Link href={artifactHref(projectId, artifact.artifact_id)} draggable={false} className={cn(COVER, 'min-w-0 flex-1 text-sm font-medium')}>
        {artifact.title}
      </Link>
      <RowCells
        kind={kind}
        updatedAt={artifact.updated_at}
        state={
          <>
            <VisIcon weight="fill" className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t(`visibility.${artifact.visibility}`)}</span>
          </>
        }
      />
      <ArtifactMenu projectId={projectId} artifact={artifact} folders={folders} current={current} spaces={spaces} className={ROW_ACTIONS} />
    </li>
  );
});

export const AppRow = memo(function AppRow({
  projectId,
  app,
  folders,
  onOpen,
  onMoveToFolder,
}: {
  projectId: string;
  app: App;
  folders: ArtifactFolder[];
  onOpen: (appId: string) => void;
  onMoveToFolder?: (app: App, folderId: string | null) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const status = appStatus(app, tI18nComplete);
  const drag = useDragSource(onMoveToFolder && folders.length ? { type: 'app', id: app.app_id, folderId: app.folder_id ?? null } : null);
  return (
    <li className={cn(LIBRARY_ROW, drag.dragging && 'opacity-40')} data-kind="app" {...drag.props}>
      <KindSlot kind="app" />
      <button
        type="button"
        onClick={() => onOpen(app.app_id)}
        className={cn(COVER, 'min-w-0 flex-1 text-sm font-medium')}
      >
        {app.name}
      </button>
      <RowCells
        kind="app"
        updatedAt={app.updated_at}
        state={
          <>
            {app.external_url ? null : <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', status.dot)} />}
            <span className="truncate">{status.label}</span>
          </>
        }
      />
      <AppMenu
        projectId={projectId}
        app={app}
        folders={folders}
        onMoveToFolder={onMoveToFolder ? (folderId) => onMoveToFolder(app, folderId) : undefined}
        className={ROW_ACTIONS}
      />
    </li>
  );
});
