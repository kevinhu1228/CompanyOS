/**
 * The detail sheet's rules, with no React in them. The sheet edits a
 * `ComposerDraft` built from the saved trigger, the same draft the composer
 * edits, and saves one PATCH holding only the fields that changed.
 */

import type {
  ProjectTrigger,
  ProjectTriggerEventType,
  UpdateProjectTriggerInput,
} from '@kortix/sdk';
import { type ModelKey, modelKeyToWire } from '@kortix/sdk/react';
import { formatDurationSeconds } from '@kortix/manifest-schema';

import {
  configToDraft,
  draftToConfig,
  humanizeEventType,
  schemaFields,
} from './event-trigger-copy';
import { conditionsToRows, sameConditions } from './schedule-fields';
import type { ComposerDraft, DraftKind } from './trigger-composer-logic';
import {
  initialDraft,
  legacyUnchanged,
  logTypeGlobs,
  runCapFromInput,
  targetInput,
  triggerFilter,
} from './trigger-composer-logic';
import { legacyEventOf } from './when-field-logic';

/**
 * What Save sends. `type` appears only when a legacy `type: app` or
 * `type: change_request` trigger gets a new event: it becomes an Event
 * trigger (`type: log`). The API accepts `type` on PATCH and drops the old
 * type's fields; `UpdateProjectTriggerInput` does not list it yet.
 */
export type TriggerPatch = UpdateProjectTriggerInput & { type?: 'log' };

/** The event type the catalog has no entry for: enough to name it and keep its saved config. */
function stubEventType(event: NonNullable<ProjectTrigger['event']>): ProjectTriggerEventType {
  return {
    type: event.type,
    name: humanizeEventType(event.type),
    description: '',
    app: event.app ?? '',
    delivery: null,
    config_schema: {},
    payload_schema: null,
  };
}

