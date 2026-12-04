/**
 * The one "When" field, with no React in it: who emits an event (its origin),
 * what a typed schedule means, and which rows the field lists for what is
 * typed. A trigger is always `When <event> → Do`; the first rows of the field
 * create the emitter (a schedule, a webhook URL, a connector subscription),
 * the next rows are the events this workspace has seen, and the last row is
 * the typed type or glob itself. Pure, so each rule is testable without
 * rendering.
 */

import { LOG_TRIGGER_GLOB_RE, LOG_TRIGGER_MAX_PATTERNS } from '@kortix/manifest-schema';
import { KORTIX_EVENT_CATALOG, type ProjectTrigger, type TriggerFilterValue, type WorkspaceEventTypeCount } from '@kortix/sdk';

import { type EventApp, groupEventApps } from './event-trigger-copy';
import {
  APP_EVENT_NAME_PATH,
  type ComposerDraft,
  type LegacyEvent,
  eventAppSource,
  globMatches,
  withAppPicked,
  withKind,
} from './trigger-composer-logic';

/* ─── Origin ────────────────────────────────────────────────────────────── */

/**
 * Who emits an event. A row shows it as a small muted label, never as a group
 * or a kind: `app.` an App, `connector.<app>.` a connector, the Kortix
 * prefixes Kortix itself, `schedule.` the clock, `webhook.` a webhook, and
 * every other type a custom emitter (an agent, a script, the CLI).
 */
export type EventOrigin = 'app' | 'connector' | 'kortix' | 'clock' | 'webhook' | 'custom';

/** The type prefixes Kortix emits itself (`apps/api/src/projects/events/producers.ts`). */
const KORTIX_PREFIXES = ['change_request.', 'session.', 'channel.', 'handler.', 'work.', 'trigger.', 'goal.'];
/** The events Kortix records, by type: their origin, and whether they are recorded only while a trigger listens. */
const CATALOG = new Map(KORTIX_EVENT_CATALOG.map((entry) => [entry.type, entry] as const));

/** True when Kortix records this type only while a trigger names it (a session's own lifecycle). */
export function recordedWhenListened(type: string): boolean {
  return CATALOG.get(type.trim())?.recorded === 'when_listened';
}

export interface OriginOf {
  origin: EventOrigin;
  /** The App or connector slug the type names (`gmail` in `connector.gmail.new_email`); null otherwise or for a glob. */
  slug: string | null;
}

/** The origin of one type or glob. */
export function eventOrigin(type: string): OriginOf {
  const value = type.trim();
  const second = value.split('.')[1] ?? '';
  const slug = second && !second.includes('*') ? second : null;
  const known = CATALOG.get(value);
  if (known) return { origin: known.origin, slug: null };
  if (value.startsWith('app.')) return { origin: 'app', slug };
  if (value.startsWith('connector.')) return { origin: 'connector', slug };
  if (KORTIX_PREFIXES.some((prefix) => value.startsWith(prefix))) return { origin: 'kortix', slug: null };
  if (value.startsWith('schedule.')) return { origin: 'clock', slug: null };
  if (value.startsWith('webhook.')) return { origin: 'webhook', slug: null };
  return { origin: 'custom', slug: null };
}

/** The origin of a comma-separated list: the shared one, else custom. */
export function typesOrigin(types: readonly string[]): OriginOf {
  if (types.length === 0) return { origin: 'custom', slug: null };
  const first = eventOrigin(types[0]!);
  const same = types.every((type) => {
    const next = eventOrigin(type);
    return next.origin === first.origin && next.slug === first.slug;
  });
  return same ? first : { origin: 'custom', slug: null };
}

/* ─── Schedule text ─────────────────────────────────────────────────────── */

/**
 * What a typed schedule means, as the trigger body writes it: a six-field
 * cron (seconds first, the composer's format) or a fixed period (`every`).
 */
export type ScheduleGuess = { cron: string; every: null } | { cron: null; every: string };

