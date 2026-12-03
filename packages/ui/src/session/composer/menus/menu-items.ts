import type { Agent, Session } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';
import { translateUiCatalogText } from '../../../i18n/ui-catalog/localize-ui-catalog';
import { REMAINING_UI_TRANSLATION_KEYS } from '../../../i18n/ui-catalog/remaining-ui-translation-keys.generated';
import type { UiTranslator } from '../../../i18n';

import type { MentionKind } from '../types';
import type { MentionCategoryId } from './mention-categories';

/**
 * What a row is. Every `MentionKind` (a reference the editor stores), plus:
 * `category` (types `@files:` and scopes the menu), `skill` (inserts a
 * command chip), `artifact` (inserts the artifact's Files path as a file
 * mention).
 */
export type MenuRowKind = MentionKind | 'category' | 'skill' | 'artifact';

export interface MenuRow {
  index: number;
  kind: MenuRowKind;
  label: string;
  value: string;
  description?: string;
  /** A space's `@` menu: the row's face (a person round, an agent its mark). */
  avatar?: { kind: 'person' | 'agent'; key: string; name: string; url: string | null };
  /** A Drive file's bytes: one past the message limit is refused before it downloads. */
  size?: number;
  /** Longer text shown in the tooltip beside the highlighted row (a skill's description). */
  detail?: string;
}

export interface MentionSection {
  kind: MenuRowKind;
  heading: string;
  items: MenuRow[];
}

