/**
 * The "New trigger" composer's rules, with no React in them: the draft, the
 * name that follows it, the sentence that sums it up, what blocks the Create
 * button, and the order Create does its writes in. Pure, so each rule is
 * testable without rendering.
 */

import type { UiTranslator } from '../../../i18n';
import type { App, CreateProjectTriggerInput, ProjectTriggerEventType, TriggerFilterValue } from '@kortix/sdk';
import { type ModelKey, modelKeyToWire } from '@kortix/sdk/react';

import type { SharingSelection } from '../../../access/sharing-picker';
import {
  type ConfigDraft,
  type EventApp,
  type SchemaField,
  accountToWrite,
  appConnectors,
  configProblem,
  draftToConfig,
  defaultEventName,
  defaultEventPrompt,
  selectedAccountLabel,
} from './event-trigger-copy';
import { LOG_TRIGGER_GLOB_RE, LOG_TRIGGER_MAX_PATTERNS, parseDurationSeconds } from '@kortix/manifest-schema';
import {
  type SessionMode,
  describeCadence,
  describeEvery,
  describeOneOff,
} from './schedule-copy';
import { type ConditionRow, conditionNeedsValue, rowsToConditions } from './schedule-fields';

/** A block of the composer. Problems point at one, in the order a person meets them. */
export type ComposerBlock = 'when' | 'then' | 'name' | 'options';

/**
 * The body a draft writes. Every trigger is `When <event> → Do`; these are
 * the four bodies the API stores: a schedule (`cron`), a webhook URL
 * (`webhook`), a connector subscription (`event`) and any event of the
 * workspace log (`log`), App and change request events included.
 */
export type DraftKind = 'log' | 'cron' | 'webhook' | 'event';

/**
 * A trigger saved as `type: app` or `type: change_request`, before both became
 * events of the log. It reads as its event (`app.<slug>.<name>`,
 * `change_request.merged`) and keeps its type, and the filter entries that
 * name its event, until the person changes the event: then Save writes a
 * `type: log` body.
 */
export interface LegacyEvent {
  type: 'app' | 'change_request';
  /** The event as the field shows it, the same text as `logTypes` while unchanged. */
  types: string;
  /** The filter entries that are part of the event (`event.name`, `base`): kept while the event is unchanged. */
  filter: Record<string, TriggerFilterValue>;
}

export interface ComposerDraft {
  kind: DraftKind;
  // When: schedule
  cron: string;
  runAt: string | null;
  /**
   * A fixed period (`every: 1h` in kortix.yaml) as typed, e.g. `15m`, `1h`,
   * `1d`. Null = a calendar schedule (`cron`) or a one-off (`runAt`).
   */
  every: string | null;
  timezone: string;
  // When: webhook
  signingKey: string;
  // When: app event
  /** Provider app slug (`gmail`). Null until an app is picked. */
  appSlug: string | null;
  /**
   * Event source of the picked app (`composio`, `mcp`): one app slug can be
   * listed by both. Null: match the slug alone (a trigger saved by an older API).
   */
  appSource: string | null;
  /** The project's connector (profile) the trigger runs on. Null = the app's first. */
  profile: string | null;
  /** Label of a shared account on that profile. Null = the profile's default. */
  account: string | null;
  eventType: ProjectTriggerEventType | null;
  configDraft: ConfigDraft;
  /** A saved `type: app` or `type: change_request` trigger; null for every other draft. */
  legacy: LegacyEvent | null;
  // When: any event of the workspace log (`type: log`)
  /** The event types as typed: globs, comma-separated (`lead.*, order.placed`). */
  logTypes: string;
  /** A subject glob the event must match (`on.subject`). Empty = any subject. */
  logSubject: string;
  /** A source glob the event must match (`on.source`). Empty = any source. */
  logSource: string;
  // Then
  /** `agent` runs an agent with the instruction. `app` calls one of the project's Apps (`run: { app, path }`). */
  thenKind: 'agent' | 'app';
  /** The App a fire calls. Null until one is picked. */
  targetApp: string | null;
  /** The HTTP path on that App, starting with `/`. */
  targetPath: string;
  targetMethod: 'POST' | 'GET';
  /** A fixed JSON body saved on the trigger. The form does not edit it; Save keeps it. */
  targetPayload: Record<string, unknown> | null;
  instruction: string;
  agent: string | null;
  model: ModelKey | null;
  /** The name the person typed. Null = follow {@link autoName}. */
  nameOverride: string | null;
  // Options
  mode: SessionMode;
  pinnedSessionId: string | null;
  sessionKey: string;
  conditions: ConditionRow[];
  customId: string;
  secretName: string;
  startActive: boolean;
  sessionAccess: SharingSelection;
  /** The channel or DM its runs post to (`chat`). Null = none: runs land in `#general`. */
  spaceId: string | null;
  /** Run limits (KRTX-1721) as typed. Empty = unset: 60 an hour, no daily cap. */
  maxRunsPerHour: string;
  maxRunsPerDay: string;
  /** Overlap (KRTX-1721), fresh mode only. `default`: skip for a schedule, allow for the others. */
  overlap: 'default' | 'skip' | 'allow';
}

