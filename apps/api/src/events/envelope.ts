/**
 * The workspace event envelope and its rules (CloudEvents 1.0 names). Pure: no
 * database, so producers, routes and tests share one set of checks.
 *
 * A type is `<domain>.<object>.<verb>` in lower case, past tense:
 * `slack.message.received`, `session.turn.completed`, `sales.lead.qualified`.
 * Kortix emits the reserved domains below; a person, an agent or an App emits
 * any other domain (a custom event). The server sets `source`, never a client.
 */

/** At most this many JSON bytes of `data` are stored; a larger body is stored truncated. */
export const EVENT_DATA_MAX_BYTES = 256 * 1024;
/** A chain deeper than this is recorded but reaches no handler (loop guard). */
export const EVENT_MAX_DEPTH = 8;
/** At most this many events in one emit call. */
export const EVENT_EMIT_MAX_BATCH = 100;

const TYPE_RE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9_-]+)+$/;
const TYPE_MAX = 200;

/**
 * Domains only Kortix emits. A custom event cannot claim them, so a handler on
 * `email.message.received` reacts to real mail only.
 */
export const RESERVED_EVENT_DOMAINS = [
  'kortix',
  'session',
  'schedule',
  'webhook',
  'trigger',
  'handler',
  'connector',
  'app',
  'change_request',
  'goal',
  'review',
  'slack',
  'teams',
  'telegram',
  'discord',
  'email',
] as const;

export type EventActorType = 'person' | 'session' | 'agent' | 'external' | 'system';

/** What a producer hands to `appendEvents`. */
export interface EventInput {
  type: string;
  /** Who produced it: `slack:<team>`, `trigger:<slug>`, `session:<id>`, `person:<user>`, `app:<slug>`, `kortix`. */
  source: string;
  subject?: string | null;
  /** When it happened at the source. Default: now. */
  time?: Date | string | null;
  data?: Record<string, unknown> | null;
  actor?: { type: EventActorType; id?: string | null } | null;
  sessionId?: string | null;
  /** The parent event. Depth and root follow from it. */
  causedBy?: string | null;
  /** Who may read it: NULL is the whole workspace. */
  audience?: string[] | null;
  /** The source's own id: a second append with the same key returns the stored event. */
  dedupKey?: string | null;
}

/** One stored event, as every reader returns it. */
export interface WorkspaceEvent {
  id: string;
  /** For display: unique and rising, with gaps. */
  position: number;
  /** Where a reader resumes after this event (`after`): opaque. */
  cursor: string;
  type: string;
  source: string;
  subject: string | null;
  time: string;
  recorded_at: string;
  data: Record<string, unknown>;
  actor: { type: string; id: string | null } | null;
  session_id: string | null;
  caused_by: string | null;
  root_id: string;
  depth: number;
  /**
   * Who may read it: null is the whole workspace; else the grants of which a
   * reader needs one (projects/events/visibility.ts). Server-side only.
   */
  audience?: string[] | null;
}

export type EventTypeCheck = { ok: true } | { ok: false; error: string };

/** A well-formed type: lower case, at least two dot-separated segments, at most 200 characters. */
export function checkEventType(type: unknown): EventTypeCheck {
  if (typeof type !== 'string' || type.length === 0) return { ok: false, error: 'type is required' };
  if (type.length > TYPE_MAX) return { ok: false, error: `type is longer than ${TYPE_MAX} characters` };
  if (!TYPE_RE.test(type)) {
    return { ok: false, error: 'type must be lower case `<domain>.<object>.<verb>`: letters, digits, `_` and `-`, at least two segments' };
  }
  return { ok: true };
}

/** The first segment of a type. */
export function eventDomain(type: string): string {
  const dot = type.indexOf('.');
  return dot === -1 ? type : type.slice(0, dot);
}

/** A custom type: well formed and outside the reserved domains. */
export function checkCustomEventType(type: unknown): EventTypeCheck {
  const shape = checkEventType(type);
  if (!shape.ok) return shape;
  const domain = eventDomain(type as string);
  if ((RESERVED_EVENT_DOMAINS as readonly string[]).includes(domain)) {
    return { ok: false, error: `the \`${domain}.\` domain is reserved for events Kortix emits; use your own domain, e.g. \`sales.lead.qualified\`` };
  }
  return { ok: true };
}

/**
 * Store at most EVENT_DATA_MAX_BYTES of `data`. A larger body keeps its byte
 * count and a preview, so a reader sees that it was cut.
 */
export function boundEventData(data: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!data) return {};
  const json = JSON.stringify(data);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= EVENT_DATA_MAX_BYTES) return data;
  return { _truncated: true, _bytes: bytes, _preview: json.slice(0, 4096) };
}

/**
 * A glob over event types, sources or subjects: `*` matches any run of
 * characters, dots included. `slack.*` matches every Slack event,
 * `*.message.received` every inbound message, `*` everything.
 */
export function globMatches(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const parts = pattern.split('*');
  if (!value.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const found = value.indexOf(parts[i]!, at);
    if (found === -1) return false;
    at = found + parts[i]!.length;
  }
  const last = parts[parts.length - 1]!;
  return value.length - at >= last.length && value.endsWith(last);
}

/** True when `value` matches one of the patterns. */
export function anyGlobMatches(patterns: readonly string[], value: string): boolean {
  return patterns.some((pattern) => globMatches(pattern, value));
}

/** The literal prefix of a glob, for an index range scan (`type LIKE 'prefix%'`). */
export function globPrefix(pattern: string): string {
  const star = pattern.indexOf('*');
  return star === -1 ? pattern : pattern.slice(0, star);
}

/** A glob as a SQL LIKE pattern: `%` and `_` escaped, `*` → `%`. */
export function globToLike(pattern: string): string {
  return pattern.replace(/[\\%_]/g, (ch) => `\\${ch}`).replace(/\*/g, '%');
}

/** `time` as a Date; an invalid or missing value is now. */
export function eventTime(value: Date | string | null | undefined, now: Date): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return now;
}
