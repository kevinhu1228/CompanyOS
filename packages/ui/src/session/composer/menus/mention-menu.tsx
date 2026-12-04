'use client';

import Loading from '../../../primitives/loading';
import { getFileIcon } from '../../../files/project/components/file-icon';
import { listWorkspaceMembers, type ProjectSession } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';
import {
  type Agent,
  type Session,
  useArtifacts,
  useChangeRequests,
  useProjectSearch,
  useWorkspaceApps,
  useWorkspaceCalendarPeople,
  useWorkspaceSessions,
} from '@kortix/sdk/react';
import { useUiViewerId } from '../../../providers/ui-provider';
import { getSessionDisplayTitle } from '../../actions/project-session-list-helpers';
import { useDriveFolder, useProjectDrive } from '../../../files/drives/use-drives';
import {
  CardsThreeIcon,
  ChatTeardropDotsIcon,
  FolderIcon,
  GlobeSimpleIcon,
  GitPullRequestIcon,
  HardDrivesIcon,
  LightningIcon,
  RobotIcon,
  UserIcon,
} from '@phosphor-icons/react';
import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { useCallback, useEffect, useMemo } from 'react';

import { useDebouncedValue } from '../hooks/use-debounced-value';
import { useFileSearch } from '../hooks/use-file-search';
import type { DriveFileHit, MentionSection, MenuRow, PersonSource, SkillSource } from './menu-items';
import { buildMentionSections } from './menu-items';
import { MenuCard, MenuRow as MenuRowButton, MenuSectionHeading, MenuTipFrame } from './menu-shell';
import { AgentMark } from '../../../internal/components/agent-mark';
import { UserAvatar } from '../../../primitives/user-avatar';
import { buildSpaceMentionSections, type SpaceMentionSource } from './space-mentions';
import { availableMentionCategories, type MentionCategoryId, parseMentionQuery } from './mention-categories';

/**
 * Purely presentational — every prop is already the final thing to render.
 * `role="listbox"` / `aria-activedescendant` here, `role="option"` /
 * `aria-selected` per row: this is the accessibility neither
 * `mention-popover.tsx` nor `slash-command-popover.tsx` had.
 */