/** The sharing a space implies: a channel thread is project-visible; a DM thread is the viewer's. */
export function spaceTriggerAccess(kind: 'channel' | 'dm', viewerId: string | undefined): SharingSelection {
  return kind === 'dm' && viewerId
    ? { mode: 'members', memberIds: [viewerId], groupIds: [] }
    : { mode: 'project', memberIds: [], groupIds: [] };
}

const sameAccess = (a: SharingSelection, b: SharingSelection) => JSON.stringify(a) === JSON.stringify(b);

/**
 * "Post to" picks a space. The sharing follows the space only while the person
 * has not chosen their own (it is still `base` or what the old space implied);
 * a DM always sets its sharing and its agent, as the API requires. "No channel"
 * gives back `base` when the sharing was only the space's.
 */
export function postToChange(
  draft: Pick<ComposerDraft, 'sessionAccess'>,
  next: { spaceId: string; kind: 'channel' | 'dm'; dmAgentName: string | null } | null,
  context: { base: SharingSelection; current: { kind: 'channel' | 'dm' } | null; viewerId: string | undefined },
): Partial<ComposerDraft> {
  const implied = context.current ? spaceTriggerAccess(context.current.kind, context.viewerId) : null;
  const untouched =
    sameAccess(draft.sessionAccess, context.base) || (implied !== null && sameAccess(draft.sessionAccess, implied));
  if (!next) return { spaceId: null, ...(untouched ? { sessionAccess: context.base } : {}) };
  return {
    spaceId: next.spaceId,
    ...(next.kind === 'dm' || untouched ? { sessionAccess: spaceTriggerAccess(next.kind, context.viewerId) } : {}),
    ...(next.kind === 'dm' && next.dmAgentName ? { agent: next.dmAgentName } : {}),
  };
}

/** A run-limit input as the API wants it: empty → null (unset), else the number. */
export function runCapFromInput(raw: string): number | null {
  const value = raw.trim();
  return value ? Number(value) : null;
}

export function initialDraft(init: {
  kind?: DraftKind | null;
  agent?: string | null;
  appSlug?: string | null;
  appSource?: string | null;
  profile?: string | null;
  spaceId?: string | null;
}): ComposerDraft {
  return {
    // Any event of the workspace log is the general case: the composer opens on it.
    kind: init.kind ?? 'log',
    cron: '0 0 9 * * *',
    runAt: null,
    every: null,
    timezone: 'UTC',
    signingKey: '',
    appSlug: init.appSlug ?? null,
    appSource: init.appSource ?? null,
    profile: init.profile ?? null,
    account: null,
    eventType: null,
    configDraft: {},
    legacy: null,
    logTypes: '',
    logSubject: '',
    logSource: '',
    thenKind: 'agent',
    targetApp: null,
    targetPath: '/',
    targetMethod: 'POST',
    targetPayload: null,
    instruction: '',
    agent: init.agent ?? null,
    model: null,
    nameOverride: null,
    mode: 'fresh',
    pinnedSessionId: null,
    sessionKey: '',
    conditions: [],
    customId: '',
    secretName: '',
    startActive: true,
    sessionAccess: { mode: 'private', memberIds: [], groupIds: [] },
    spaceId: init.spaceId ?? null,
    maxRunsPerHour: '',
    maxRunsPerDay: '',
    overlap: 'default',
  };
}