const DAY_NUMBER: Record<string, number> = {
  sun: 0, sunday: 0, sundays: 0,
  mon: 1, monday: 1, mondays: 1,
  tue: 2, tues: 2, tuesday: 2, tuesdays: 2,
  wed: 3, weds: 3, wednesday: 3, wednesdays: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4,
  fri: 5, friday: 5, fridays: 5,
  sat: 6, saturday: 6, saturdays: 6,
};

const MINUTE_UNITS = new Set(['m', 'min', 'mins', 'minute', 'minutes']);
const HOUR_UNITS = new Set(['h', 'hr', 'hrs', 'hour', 'hours']);
const DAY_UNITS = new Set(['d', 'day', 'days']);
/** Words a schedule sentence may carry that mean nothing on their own. */
const FILLER = new Set(['every', 'each', 'at', 'on', 'and', 'the', 'of', 'in', 'run', 'runs', 'month', 'months']);

/** `9`, `9am`, `9:30`, `9.30pm`, `17:00`, `noon`, `midnight` → hour and minute. */
function parseTime(token: string, bareNumber: boolean): { hour: number; minute: number } | null {
  if (token === 'noon') return { hour: 12, minute: 0 };
  if (token === 'midnight') return { hour: 0, minute: 0 };
  const match = token.match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!match) return null;
  const [, h, m, half] = match;
  // A bare `9` is a time only after `at` or beside a day: `every 9` means nothing.
  if (!m && !half && !bareNumber) return null;
  let hour = Number(h);
  const minute = m ? Number(m) : 0;
  if (minute > 59) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    if (half === 'am' && hour === 12) hour = 0;
    if (half === 'pm' && hour !== 12) hour += 12;
  }
  return hour > 23 ? null : { hour, minute };
}

/** A cron of five or six fields, as written: five gain the seconds field. */
function parseCron(text: string): string | null {
  const fields = text.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return null;
  if (!fields.every((field) => /^[\d*/,-]+$/.test(field))) return null;
  // A schedule needs a digit somewhere: `* * * * *` is every minute, which is still a cron.
  return fields.length === 5 ? `0 ${fields.join(' ')}` : fields.join(' ');
}

/**
 * A typed schedule as the trigger body writes it, or null when the text is
 * not one. Covers what people type: `every monday 9am`, `weekdays at 8:30`,
 * `daily at noon`, `every 15 minutes`, `hourly`, `every 2 days`,
 * `monthly on the 1st`, and a raw cron. A time left out is 09:00.
 */
export function parseScheduleText(raw: string): ScheduleGuess | null {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/,/g, ' ')
    .replace(/(\d)\s+(am|pm)\b/g, '$1$2')
    .replace(/\s+/g, ' ');
  if (!text) return null;
  const cron = parseCron(text);
  if (cron) return { cron, every: null };

  const tokens = text.split(' ');
  const words = tokens.filter((token) => token !== 'every' && token !== 'each');
  // A fixed period: `every 15 minutes`, `every 15m`, `every hour`, `hourly`, `every 2 days`.
  if (words.length <= 2) {
    const [first, second] = words;
    const joined = words.join('');
    const unitMatch = joined.match(/^(\d+)([a-z]+)$/);
    const count = unitMatch ? Number(unitMatch[1]) : second === undefined ? 1 : Number.NaN;
    const unit = unitMatch ? unitMatch[2]! : second === undefined ? (first ?? '') : '';
    if (Number.isInteger(count) && count >= 1) {
      if (MINUTE_UNITS.has(unit)) return { cron: null, every: `${count}m` };
      if (HOUR_UNITS.has(unit) || unit === 'hourly') return { cron: null, every: `${count}h` };
      if (DAY_UNITS.has(unit) && count > 1) return { cron: null, every: `${count}d` };
    }
  }

  let time: { hour: number; minute: number } | null = null;
  const days = new Set<number>();
  let everyDay = false;
  let monthDay: number | null = null;
  let monthly = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token in DAY_NUMBER) {
      days.add(DAY_NUMBER[token]!);
      continue;
    }
    if (token === 'weekday' || token === 'weekdays') {
      for (const day of [1, 2, 3, 4, 5]) days.add(day);
      continue;
    }
    if (token === 'weekend' || token === 'weekends') {
      days.add(0);
      days.add(6);
      continue;
    }
    if (token === 'day' || token === 'days' || token === 'daily' || token === 'everyday') {
      everyDay = true;
      continue;
    }
    if (token === 'monthly') {
      monthly = true;
      continue;
    }
    const ordinal = token.match(/^(\d{1,2})(st|nd|rd|th)$/);
    if (ordinal) {
      const day = Number(ordinal[1]);
      if (day < 1 || day > 31) return null;
      monthDay = day;
      continue;
    }
    if (token === 'month' || token === 'months') monthly = true;
    if (FILLER.has(token)) continue;
    const afterAt = tokens[i - 1] === 'at';
    const parsed = parseTime(token, afterAt || days.size > 0 || everyDay);
    if (parsed && !time) {
      time = parsed;
      continue;
    }
    return null;
  }
  if (!time && days.size === 0 && !everyDay && !monthly && monthDay === null) return null;
  const { hour, minute } = time ?? { hour: 9, minute: 0 };
  if (monthly || monthDay !== null) {
    if (days.size > 0) return null;
    return { cron: `0 ${minute} ${hour} ${monthDay ?? 1} * *`, every: null };
  }
  const weekday = days.size === 0 || days.size === 7 ? '*' : [...days].sort((a, b) => a - b).join(',');
  return { cron: `0 ${minute} ${hour} * * ${weekday}`, every: null };
}