export function MentionMenu({
  sections,
  selectedIndex,
  loading,
  onSelect,
  onHover,
  space = false,
  notice,
}: {
  sections: MentionSection[];
  selectedIndex: number;
  loading: boolean;
  /** One quiet status line under the rows, e.g. a Drive search that failed. */
  notice?: string;
  /** A space's menu: each row is a face, a name and a quiet second line. */
  space?: boolean;
  onSelect: (row: MenuRow) => void;
  /** Hovering a row makes it the selection — see `MenuRow`'s own comment for
   *  why that is `pointermove` and not `pointerenter`. Keeps this menu's one
   *  highlight honest: what you point at is what Enter takes. */
  onHover?: (row: MenuRow) => void;
}) {
  const t = useTranslations('sessionUi.composerMenus');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // A query that matches nothing keeps the card, with one dead row saying so.
  // Returning `null` made the menu DISAPPEAR mid-word — indistinguishable from
  // the menu having closed, and one backspace brought it back from nowhere.
  if (!sections.length && !loading) {
    return (
      <MenuCard className="w-[min(22rem,calc(100vw-1.5rem))] rounded-lg">
        <p role="status" className="text-muted-foreground px-3 py-2.5 text-sm">
          {space ? t('noOneMatches') : t('noMatches')}
        </p>
        {notice && <p className="text-muted-foreground px-3 pb-2.5 text-xs">{notice}</p>}
      </MenuCard>
    );
  }

  const active = sections.flatMap((section) => section.items).find((row) => row.index === selectedIndex);

  return (
    // `rounded-lg` (8px), the same radius the `/` palette uses, so the two
    // menus read as one system.
    <MenuTipFrame anchorId={active ? `mention-row-${active.index}` : null} tip={rowTip(active)}>
    <MenuCard className="w-[min(22rem,calc(100vw-1.5rem))] rounded-lg">
      <div
        role="listbox"
        data-suggestion-menu="mention"
        aria-label={t('mentionSuggestions')}
        aria-activedescendant={`mention-row-${selectedIndex}`}
        // Focusable for AT, but not a tab stop — keyboard interaction stays in
        // the composer textarea, which proxies arrow/Enter to this listbox.
        tabIndex={-1}
        className="max-h-[19rem] space-y-1.5 overflow-y-auto p-1.5"
      >
        {sections.map((section) => (
          <div key={section.kind}>
            {section.heading ? <MenuSectionHeading>{section.heading}</MenuSectionHeading> : null}
            {section.items.map((row) => (
              <MenuRowButton
                key={`${row.kind}-${row.value}-${row.index}`}
                id={`mention-row-${row.index}`}
                selected={row.index === selectedIndex}
                onSelect={() => onSelect(row)}
                onHover={() => onHover?.(row)}
              >
                {space && row.avatar ? (
                  <>
                    <RowAvatar avatar={row.avatar} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm">{row.label}</span>
                      {row.description ? (
                        <span className="text-muted-foreground truncate text-xs" title={row.description}>
                          {row.description}
                        </span>
                      ) : null}
                    </span>
                  </>
                ) : (
                  <>
                    {/* A person outside a space: its face, on one line like every other row.
                        A change request has no glyph: its number leads the row. */}
                    {row.kind === 'review' ? (
                      <span className="text-muted-foreground shrink-0 text-sm tabular-nums">#{row.value}</span>
                    ) : row.avatar ? (
                      <RowAvatar avatar={row.avatar} />
                    ) : (
                      <RowIcon row={row} />
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm">{rowTitle(row)}</span>
                    {row.description && (
                      <span
                        className={cn(
                          'text-muted-foreground shrink-0 truncate text-xs',
                          // A Drive file's folder can be long: capped so the name keeps its room.
                          row.kind === 'drive' && 'max-w-[8rem]',
                        )}
                        title={row.kind === 'drive' ? row.value : undefined}
                      >
                        {row.description}
                      </span>
                    )}
                  </>
                )}
              </MenuRowButton>
            ))}
          </div>
        ))}
        {loading && (
          <div className="text-muted-foreground flex items-center gap-2 px-2 py-2 text-xs">
            <Loading className="size-3.5" />
            {t('searching')}
          </div>
        )}
        {notice && <p className="text-muted-foreground px-2 py-2 text-xs">{notice}</p>}
      </div>
    </MenuCard>
    </MenuTipFrame>
  );
}

/** What the tooltip beside the highlighted row says, or null when the row says it all. */
function rowTip(row: MenuRow | undefined): string | null {
  if (!row) return null;
  if (row.detail) return row.detail;
  // A file row shows its basename: the tooltip carries the full path.
  if (row.kind === 'file' && row.label.includes('/')) return row.label;
  if (row.kind === 'drive') return row.value;
  return null;
}

function rowTitle(row: MenuRow): string {
  if (row.kind !== 'file') return row.label;
  const clean = row.label.endsWith('/') ? row.label.slice(0, -1) : row.label;
  return clean.split('/').pop() || clean;
}

/** A space row's face: the shared avatars (a person round, an agent its mark), one 22px slot. */
function RowAvatar({ avatar }: { avatar: NonNullable<MenuRow['avatar']> }) {
  return avatar.kind === 'agent' ? (
    <AgentMark slug={avatar.key} size={14} tile={22} />
  ) : (
    <span className="flex shrink-0">
      <UserAvatar email="" name={avatar.name} avatarUrl={avatar.url} colorKey={avatar.key} size="sm" />
    </span>
  );
}

const ICON = 'text-muted-foreground size-4 shrink-0';

/** One face per category, the same glyph the sidebar gives that page. */
export function MentionCategoryIcon({ id, className = ICON }: { id: MentionCategoryId; className?: string }) {
  switch (id) {
    case 'files':
      return <FolderIcon className={className} />;
    case 'drive':
      return <HardDrivesIcon className={className} />;
    case 'skills':
      return <LightningIcon className={className} />;
    case 'artifacts':
      return <CardsThreeIcon className={className} />;
    case 'apps':
      return <GlobeSimpleIcon className={className} />;
    case 'review':
      return <GitPullRequestIcon className={className} />;
    case 'sessions':
      return <ChatTeardropDotsIcon className={className} />;
    case 'agents':
      return <RobotIcon className={className} />;
    case 'people':
      return <UserIcon className={className} />;
  }
}

function RowIcon({ row }: { row: MenuRow }) {
  if (row.kind === 'category') return <MentionCategoryIcon id={row.value as MentionCategoryId} />;
  if (row.kind === 'skill') return <LightningIcon className={ICON} />;
  if (row.kind === 'artifact') return <CardsThreeIcon className={ICON} />;
  if (row.kind === 'app') return <GlobeSimpleIcon className={ICON} />;
  // The agent's pixel mark, the face it has in the agent picker and everywhere else.
  if (row.kind === 'agent') return <AgentMark slug={row.value} size={14} />;
  if (row.kind === 'session') return <ChatTeardropDotsIcon className={ICON} />;
  if (row.label.endsWith('/'))
    return <FolderIcon className="text-muted-foreground size-4 shrink-0" />;
  return getFileIcon(row.label, { className: 'size-4 shrink-0 text-muted-foreground' });
}

/**
 * The project's Drive as an `@` source: the host's project, and what a picked
 * file does (the composer attaches it). Null where Drive is off or the
 * composer has no project.
 */
export interface DriveMentionSource {
  projectId: string;
  onPick: (file: { path: string; name: string; size?: number }) => void;
}

const EMPTY_SKILLS: readonly SkillSource[] = [];

/**
 * A readable name from an email when the directory has none:
 * `jay.suthar@kortix.ai` -> `Jay Suthar`. The email itself stays the token
 * the message sends and the hover text.
 */
export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  const words = local.split(/[._+-]+/).filter(Boolean);
  if (!words.length) return email;
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/**
 * A workspace session as the `@` menu reads a session: its id, display title
 * and last activity. The runtime's own list holds only the sessions inside the
 * current sandbox (one, the current one), so the workspace list is the source.
 * The id is the workspace `session_id`, which the agent addresses with
 * `send_message` when it reads the `<session_ref>`.
 */
function mentionSession(session: ProjectSession): Session {
  const updated = Date.parse(session.last_activity_at ?? session.updated_at);
  return {
    id: session.session_id,
    title: getSessionDisplayTitle(session),
    parentID: session.parent_session_id ?? undefined,
    time: { updated: Number.isNaN(updated) ? 0 : updated, archived: session.archived_at ? 1 : undefined },
  } as unknown as Session;
}

/** A category's name in the viewer's language. Shared by the `@` menu and the `+` menu. */
export function useMentionCategoryLabel(): (id: MentionCategoryId) => string {
  const t = useTranslations('sessionUi.composerMenus');
  return useCallback(
    (id: MentionCategoryId) => {
      switch (id) {
        case 'files':
          return t('catFiles');
        case 'drive':
          return t('drive');
        case 'skills':
          return t('catSkills');
        case 'artifacts':
          return t('catArtifacts');
        case 'apps':
          return t('catApps');
        case 'review':
          return t('catReview');
        case 'sessions':
          return t('catSessions');
        case 'agents':
          return t('catAgents');
        case 'people':
          return t('catPeople');
      }
    },
    [t],
  );
}

export interface MentionMenuHostProps {
  query: string;
  agents: Agent[];
  sessions: Session[];
  currentSessionId: string | undefined;
  /** Inside a space: People and Agents only. */
  spaceMentions?: SpaceMentionSource | null;
  /** The project's Drive files the viewer may read, searched by `query`. */
  drive?: DriveMentionSource | null;
  /** Skills the composer can run, listed under Skills. */
  skills?: readonly SkillSource[];
  /** The project whose artifacts and Apps are listed. Null: neither category. */
  projectId?: string | null;
  /** Fixed at the moment the menu opened (`Date.now()`, computed in
   *  `mention-controller.ts`'s `onStart` — never inside this component's
   *  render, and never refreshed on every keystroke) so this prop's identity
   *  stays stable across a typing session instead of forcing a re-render on
   *  every `onUpdate` purely because a millisecond ticked over. */
  now: number;
  selectedIndex: number;
  onSelect: (row: MenuRow) => void;
  onHover?: (row: MenuRow) => void;
  onRowsChange: (rows: MenuRow[]) => void;
}

/**
 * The stateful half `MentionMenu` above doesn't own: fetches files
 * (`useFileSearch`, debounced + cached — Task 6), combines them with the
 * synchronous agent/session lists via `buildMentionSections` (Task 6), and
 * reports its flat row list back to `MenuNavState` (via `onRowsChange`, wired
 * in `mention-controller.ts`) — which runs OUTSIDE React, from the
 * Suggestion plugin's own `handleKeyDown` — so keyboard nav knows how many
 * rows exist and what Enter/Tab should select. `selectedIndex` stays an
 * external prop; this component never owns it.
 */
export function MentionMenuHost({
  query,
  agents,
  sessions,
  currentSessionId,
  spaceMentions = null,
  drive = null,
  skills = EMPTY_SKILLS,
  projectId = null,
  now,
  selectedIndex,
  onSelect,
  onHover,
  onRowsChange,
}: MentionMenuHostProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('sessionUi.composerMenus');
  const categoryLabel = useMentionCategoryLabel();
  // A bare `@` lists these; `@files:` narrows to one (`mention-categories.ts`).
  const categories = useMemo(
    () => (spaceMentions ? [] : availableMentionCategories({ space: false, drive: !!drive, project: !!projectId })),
    [spaceMentions, drive, projectId],
  );
  const { category: scope, rest } = parseMentionQuery(query, categories);
  // A bare `@` shows only the category list: nothing to search yet.
  const listingCategories = categories.length > 0 && !scope && rest.trim() === '';
  const wants = (id: MentionCategoryId) => !listingCategories && (!scope || scope === id);
  // Artifacts and Apps load only once they are listed: scoped, or a word typed.
  const extrasShown = (id: MentionCategoryId) => !spaceMentions && (scope === id || (!scope && rest.trim() !== ''));
  const artifactsQuery = useArtifacts(extrasShown('artifacts') ? projectId : null);
  const appsQuery = useWorkspaceApps(extrasShown('apps') ? projectId : null);
  // The workspace's people, the viewer excluded: one can't mention oneself.
  const viewerId = useUiViewerId();
  // Names and faces come from the calendar's people list, which answers only
  // where the `calendar` flag is on; elsewhere the workspace members list
  // (an email each, no name) stands in. Either way the mention sends `@email`.
  const crQuery = useChangeRequests(extrasShown('review') ? projectId : null, 'open');
  const changeRequests = useMemo(
    () => (crQuery.data?.change_requests ?? []).map((cr) => ({ number: cr.number, title: cr.title })),
    [crQuery.data],
  );
  const peopleShown = extrasShown('people');
  const peopleQuery = useWorkspaceCalendarPeople(peopleShown ? projectId : null);
  const membersQuery = useQuery({
    queryKey: ['workspace-members', projectId],
    queryFn: () => listWorkspaceMembers(projectId as string),
    enabled: peopleShown && !!projectId && (peopleQuery.isError || peopleQuery.data?.people.length === 0),
    staleTime: 60_000,
  });
  const people = useMemo<PersonSource[]>(() => {
    const named = (peopleQuery.data?.people ?? []).map((person) => ({
      userId: person.user_id,
      name: person.name || (person.email ? nameFromEmail(person.email) : person.handle),
      token: person.email || person.handle,
      email: person.email,
      avatarUrl: person.avatar_url,
    }));
    const fromMembers = (membersQuery.data ?? [])
      .filter((member) => !!member.email)
      .map((member) => ({
        userId: member.user_id,
        name: nameFromEmail(member.email!),
        token: member.email!,
        email: member.email,
      }));
    return (named.length ? named : fromMembers).filter((person) => person.userId !== viewerId);
  }, [peopleQuery.data, membersQuery.data, viewerId]);
  const sessionsShown = !spaceMentions && !!projectId && !listingCategories && (!scope || scope === 'sessions');
  const workspaceSessions = useWorkspaceSessions(projectId ?? '', {
    enabled: sessionsShown,
    q: rest.trim() || undefined,
    limit: 20,
    keepPreviousData: true,
  });
  const mentionSessions = useMemo(
    () => (projectId ? workspaceSessions.sessions.map(mentionSession) : sessions),
    [projectId, workspaceSessions.sessions, sessions],
  );
  // A space's menu lists no files.
  const { files, isLoading } = useFileSearch(rest, !spaceMentions && wants('files'));
  const driveOn = !!drive && !spaceMentions && wants('drive');
  // Both reads answer only with what the viewer may read. Typed text searches
  // the whole Drive (`GET /v1/projects/:id/search`, which needs a 1+ character
  // `q`); a bare `@` lists the viewer's own folder, newest first, the way the
  // Drive page opens (`GET /v1/drives/:id/files`). The listing also stands in
  // until the first search answers.
  const driveQuery = useDebouncedValue(rest, 150);
  const browsing = rest.trim() === '';
  const driveSearch = useProjectSearch(drive?.projectId, { q: driveQuery, limit: 20 }, { enabled: driveOn });
  const workspaceDrive = useProjectDrive(drive?.projectId, driveOn);
  const folder = useDriveFolder(
    driveOn ? (workspaceDrive.data?.driveId ?? null) : null,
    workspaceDrive.data?.personalFolder ?? '/',
  );
  const folderFiles = useMemo<DriveFileHit[] | undefined>(
    () =>
      folder.data?.entries
        .filter((entry) => entry.type === 'file')
        .sort((a, b) => b.mtime - a.mtime)
        .map(({ path, name, size }): DriveFileHit => ({ path, name, kind: 'file', size })),
    [folder.data],
  );
  const driveFiles = !driveOn ? undefined : browsing || !driveSearch.data ? folderFiles : driveSearch.data.hits;
  const sections = useMemo(
    () =>
      spaceMentions ? buildSpaceMentionSections(spaceMentions, query) : buildMentionSections({
        agents,
        sessions: mentionSessions,
        files,
        driveFiles,
        driveHeading: t('drive'),
        query: rest,
        currentSessionId,
        now,
        tI18nComplete,
        skills,
        artifacts: artifactsQuery.data,
        apps: appsQuery.data,
        people,
        changeRequests,
        categories,
        scope,
        categoryLabel,
      }),
    [
      agents, mentionSessions, files, driveFiles, t, rest, currentSessionId, now, tI18nComplete, spaceMentions,
      skills, artifactsQuery.data, appsQuery.data, people, changeRequests, categories, scope, categoryLabel,
    ],
  );
  const sessionsLoading = sessionsShown && workspaceSessions.isLoading;
  const driveLoading =
    driveOn && (browsing ? workspaceDrive.isLoading || folder.isLoading : driveSearch.isFetching && !driveSearch.data);
  const driveFailed = driveOn && (browsing ? workspaceDrive.isError || folder.isError : driveSearch.isError);
  const rows = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  useEffect(() => {
    onRowsChange(rows);
  }, [rows, onRowsChange]);

  return (
    <MentionMenu
      sections={sections}
      selectedIndex={selectedIndex}
      loading={spaceMentions ? false : isLoading || driveLoading || sessionsLoading}
      onSelect={onSelect}
      onHover={onHover}
      space={!!spaceMentions}
      notice={driveFailed ? t('driveSearchFailed') : undefined}
    />
  );
}