/* ─── Keys and slugs ────────────────────────────────────────────────────── */

/**
 * A random signing key, hex-encoded.
 *
 * NO `Math.random` fallback. This key SIGNS webhook payloads, so a predictable
 * one is forgeable — and V8's `Math.random` is xorshift128+, whose internal
 * state is recoverable from a handful of outputs, so the old fallback produced
 * a key an attacker could reproduce (CodeQL js/insecure-randomness, #6471).
 * `crypto.getRandomValues` is available in every browser back to IE11 and in
 * Node >= 19, so that branch was dead code that could only ever weaken the key.
 * Refusing is the correct failure here: no key at all is safer than one that
 * looks random and is not.
 */
export function generateSigningKey(): string {
  if (typeof crypto === 'undefined' || !('getRandomValues' in crypto)) {
    throw new Error('Cannot generate a signing key: this browser has no secure random source.');
  }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Saved-secret names are UPPER_SNAKE_CASE — mirror the API's own rule so a
 *  typed name can't fail on save. */
export function normalizeSecretName(input: string): string {
  return input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_');
}

export function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-{2,}/g, '-')
      .slice(0, 128) || 'trigger'
  );
}

/* ─── Name and summary ──────────────────────────────────────────────────── */

/** The name the field proposes: it follows the When block until the person types one. */
export function autoName(draft: ComposerDraft, tI18nComplete: UiTranslator): string {
  if (draft.kind === 'log') {
    const types = logTypeGlobs(draft);
    return types.length > 0 ? tI18nComplete('text8c9a5554b30d', { event: types.join(', ') }) : '';
  }
  if (draft.kind === 'event') return draft.eventType ? defaultEventName(draft.eventType) : '';
  if (draft.kind === 'webhook') return tI18nComplete.raw('text4814f62c108d');
  return describeDraftSchedule(draft);
}

/** The schedule as words: a one-off, a fixed period, or the cron's cadence. */
export function describeDraftSchedule(draft: Pick<ComposerDraft, 'runAt' | 'every' | 'cron'>): string {
  if (draft.runAt) return describeOneOff(draft.runAt);
  const every = everySeconds(draft.every);
  if (every !== null) return describeEvery(every);
  return describeCadence(draft.cron);
}

/** The smallest `every` period the API accepts: one minute, the cron floor. */
export const MIN_EVERY_SECONDS = 60;

/** `15m` → 900. Null when the text is not a period such as `5m`, `1h` or `1d`. */
export function everySeconds(raw: string | null): number | null {
  const value = raw?.trim();
  return value ? parseDurationSeconds(value) : null;
}

/** What Create and Save send as `target`: the App, its path and method, and the saved fixed body. */
export function targetInput(
  draft: Pick<ComposerDraft, 'targetApp' | 'targetPath' | 'targetMethod' | 'targetPayload'>,
): { app: string; path: string; method: 'POST' | 'GET'; payload?: Record<string, unknown> } | null {
  if (!draft.targetApp) return null;
  return {
    app: draft.targetApp,
    path: draft.targetPath.trim() || '/',
    method: draft.targetMethod,
    ...(draft.targetPayload ? { payload: draft.targetPayload } : {}),
  };
}

export function triggerName(draft: ComposerDraft, tI18nComplete: UiTranslator): string {
  return draft.nameOverride ?? autoName(draft, tI18nComplete);
}

/** An event app's source: `source`, or the deprecated `provider` of an older API. */
export const eventAppSource = (app: EventApp): string => app.source ?? app.provider;

/** The app the draft points at: by source and slug, else the one that owns the chosen connector. */
export function findDraftApp(apps: EventApp[], draft: ComposerDraft): EventApp | null {
  if (draft.appSlug) {
    return apps.find((a) => a.app === draft.appSlug && (!draft.appSource || eventAppSource(a) === draft.appSource)) ?? null;
  }
  if (draft.profile) {
    return apps.find((a) => appConnectors(a).some((c) => c.slug === draft.profile)) ?? null;
  }
  return null;
}

/** The connector (profile) slug an event trigger runs on, or null when the app has none yet. */
export function resolveProfile(app: EventApp | null, draft: ComposerDraft): string | null {
  const profiles = app ? appConnectors(app) : [];
  return profiles.find((c) => c.slug === draft.profile)?.slug ?? profiles[0]?.slug ?? null;
}