/** Text that starts like a schedule: the schedule row stays in the list while it is half typed. */
export function looksLikeSchedule(raw: string): boolean {
  return /^(every|each|daily|weekly|hourly|monthly|weekday|weekend|at\s|on\s|cron|schedule|mon|tue|wed|thu|fri|sat|sun|\d)/.test(
    raw.trim().toLowerCase(),
  );
}

/* ─── Rows ──────────────────────────────────────────────────────────────── */

/** One row of the field. The first kinds create an emitter; `event` listens to one that exists. */
export type WhenRow =
  | { kind: 'schedule'; key: string; guess: ScheduleGuess | null }
  | { kind: 'webhook'; key: string }
  /** `app` null: browse every app with events (or, with connector events off, say how to turn them on). */
  | { kind: 'connector'; key: string; app: EventApp | null }
  /** `count` null: an event this workspace has not seen yet. `typed`: the text as typed. */
  | { kind: 'event'; key: string; type: string; count: number | null; typed: boolean };

/** What a row writes: the kind of trigger body it maps to. */
export type WhenRowKind = 'cron' | 'webhook' | 'event' | 'log';

export function rowBodyKind(row: WhenRow): WhenRowKind {
  if (row.kind === 'schedule') return 'cron';
  if (row.kind === 'webhook') return 'webhook';
  if (row.kind === 'connector') return 'event';
  return 'log';
}

/** Event rows shown with nothing typed. */
const SEEN_CAP = 8;
/** Event rows shown for a search. */
const MATCH_CAP = 12;
/** Connector rows shown for a search. */
const CONNECTOR_CAP = 4;
/** The project's own connectors shown with nothing typed, before "Connect an app". */
const YOUR_CONNECTORS = 3;
const CREATE_WORDS = { webhook: ['webhook', 'url', 'http'], connector: ['connect', 'connector', 'composio', 'app'] };

const startsEither = (typed: string, words: readonly string[]) =>
  words.some((word) => word.startsWith(typed) || typed.startsWith(word));