export function formatRelativeTime(timestamp: number, now: number): string {
  const minutes = Math.floor((now - timestamp) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

/** A Drive search hit (`searchProject`), as the `@` menu reads it. */
export interface DriveFileHit {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  size: number;
}

export interface BuildMentionSectionsInput {
  agents: Agent[];
  sessions: Session[];
  files: string[];
  /** Drive hits for `query`, already filtered by the server to what the viewer may read. */
  driveFiles?: readonly DriveFileHit[];
  /** The Drive section's heading, in the host's words. */
  driveHeading?: string;
  query: string;
  currentSessionId: string | undefined;
  /** Injected so the test is deterministic. */
  now?: number;
  tI18nComplete?: UiTranslator;
  /** Skills (`Command.source === 'skill'`): picked as a command chip. */
  skills?: readonly SkillSource[];
  /** The project's artifacts: picked as a file mention of their Files path. */
  artifacts?: readonly ArtifactSource[];
  /** The project's Apps: picked as a plain-text chip naming the App and its URL. */
  apps?: readonly AppSource[];
  /** The workspace's people: picked as a person chip that sends `@<token>`. */
  people?: readonly PersonSource[];
  /** Open change requests: picked as a `#12 Title` chip. */
  changeRequests?: readonly ChangeRequestSource[];
  /**
   * The categories a bare `@` lists. Omitted (a space, a test), a bare `@`
   * lists rows the old way.
   */
  categories?: readonly MentionCategoryId[];
  /** `@files:` narrows the menu to this one category. */
  scope?: MentionCategoryId | null;
  /** A category's label in the host's words. */
  categoryLabel?: (id: MentionCategoryId) => string;
}

export interface SkillSource {
  name: string;
  description?: string;
}

export interface ArtifactSource {
  title: string;
  path: string;
  description?: string | null;
}

export interface ChangeRequestSource {
  number: number;
  title: string;
}

export interface PersonSource {
  userId: string;
  name: string;
  /** What the message carries after `@`: the email, else the person's handle. */
  token: string;
  email?: string | null;
  avatarUrl?: string | null;
}

export interface AppSource {
  name: string;
  url: string;
  description?: string | null;
}

const SESSION_LIMIT = 5;
const FILE_LIMIT = 20;
const DRIVE_LIMIT = 8;
/** Skills, artifacts and Apps per section in an unscoped search. */
const EXTRA_LIMIT = 5;
/** Rows per section once `@files:` scopes the menu to one category. */
const SCOPED_LIMIT = 50;

/** The folder a Drive path sits in: `/Company/a.png` → `/Company`, `/a.png` → `/`. */
export function driveFolderOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : '/';
}

/**
 * A session also matches when the query hits a file path it changed
 * (`summary.diffs[].file`) — not just its title or id. This preserves a real
 * discovery path from the live implementation
 * (session-chat-input.tsx:669-684): typing `@auth.ts` surfaces past sessions
 * that touched `auth.ts` even when neither the title nor the id mentions it.
 */
function sessionMatchesQuery(session: Session, q: string): boolean {
  const title = (session.title || '').toLowerCase();
  if (title.includes(q)) return true;
  if (session.id.toLowerCase().includes(q)) return true;
  const diffs = session.summary?.diffs;
  if (Array.isArray(diffs)) {
    return diffs.some((d) => (d.file || '').toLowerCase().includes(q));
  }
  return false;
}

export function buildMentionSections({
  agents,
  sessions,
  files,
  driveFiles = [],
  driveHeading = 'Drive',
  query,
  currentSessionId,
  now = 0,
  tI18nComplete,
  skills = [],
  artifacts = [],
  apps = [],
  people = [],
  changeRequests = [],
  categories,
  scope = null,
  categoryLabel,
}: BuildMentionSectionsInput): MentionSection[] {
  const heading = (value: string) =>
    tI18nComplete
      ? translateUiCatalogText(value, tI18nComplete, REMAINING_UI_TRANSLATION_KEYS)
      : value;
  const q = query.toLowerCase();
  let index = 0;
  const sections: MentionSection[] = [];
  const label = (id: MentionCategoryId) => categoryLabel?.(id) ?? id;

  // A bare `@` lists the categories; picking one types `@files:`.
  if (categories?.length && !scope && q.trim() === '') {
    return [
      {
        kind: 'category',
        heading: '',
        items: categories.map((id) => ({ index: index++, kind: 'category' as const, label: label(id), value: id })),
      },
    ];
  }
  // `@fil` (no colon yet): the categories whose name starts with what was
  // typed come first, so a category is one Enter away while typing its name.
  if (categories?.length && !scope) {
    const typed = q.trim();
    const matching = categories.filter((id) => id.startsWith(typed) || label(id).toLowerCase().startsWith(typed));
    if (matching.length) {
      sections.push({
        kind: 'category',
        heading: '',
        items: matching.map((id) => ({ index: index++, kind: 'category' as const, label: label(id), value: id })),
      });
    }
  }
  // `@files:` lists one category only, with room for more rows.
  const wants = (id: MentionCategoryId) => !scope || scope === id;
  const cap = (limit: number) => (scope ? SCOPED_LIMIT : limit);
  const scopedHeading = (id: MentionCategoryId, fallback: string) => (scope ? label(id) : fallback);

  // No `primary` filter here: the `@` menu lists every agent by name, the way
  // you hand work to any agent. Only the toolbar's `AgentSelector` leads with
  // the primary agents.
  const agentRows: MenuRow[] = [];
  for (const a of wants('agents') ? agents : []) {
    const name = a.name || '';
    // The row reads the name every other surface shows; the slug stays the value.
    const label = name ? agentDisplayName(name, a.title) : '';
    if (!name.toLowerCase().includes(q) && !label.toLowerCase().includes(q)) continue;
    agentRows.push({ index: index++, kind: 'agent', label, value: name });
  }
  if (agentRows.length) sections.push({ kind: 'agent', heading: scopedHeading('agents', heading('Agents')), items: agentRows });

  const sessionRows: MenuRow[] = [];
  for (const s of wants('sessions') ? sessions : []) {
    if (sessionRows.length >= cap(SESSION_LIMIT)) break;
    if (s.parentID || s.time.archived || s.id === currentSessionId) continue;
    if (!sessionMatchesQuery(s, q)) continue;
    const ago = formatRelativeTime(s.time.updated, now);
    const count = s.summary?.files;
    sessionRows.push({
      index: index++,
      kind: 'session',
      label: s.title || s.id,
      value: s.id,
      description: count ? `${ago} · ${count} file${count === 1 ? '' : 's'} changed` : ago,
    });
  }
  if (sessionRows.length)
    sections.push({ kind: 'session', heading: scopedHeading('sessions', heading('Sessions')), items: sessionRows });

  const fileRows: MenuRow[] = (wants('files') ? files : [])
    .filter((f) => q.length === 0 || f.toLowerCase().includes(q))
    .slice(0, cap(FILE_LIMIT))
    .map((f) => ({ index: index++, kind: 'file' as const, label: f, value: f }));
  if (fileRows.length) sections.push({ kind: 'file', heading: scopedHeading('files', heading('Files')), items: fileRows });

  // Files only, matched by name or folder (the search also matches text), one
  // row per path. The folder is always shown: two `logo.png` differ only there.
  const seen = new Set<string>();
  const driveRows: MenuRow[] = [];
  for (const hit of wants('drive') ? driveFiles : []) {
    if (driveRows.length >= cap(DRIVE_LIMIT)) break;
    if (hit.kind !== 'file' || seen.has(hit.path) || !hit.path.toLowerCase().includes(q)) continue;
    seen.add(hit.path);
    driveRows.push({ index: index++, kind: 'drive', label: hit.name, value: hit.path, description: driveFolderOf(hit.path), size: hit.size });
  }
  if (driveRows.length) sections.push({ kind: 'drive', heading: driveHeading, items: driveRows });

  // Skills, artifacts and Apps: listed once a word is typed, or when scoped.
  const listExtras = !!scope || q.trim() !== '';
  const matches = (...texts: (string | null | undefined)[]) =>
    q.trim() === '' || texts.some((t) => (t ?? '').toLowerCase().includes(q));
  const extraCap = scope ? SCOPED_LIMIT : EXTRA_LIMIT;

  const skillRows: MenuRow[] = [];
  for (const skill of listExtras && wants('skills') ? skills : []) {
    if (skillRows.length >= extraCap) break;
    if (!skill.name || !matches(skill.name)) continue;
    skillRows.push({ index: index++, kind: 'skill', label: skill.name, value: skill.name, detail: skill.description || undefined });
  }
  if (skillRows.length) sections.push({ kind: 'skill', heading: label('skills'), items: skillRows });

  const artifactRows: MenuRow[] = [];
  for (const artifact of listExtras && wants('artifacts') ? artifacts : []) {
    if (artifactRows.length >= extraCap) break;
    if (!artifact.path || !matches(artifact.title, artifact.path)) continue;
    artifactRows.push({
      index: index++,
      kind: 'artifact',
      label: artifact.title || artifact.path,
      value: artifact.path,
      detail: artifact.description || artifact.path,
    });
  }
  if (artifactRows.length) sections.push({ kind: 'artifact', heading: label('artifacts'), items: artifactRows });

  const appRows: MenuRow[] = [];
  for (const app of listExtras && wants('apps') ? apps : []) {
    if (appRows.length >= extraCap) break;
    if (!app.name || !matches(app.name, app.url)) continue;
    appRows.push({
      index: index++,
      kind: 'app',
      label: app.name,
      // The App travels as `@<name> (<url>)` in the message text: the agent
      // learns which App and where it runs, with no new reference block.
      value: `${app.name} (${app.url})`,
      detail: app.description || app.url,
    });
  }
  if (appRows.length) sections.push({ kind: 'app', heading: label('apps'), items: appRows });

  const reviewRows: MenuRow[] = [];
  for (const cr of listExtras && wants('review') ? changeRequests : []) {
    if (reviewRows.length >= extraCap) break;
    if (!matches(cr.title, `#${cr.number}`, String(cr.number))) continue;
    reviewRows.push({ index: index++, kind: 'review', label: cr.title, value: String(cr.number), detail: cr.title });
  }
  if (reviewRows.length) sections.push({ kind: 'review', heading: label('review'), items: reviewRows });

  const personRows: MenuRow[] = [];
  for (const person of listExtras && wants('people') ? people : []) {
    if (personRows.length >= extraCap) break;
    if (!person.name || !matches(person.name, person.email, person.token)) continue;
    personRows.push({
      index: index++,
      kind: 'person',
      label: person.name,
      value: person.token,
      // The email in the tooltip, unless the row already shows it as the name.
      detail: person.email && person.email !== person.name ? person.email : undefined,
      avatar: { kind: 'person', key: person.userId, name: person.name, url: person.avatarUrl ?? null },
    });
  }
  if (personRows.length) sections.push({ kind: 'person', heading: label('people'), items: personRows });

  return sections;
}