/**
 * One sentence that says what the trigger does as configured. With nothing
 * chosen yet (an app event without an event) it says what a trigger is.
 */
export function summarize(
  draft: ComposerDraft,
  app: EventApp | null,
  /** The name the agent picker shows (`agentDisplayLabel`), so the two never disagree. */
  agent: string,
  tI18nComplete: UiTranslator,
): string {
  if (draft.kind === 'log') {
    const types = logTypeGlobs(draft);
    if (types.length === 0) return tI18nComplete.raw('textf60eb7723e40');
    return draft.logSubject.trim()
      ? tI18nComplete('textc6a4816e72a9', { event: types.join(', '), subject: draft.logSubject.trim(), agent })
      : tI18nComplete('texte2c7b0f84e5b', { event: types.join(', '), agent });
  }
  if (draft.kind === 'webhook') return tI18nComplete('text18ae226f8a22', { agent });
  if (draft.kind === 'event') {
    if (!draft.eventType) return tI18nComplete.raw('textf60eb7723e40');
    return tI18nComplete('text8ebeeead4672', {
      event: defaultEventName(draft.eventType),
      app: app?.name ?? draft.appSlug ?? '',
      agent,
    });
  }
  const when =
    draft.runAt || draft.every !== null
      ? describeDraftSchedule(draft)
      : `${describeCadence(draft.cron)} (${draft.timezone})`;
  return tI18nComplete('text922ecdf9cffc', { when, agent });
}

/* ─── Problems ──────────────────────────────────────────────────────────── */

export interface ComposerProblem {
  block: ComposerBlock;
  /** The config field this belongs under, for an event's settings. */
  field?: string;
  message: string;
}

/** Every reason Create is blocked, in the order a person meets the blocks. */
export function validate(
  draft: ComposerDraft,
  ctx: {
    name: string;
    configFields: SchemaField[];
    app: EventApp | null;
    now?: number;
    /** Editing a saved trigger: its app may be missing from the catalog, and a webhook keeps its signing key. */
    edit?: boolean;
    /** The agent runs a program (`run`): an empty instruction sends the payload as JSON. */
    programAgent?: boolean;
  },
  tI18nComplete: UiTranslator,
): ComposerProblem[] {
  const problems: ComposerProblem[] = [];
  const add = (block: ComposerBlock, message: string, field?: string) =>
    problems.push({ block, message, ...(field ? { field } : {}) });

  if (draft.kind === 'log') {
    const message = logProblem(draft, tI18nComplete);
    if (message) add('when', message);
  } else if (draft.kind === 'event') {
    if (!ctx.app) {
      if (!ctx.edit) add('when', tI18nComplete.raw('text98bc0d3ce693'));
    } else if (!draft.eventType) add('when', tI18nComplete.raw('textbb96443de263'));
    else {
      for (const field of ctx.configFields) {
        const message = configProblem([field], draft.configDraft);
        if (message) add('when', message, field.key);
      }
    }
  } else if (draft.kind === 'cron') {
    if (draft.runAt) {
      if (Number.isNaN(Date.parse(draft.runAt))) add('when', tI18nComplete.raw('text653989c59b4b'));
      else if (Date.parse(draft.runAt) <= (ctx.now ?? Date.now()))
        add('when', tI18nComplete.raw('textebfef07e2d2b'));
    } else if (draft.every !== null) {
      const seconds = everySeconds(draft.every);
      if (seconds === null || seconds < MIN_EVERY_SECONDS) add('when', tI18nComplete.raw('text30b9ce09f406'));
    } else if (!draft.cron.trim()) add('when', tI18nComplete.raw('texta1b7270dbe34'));
  } else if (draft.kind === 'webhook' && !ctx.edit && !draft.signingKey.trim()) {
    add('when', tI18nComplete.raw('textc10cd37e5462'));
  }

  // An App target receives the payload, not a prompt: it needs the App and a path instead.
  if (draft.thenKind === 'app') {
    if (!draft.targetApp) add('then', tI18nComplete.raw('text28d33d2ad989'));
    else if (!draft.targetPath.trim().startsWith('/')) add('then', tI18nComplete.raw('textd777d7805cfa'));
  } else if (!draft.instruction.trim() && !ctx.programAgent) add('then', tI18nComplete.raw('texte7cd9e292007'));
  if (!ctx.name.trim()) add('name', tI18nComplete.raw('textb67ba8d96c42'));

  if (draft.mode === 'pinned' && !draft.pinnedSessionId)
    add('options', tI18nComplete.raw('text2b8e1487be3b'));
  if (draft.mode === 'keyed' && !draft.sessionKey.trim())
    add('options', tI18nComplete.raw('text473d5c3c6169'));
  // A half-filled condition is a silent no-op otherwise — say so instead.
  // An exists/missing row has no value field, so its path alone completes it.
  if (
    draft.kind !== 'cron' &&
    draft.conditions.some(
      (row) => Boolean(row.path.trim()) !== (!conditionNeedsValue(row.operator) || Boolean(row.value.trim())),
    )
  )
    add('options', tI18nComplete.raw('text8f4597a69c3c'));
  return problems;
}