/** The typed globs, split on commas. */
function typedGlobs(query: string): string[] {
  return query
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** A typed list the API accepts as event type globs. */
export function validTypedGlobs(query: string): boolean {
  const globs = typedGlobs(query);
  return globs.length > 0 && globs.length <= LOG_TRIGGER_MAX_PATTERNS && globs.every((glob) => LOG_TRIGGER_GLOB_RE.test(glob));
}

export interface WhenRowsInput {
  query: string;
  /** Types this workspace has seen, with counts (`useWorkspaceEventTypes`). */
  seen: readonly WorkspaceEventTypeCount[];
  /** Types worth offering before they are seen: `app.<slug>.*` for each App that sends events, `change_request.merged`. */
  known: readonly string[];
  /** Apps with connector events; null while connector events are off for the workspace. */
  connectorApps: readonly EventApp[] | null;
  /** Which body kinds may be picked. An edit keeps its kind: the API cannot change a trigger's type. */
  kinds?: readonly WhenRowKind[];
}

/**
 * The field's rows for what is typed, in order: the rows that create an
 * emitter (schedule, webhook URL, connector), then the events seen in the
 * workspace and the known ones, then the typed type or glob. A typed glob
 * (`lead.*`) moves ahead of the seen events: it is what the person asked for.
 */
export function whenRows(input: WhenRowsInput): WhenRow[] {
  const query = input.query.trim();
  const lower = query.toLowerCase();
  const allowed = (kind: WhenRowKind) => !input.kinds || input.kinds.includes(kind);
  const rows: WhenRow[] = [];

  const guess = parseScheduleText(query);
  if (allowed('cron') && (!query || guess || looksLikeSchedule(query))) {
    rows.push({ kind: 'schedule', key: 'schedule', guess });
  }
  if (allowed('webhook') && (!query || startsEither(lower, CREATE_WORDS.webhook))) {
    rows.push({ kind: 'webhook', key: 'webhook' });
  }
  if (allowed('event')) {
    if (input.connectorApps === null) {
      if (!query || startsEither(lower, CREATE_WORDS.connector)) rows.push({ kind: 'connector', key: 'connector', app: null });
    } else if (!query) {
      const { yours } = groupEventApps([...input.connectorApps], '');
      for (const app of yours.slice(0, YOUR_CONNECTORS)) rows.push({ kind: 'connector', key: `connector:${app.source ?? app.provider}:${app.app}`, app });
      rows.push({ kind: 'connector', key: 'connector', app: null });
    } else if (!guess) {
      const { yours, more } = groupEventApps([...input.connectorApps], query);
      for (const app of [...yours, ...more].slice(0, CONNECTOR_CAP)) {
        rows.push({ kind: 'connector', key: `connector:${app.source ?? app.provider}:${app.app}`, app });
      }
      if (startsEither(lower, CREATE_WORDS.connector)) rows.push({ kind: 'connector', key: 'connector', app: null });
    }
  }
  if (!allowed('log') || guess) return rows;

  const counts = new Map(input.seen.map((entry) => [entry.type, entry.count] as const));
  const candidates = [
    ...input.seen.map((entry) => entry.type),
    ...input.known.filter((type) => !counts.has(type)),
  ];
  const globs = typedGlobs(lower);
  const glob = globs.some((part) => part.includes('*'));
  const matches = !query
    ? candidates.slice(0, SEEN_CAP)
    : candidates
        .filter((type) =>
          glob ? globs.some((part) => globMatches(part, type)) : globs.some((part) => type.toLowerCase().includes(part)),
        )
        .slice(0, MATCH_CAP);
  const eventRows: WhenRow[] = matches.map((type) => ({
    kind: 'event',
    key: `event:${type}`,
    type,
    count: counts.get(type) ?? null,
    typed: false,
  }));
  const exact = matches.length === 1 && matches[0] === query;
  // What is typed is offered as an event only when it can name one: a type has a dot, a glob a `*`.
  // A plain word (`session`, `gmail`) searches; it is no event.
  const namesEvents = typedGlobs(query).every((part) => part.includes('.') || part.includes('*'));
  if (query && !exact && namesEvents && validTypedGlobs(query)) {
    const typedCount = input.seen
      .filter((entry) => typedGlobs(query).some((part) => globMatches(part, entry.type)))
      .reduce((sum, entry) => sum + entry.count, 0);
    const typed: WhenRow = { kind: 'event', key: `typed:${query}`, type: typedGlobs(query).join(', '), count: typedCount || null, typed: true };
    return glob ? [...rows, typed, ...eventRows] : [...rows, ...eventRows, typed];
  }
  return [...rows, ...eventRows];
}

/** Events a schedule or a webhook row creates already: not offered again as events to listen to. */
const EMITTER_TYPES = new Set(['schedule.fired', 'webhook.received', 'trigger.fired_manually']);

/**
 * The types worth offering before the log has seen them: each App that sends
 * events, then every event Kortix records (`KORTIX_EVENT_CATALOG`), so a
 * trigger can name one before it ever happened.
 */
export function knownEventTypes(appSlugs: readonly string[]): string[] {
  return [
    ...appSlugs.map((slug) => `app.${slug}.*`),
    ...KORTIX_EVENT_CATALOG.map((entry) => entry.type).filter((type) => !EMITTER_TYPES.has(type)),
  ];
}

/* ─── Pick ──────────────────────────────────────────────────────────────── */

/**
 * The draft after a row is picked. The Then block and a typed name stay. A
 * schedule row writes the parsed schedule (none parsed: the builder's
 * default); "New webhook URL" gets a signing key; a connector row opens that
 * app's events; an event row sets the type globs. A legacy trigger's event
 * stays legacy only while the same event is picked again.
 */
export function withWhenPicked(draft: ComposerDraft, row: WhenRow, signingKey: () => string): ComposerDraft {
  if (row.kind === 'schedule') {
    const next = withKind(draft, 'cron');
    if (!row.guess) return next;
    return row.guess.every !== null
      ? { ...next, every: row.guess.every, runAt: null }
      : { ...next, cron: row.guess.cron, every: null, runAt: null };
  }
  if (row.kind === 'webhook') return { ...withKind(draft, 'webhook'), signingKey: draft.signingKey || signingKey() };
  if (row.kind === 'connector') {
    return withAppPicked(withKind(draft, 'event'), row.app?.app ?? null, row.app ? eventAppSource(row.app) : null);
  }
  return { ...withKind(draft, 'log'), logTypes: row.type };
}

/** Back to the field: nothing is picked, and the old choice is the text to start from. */
export function withWhenCleared(draft: ComposerDraft): { draft: ComposerDraft; query: string } {
  const query = draft.kind === 'log' ? draft.logTypes : '';
  return { draft: { ...withKind(draft, 'log'), logTypes: '' }, query };
}

/** Nothing picked yet: the composer shows the field. */
export function whenPicked(draft: Pick<ComposerDraft, 'kind' | 'logTypes'>): boolean {
  return draft.kind !== 'log' || draft.logTypes.trim() !== '';
}

/* ─── A legacy trigger as its event ─────────────────────────────────────── */

/**
 * A saved `type: app` or `type: change_request` trigger as the event it
 * listens to: `app.<slug>.<name>` (`*` for every event of the App) and
 * `change_request.merged`, with the filter entries that belong to that event.
 * Null for every other trigger.
 */
export function legacyEventOf(
  trigger: Pick<ProjectTrigger, 'type' | 'app' | 'filter'>,
): LegacyEvent | null {
  const filter = trigger.filter ?? {};
  if (trigger.type === 'app') {
    const name = filter[APP_EVENT_NAME_PATH];
    const named = typeof name === 'string' && name.trim() && name.trim() !== '*' ? name.trim() : null;
    const kept: Record<string, TriggerFilterValue> = name !== undefined ? { [APP_EVENT_NAME_PATH]: name } : {};
    return { type: 'app', types: `app.${trigger.app ?? '*'}.${named ?? '*'}`, filter: kept };
  }
  if (trigger.type === 'change_request') {
    const base = filter.base;
    return { type: 'change_request', types: 'change_request.merged', filter: base !== undefined ? { base } : {} };
  }
  return null;
}

/** The branch a legacy merge trigger is limited to, for its filter note; null for any branch. */
export function legacyBranch(legacy: LegacyEvent | null): string | null {
  const base = legacy?.type === 'change_request' ? legacy.filter.base : undefined;
  return typeof base === 'string' && base.trim() ? base.trim() : null;
}