/** The saved trigger as a draft. `eventType` is the catalog entry for an event trigger, when it loaded. */
export function draftFromTrigger(
  trigger: ProjectTrigger,
  saved: { eventType: ProjectTriggerEventType | null; model: ModelKey | null },
): ComposerDraft {
  const event = trigger.event;
  // A legacy App or merge trigger reads as its event; the filter entries that name that event leave the conditions.
  const legacy = legacyEventOf(trigger);
  const kind: DraftKind = legacy ? 'log' : (trigger.type as DraftKind);
  const eventType = event ? (saved.eventType ?? stubEventType(event)) : null;
  return {
    ...initialDraft({ kind, agent: trigger.agent }),
    cron: trigger.cron ?? '0 0 9 * * *',
    runAt: trigger.run_at,
    // `every: 1h` reads back as `every_seconds`: show the period, never the cron default.
    every: trigger.every_seconds ? formatDurationSeconds(trigger.every_seconds) : null,
    timezone: trigger.timezone,
    appSlug: event?.app ?? null,
    appSource: event?.source ?? event?.provider ?? null,
    profile: event?.connector ?? null,
    account: event?.account ?? null,
    eventType,
    configDraft: eventType
      ? configToDraft(schemaFields(eventType.config_schema), event?.config ?? {})
      : {},
    legacy,
    logTypes: legacy ? legacy.types : trigger.type === 'log' ? (trigger.log?.types ?? []).join(', ') : '',
    logSubject: trigger.type === 'log' ? (trigger.log?.subject ?? '') : '',
    logSource: trigger.type === 'log' ? (trigger.log?.source ?? '') : '',
    thenKind: trigger.target?.app ? 'app' : 'agent',
    targetApp: trigger.target?.app ?? null,
    targetPath: trigger.target?.path ?? '/',
    targetMethod: trigger.target?.method ?? 'POST',
    targetPayload: trigger.target?.payload ?? null,
    instruction: trigger.prompt_template,
    model: saved.model,
    nameOverride: trigger.name,
    mode: trigger.session_mode,
    pinnedSessionId: trigger.session_id,
    sessionKey: trigger.session_key ?? '',
    conditions: conditionsToRows(
      legacy
        ? Object.fromEntries(Object.entries(trigger.filter ?? {}).filter(([path]) => !(path in legacy.filter)))
        : trigger.filter,
    ),
    secretName: trigger.secret_env ?? '',
    startActive: trigger.enabled,
    sessionAccess: trigger.session_access,
    spaceId: trigger.space_id ?? null,
    maxRunsPerHour: trigger.max_runs_per_hour ? String(trigger.max_runs_per_hour) : '',
    maxRunsPerDay: trigger.max_runs_per_day ? String(trigger.max_runs_per_day) : '',
    overlap: trigger.overlap ?? 'default',
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The `session_mode` fields as the API wants them: a mode carries only the value it needs. */
function sessionPatch(draft: ComposerDraft): UpdateProjectTriggerInput {
  if (draft.mode === 'pinned') {
    return { session_mode: 'pinned', session_id: draft.pinnedSessionId, session_key: null };
  }
  if (draft.mode === 'keyed') {
    return { session_mode: 'keyed', session_key: draft.sessionKey.trim(), session_id: null };
  }
  return { session_mode: draft.mode, session_id: null, session_key: null };
}

/**
 * What to PATCH: only the fields that differ between the saved draft and the
 * edited one. Empty when nothing changed, which is also what "dirty" means.
 */
export function triggerPatch(
  saved: ComposerDraft,
  draft: ComposerDraft,
): TriggerPatch {
  const out: TriggerPatch = {};

  const name = (draft.nameOverride ?? '').trim();
  if (name && name !== (saved.nameOverride ?? '').trim()) out.name = name;
  if (draft.instruction !== saved.instruction) out.prompt_template = draft.instruction;
  if (draft.agent && draft.agent !== saved.agent) out.agent = draft.agent;
  if (!same(draft.model, saved.model)) out.model = draft.model ? modelKeyToWire(draft.model) : null;

  if (draft.kind === 'cron') {
    const every = draft.every?.trim() ?? null;
    const savedEvery = saved.every?.trim() ?? null;
    if (
      draft.cron !== saved.cron ||
      draft.runAt !== saved.runAt ||
      every !== savedEvery ||
      draft.timezone !== saved.timezone
    ) {
      // `cron`, `run_at` and `every` are mutually exclusive, so each one clears the others.
      // `every: null` goes only to a trigger that had a period: an older API knows no `every`.
      const clearEvery = savedEvery ? { every: null } : {};
      Object.assign(
        out,
        every !== null
          ? { every, cron: null, run_at: null }
          : draft.runAt
            ? { run_at: draft.runAt, cron: null, timezone: draft.timezone, ...clearEvery }
            : { cron: draft.cron.trim(), run_at: null, timezone: draft.timezone, ...clearEvery },
      );
    }
  } else if (!sameConditions(triggerFilter(draft), triggerFilter(saved))) {
    out.filter = triggerFilter(draft);
  }

  // The App a fire calls: set, changed, or cleared back to an agent run.
  const target = draft.thenKind === 'app' ? targetInput(draft) : null;
  const savedTarget = saved.thenKind === 'app' ? targetInput(saved) : null;
  if (!same(target, savedTarget)) out.target = target;

  if (draft.kind === 'log' && draft.legacy && !legacyUnchanged(draft)) {
    // A new event on a legacy App or merge trigger: it becomes an Event trigger. The Do fields stay as they are.
    out.type = 'log';
    out.events = logTypeGlobs(draft);
    if (draft.logSubject.trim()) out.event_subject = draft.logSubject.trim();
    if (draft.logSource.trim()) out.event_source = draft.logSource.trim();
  } else if (draft.kind === 'log' && !draft.legacy) {
    const types = logTypeGlobs(draft);
    if (!same(types, logTypeGlobs(saved))) out.events = types;
    // An emptied subject or source sends null: any subject, any source.
    if (draft.logSubject.trim() !== saved.logSubject.trim()) out.event_subject = draft.logSubject.trim() || null;
    if (draft.logSource.trim() !== saved.logSource.trim()) out.event_source = draft.logSource.trim() || null;
  }

  if (draft.kind === 'webhook') {
    const secret = draft.secretName.trim();
    if (secret && secret !== saved.secretName.trim()) out.secret_env = secret;
  }

  if (draft.kind === 'event' && draft.eventType) {
    const eventChanged = draft.eventType.type !== saved.eventType?.type;
    const profileChanged = draft.profile !== saved.profile;
    const config = draftToConfig(schemaFields(draft.eventType.config_schema), draft.configDraft);
    const savedConfig = saved.eventType
      ? draftToConfig(schemaFields(saved.eventType.config_schema), saved.configDraft)
      : {};
    if (profileChanged && draft.profile) out.connector = draft.profile;
    if (eventChanged) out.event = draft.eventType.type;
    // A new connector brings its own accounts, so the account is always named with it.
    if (profileChanged || draft.account !== saved.account) out.event_account = draft.account;
    if (eventChanged || !same(config, savedConfig)) out.event_config = config;
  }

  if (
    draft.mode !== saved.mode ||
    draft.pinnedSessionId !== saved.pinnedSessionId ||
    draft.sessionKey.trim() !== saved.sessionKey.trim()
  ) {
    Object.assign(out, sessionPatch(draft));
  }
  if (!same(draft.sessionAccess, saved.sessionAccess)) out.session_access = draft.sessionAccess;
  if (draft.spaceId !== saved.spaceId) out.space_id = draft.spaceId;
  // An emptied run limit sends null: the hourly default (60) or no daily cap.
  if (draft.maxRunsPerHour.trim() !== saved.maxRunsPerHour.trim()) {
    out.max_runs_per_hour = runCapFromInput(draft.maxRunsPerHour);
  }
  if (draft.maxRunsPerDay.trim() !== saved.maxRunsPerDay.trim()) {
    out.max_runs_per_day = runCapFromInput(draft.maxRunsPerDay);
  }
  // Default sends null: skip for a schedule, allow for the others.
  if (draft.overlap !== saved.overlap) out.overlap = draft.overlap === 'default' ? null : draft.overlap;
  return out;
}