/* ─── App and change request events ─────────────────────────────────────── */

/**
 * The filter path that named an App event on a saved `type: app` trigger
 * (`on.event` in kortix.yaml). An Event trigger names it in its type instead:
 * `app.<slug>.<name>`.
 */
export const APP_EVENT_NAME_PATH = 'event.name';

/**
 * The Apps that can send events: every App Kortix runs. An external App
 * (`external_url`) runs elsewhere and has no `KORTIX_APP_TOKEN`.
 */
export function eventSendingApps(apps: readonly App[] | undefined): App[] {
  return (apps ?? []).filter((app) => !app.external_url);
}

/** A legacy trigger whose event the person has not changed: it saves with its own type and filter. */
export function legacyUnchanged(draft: Pick<ComposerDraft, 'kind' | 'legacy' | 'logTypes' | 'logSubject' | 'logSource'>): boolean {
  return (
    draft.kind === 'log' &&
    draft.legacy !== null &&
    draft.logTypes.trim() === draft.legacy.types &&
    !draft.logSubject.trim() &&
    !draft.logSource.trim()
  );
}

/**
 * The filter Create and Save send: the conditions, plus the entries that name
 * a legacy trigger's event while that event is unchanged.
 */
export function triggerFilter(
  draft: Pick<ComposerDraft, 'kind' | 'conditions' | 'legacy' | 'logTypes' | 'logSubject' | 'logSource'>,
): Record<string, TriggerFilterValue> | null {
  const conditions = rowsToConditions(draft.conditions);
  if (!draft.legacy || !legacyUnchanged(draft) || Object.keys(draft.legacy.filter).length === 0) return conditions;
  return { ...conditions, ...draft.legacy.filter };
}

/* ─── Event pick ────────────────────────────────────────────────────────── */

/**
 * The draft after an event is picked: its config resets to the event's
 * defaults, and the instruction is prefilled only while it is empty or still
 * the last prefill, so a second pick never eats the person's words.
 */
export function withEventPicked(
  draft: ComposerDraft,
  next: ProjectTriggerEventType,
  configDraft: ConfigDraft,
): ComposerDraft {
  const untouched =
    !draft.instruction.trim() ||
    (draft.eventType !== null && draft.instruction === defaultEventPrompt(draft.eventType));
  return {
    ...draft,
    eventType: next,
    configDraft,
    instruction: untouched ? defaultEventPrompt(next) : draft.instruction,
  };
}

/* ─── Create ────────────────────────────────────────────────────────────── */

/**
 * Create's writes in order. An app event on an app the project has no
 * connector for adds that connector first; if that fails, no trigger is
 * written and the error reaches the caller.
 */
export async function runCreate<T>(steps: {
  /** Adds the connector and resolves to its slug; null when the project already has one. */
  addConnector: (() => Promise<string>) | null;
  createTrigger: (connector: string | null) => Promise<T>;
}): Promise<T> {
  const connector = steps.addConnector ? await steps.addConnector() : null;
  return steps.createTrigger(connector);
}

/* ─── Pick and clear ────────────────────────────────────────────────────── */

/** Another way to start the trigger. The Then block and the name the person typed stay as typed. */
export function withKind(draft: ComposerDraft, kind: DraftKind): ComposerDraft {
  return { ...draft, kind };
}

/** The prefilled instruction goes with its event; words the person wrote stay. */
function instructionAfterClear(draft: ComposerDraft): string {
  const prefilled =
    draft.eventType !== null && draft.instruction === defaultEventPrompt(draft.eventType);
  return prefilled ? '' : draft.instruction;
}

/** Back to the event list of the same app. */
export function withEventCleared(draft: ComposerDraft): ComposerDraft {
  return { ...draft, instruction: instructionAfterClear(draft), eventType: null, configDraft: {} };
}

/** A different app (or none): its events, connector and account no longer apply. */
export function withAppPicked(draft: ComposerDraft, appSlug: string | null, appSource: string | null = null): ComposerDraft {
  return { ...withEventCleared(draft), appSlug, appSource, profile: null, account: null };
}

/* ─── Connection: connector first, then its account ─────────────────────── */

/** A different connector (profile): its accounts replace the old list, and the account falls back to that connector's default. */
export function withProfilePicked(draft: ComposerDraft, profile: string): ComposerDraft {
  return { ...draft, profile, account: null };
}

/** What the Connection block shows: the chosen connector, the account radio's value and whether it has no account at all. */
export function connectionView(app: EventApp | null, draft: ComposerDraft) {
  const slug = resolveProfile(app, draft);
  const profile = (app ? appConnectors(app) : []).find((p) => p.slug === slug) ?? null;
  return {
    profile,
    selectedAccount: profile ? selectedAccountLabel(profile, draft.account) : null,
    noAccounts: profile !== null && profile.accounts.length === 0,
  };
}

/**
 * The connector and account an event trigger is written with. `connector` is
 * the profile slug (or the one Create just added); `event_account` appears for a
 * non-default account, and for the account the form shows when the connector has no default.
 */
export function triggerConnection(
  app: EventApp | null,
  draft: ComposerDraft,
  added: string | null,
): { connector: string | undefined; event_account?: string } {
  if (added) return { connector: added };
  const connector = resolveProfile(app, draft) ?? undefined;
  const profile = (app ? appConnectors(app) : []).find((c) => c.slug === connector) ?? null;
  const account = accountToWrite(profile, draft.account);
  return { connector, ...(account ? { event_account: account } : {}) };
}

/* ─── Create: the draft as the body the API stores ──────────────────────── */

/** The secret name a webhook signs with: the typed one, else one derived from the slug. */
export function webhookSecretName(draft: Pick<ComposerDraft, 'secretName'>, slug: string): string {
  return normalizeSecretName(draft.secretName) || `WEBHOOK_${slug.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_SECRET`;
}

/**
 * What Create sends: the one place a draft becomes a trigger body. A schedule
 * row writes `cron`, `every` or `run_at`; "New webhook URL" a webhook; a
 * connector event its connector and event; every other event (App events and
 * `change_request.merged` included) a `type: log` body with its type globs.
 */
export function createTriggerBody(
  draft: ComposerDraft,
  ctx: {
    name: string;
    slug: string;
    /** The app of a connector event, as the form shows it. */
    app: EventApp | null;
    /** The connector Create just added for that app; null when it had one. */
    addedConnector: string | null;
    configFields: SchemaField[];
  },
): CreateProjectTriggerInput {
  const filter = triggerFilter(draft);
  const target = draft.thenKind === 'app' ? targetInput(draft) : null;
  const perHour = runCapFromInput(draft.maxRunsPerHour);
  const perDay = runCapFromInput(draft.maxRunsPerDay);
  const timezone = draft.timezone.trim() || 'UTC';
  const when =
    draft.kind === 'log'
      ? logTriggerFields(draft)
      : draft.kind === 'cron'
        ? draft.every !== null
          ? { every: draft.every.trim() }
          : draft.runAt
            ? { run_at: draft.runAt, timezone }
            : { cron: draft.cron.trim(), timezone }
        : draft.kind === 'event'
          ? {
              ...triggerConnection(ctx.app, draft, ctx.addedConnector),
              event: draft.eventType?.type,
              event_config: draftToConfig(ctx.configFields, draft.configDraft),
            }
          : { secret_env: webhookSecretName(draft, ctx.slug) };
  return {
    name: ctx.name,
    slug: ctx.slug,
    type: draft.kind,
    prompt_template: draft.thenKind === 'app' ? '' : draft.instruction.trim(),
    ...(target ? { target } : {}),
    enabled: draft.startActive,
    ...(draft.agent ? { agent: draft.agent } : {}),
    ...(draft.model ? { model: modelKeyToWire(draft.model) } : {}),
    session_access: draft.sessionAccess,
    ...(draft.spaceId ? { space_id: draft.spaceId } : {}),
    ...(perHour ? { max_runs_per_hour: perHour } : {}),
    ...(perDay ? { max_runs_per_day: perDay } : {}),
    ...(draft.overlap !== 'default' ? { overlap: draft.overlap } : {}),
    ...(draft.mode !== 'fresh' ? { session_mode: draft.mode } : {}),
    ...(draft.mode === 'pinned' && draft.pinnedSessionId ? { session_id: draft.pinnedSessionId } : {}),
    ...(draft.mode === 'keyed' ? { session_key: draft.sessionKey.trim() } : {}),
    ...(draft.kind !== 'cron' && filter ? { filter } : {}),
    ...when,
  };
}

/* ─── Any workspace event (`type: log`) ─────────────────────────────────── */

/** The type globs as typed, split on commas and trimmed. */
export function logTypeGlobs(draft: Pick<ComposerDraft, 'logTypes'>): string[] {
  return draft.logTypes
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Why the When block of an event trigger blocks Create, or null. The API's own rules (`LOG_TRIGGER_GLOB_RE`). */
export function logProblem(
  draft: Pick<ComposerDraft, 'logTypes' | 'logSubject' | 'logSource'>,
  tI18nComplete: UiTranslator,
): string | null {
  const types = logTypeGlobs(draft);
  if (types.length === 0) return tI18nComplete.raw('text341ea6f7fc97');
  if (types.length > LOG_TRIGGER_MAX_PATTERNS) return tI18nComplete('textbeeadac2aa49', { max: LOG_TRIGGER_MAX_PATTERNS });
  const bad = [...types, draft.logSubject.trim(), draft.logSource.trim()].find(
    (value) => value && !LOG_TRIGGER_GLOB_RE.test(value),
  );
  return bad ? tI18nComplete('text7ec6853aec2e', { value: bad }) : null;
}

/** What Create sends for an event trigger: the type globs, and the subject and source when set. */
export function logTriggerFields(
  draft: Pick<ComposerDraft, 'logTypes' | 'logSubject' | 'logSource'>,
): { events: string[]; event_subject?: string; event_source?: string } {
  const subject = draft.logSubject.trim();
  const source = draft.logSource.trim();
  return {
    events: logTypeGlobs(draft),
    ...(subject ? { event_subject: subject } : {}),
    ...(source ? { event_source: source } : {}),
  };
}

/**
 * `*` matches any characters, as the API matches a glob; everything else is
 * literal. The composer's preview narrows the log with the same rule.
 */
export function globMatches(glob: string, value: string): boolean {
  const pattern = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${pattern}$`).test(value);
}

/** One token the instruction can insert, and what it reads. */
export interface LogVariable {
  /** The chip label: `type`, `subject`, `data.name`. */
  field: string;
  /** `{{ event.data.name }}`. */
  token: string;
  /** The value in the sample event, as text, for the chip's hint. Null without one. */
  example: string | null;
}

/**
 * The tokens an event trigger's instruction can use: the type, the subject,
 * and each top-level field of `data` in a recent matching event (none when
 * the log holds no match yet).
 */
export function logVariables(
  sample: { type: string; subject: string | null; data: Record<string, unknown> } | null,
): LogVariable[] {
  const text = (value: unknown) =>
    value === null || value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);
  const fields: LogVariable[] = [
    { field: 'type', token: '{{ event.type }}', example: sample?.type ?? null },
    { field: 'subject', token: '{{ event.subject }}', example: sample?.subject ?? null },
  ];
  for (const [key, value] of Object.entries(sample?.data ?? {})) {
    // A key the template cannot address with a dot (`a-b`, `a b`) stays out: it reads through {{ event.data }}.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    fields.push({ field: `data.${key}`, token: `{{ event.data.${key} }}`, example: text(value) });
  }
  return fields;
}
