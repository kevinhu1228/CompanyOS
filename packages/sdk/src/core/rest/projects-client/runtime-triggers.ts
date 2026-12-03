// Triggers in one list: kortix.yaml triggers and runtime triggers (loops included).
//
// A trigger is a source (what fires it) plus a target (what a fire does).
// A declared one is a kortix.yaml `triggers:` entry; change it with the trigger
// functions (`updateProjectTrigger`, …). A runtime one lives in the database —
// a loop, or one made with `createRuntimeTrigger` — and changes here.

import { backendApi } from '../../http/api-client';
import type { SchedulingState } from './scheduling';
import { unwrap } from './shared';

/** What fires a trigger. `schedule` covers cron, every, at and in. */
export type TriggerSourceType = 'schedule' | 'webhook' | 'event' | 'app' | 'change_request' | 'log';

/** The source, with the fields its type uses (`cron`/`every`/`at`, `secret_env`, `connector`, `app`, `cr_id`/`base`). */
export interface TriggerSource {
  type: TriggerSourceType;
  cron?: string | null;
  every?: string | null;
  at?: string | null;
  timezone?: string;
  secret_env?: string | null;
  /** Where to POST a webhook trigger's deliveries. */
  webhook_url?: string;
  connector?: string | null;
  event?: string | null;
  account?: string | null;
  app?: string | null;
  /** change_request: one change request, or null for any. */
  cr_id?: string | null;
  /** change_request: merges into this branch only, or null for any. */
  base?: string | null;
  /** log: the event type globs of the workspace event log that fire it (`*` matches any characters). */
  events?: string[] | null;
  /** log: only events from this source glob, or null for any. */
  source?: string | null;
  /** log: only events about this subject glob, or null for any. */
  subject?: string | null;
}

/** What one fire does: start a session of an agent, wake one session, or call an App. */
export type TriggerTarget =
  | { kind: 'agent'; agent: string }
  | { kind: 'session'; session_id: string; session_name?: string | null }
  | { kind: 'app'; app: string };

/** One row of `listUnifiedTriggers`: a kortix.yaml trigger or a runtime one, in one shape. */
export interface UnifiedTrigger {
  /** A kortix.yaml slug (declared), or `reminder.<hex>` / `trigger.<hex>` (runtime). */
  id: string;
  /** `declared` = in kortix.yaml; `runtime` = created at runtime, in the database. */
  origin: 'declared' | 'runtime';
  name: string | null;
  prompt: string;
  agent: string;
  /** `active` fires; `paused` is off; `done` is a one-shot that fired. */
  state: 'active' | 'paused' | 'done';
  source: TriggerSource;
  target: TriggerTarget;
  next_fire_at: string | null;
  last_fired_at: string | null;
  last_status: string | null;
  last_error: string | null;
  /** Declared only: the manifest location. */
  path?: string;
  /** Runtime only: the creator's user id. */
  created_by?: string | null;
  /** Runtime only: the session that built it, when an agent did. */
  created_by_session?: string | null;
  /** Runtime only: fires while the workspace pauses its triggers ("Run just this one"). */
  pause_exempt?: boolean;
  /** The row itself is on. Declared rows always carry it; runtime rows from servers with the pause card. */
  enabled?: boolean;
  /** Runtime only: a failure or a run cap paused it. */
  auto_paused?: boolean;
  /** Runtime create, single read and update only: whether it fires on its own now, and what the caller may do. */
  scheduling?: SchedulingState;
}

export interface UnifiedTriggerList {
  triggers: UnifiedTrigger[];
  triggers_paused: boolean;
  account_automations_paused: boolean;
  errors: unknown[];
}

/**
 * A runtime trigger: a handler of the workspace's events. `target.session_id`
 * wakes that session on each fire (a loop); `target.agent` starts a new
 * session of that agent; `target.app` calls that App route with the payload
 * (deterministic code: no agent, no prompt). A schedule into a session keeps
 * the loop rules (every at least 5m). Prompts render `{{ body.x }}` and
 * `{{ change_request.number }}` against the fire's payload.
 */
export interface CreateRuntimeTriggerInput {
  /** What the agent is told. Required unless `target` is an App. */
  prompt?: string;
  name?: string;
  source:
    | { type: 'schedule'; every?: string | number; cron?: string; at?: string; in?: string | number; timezone?: string }
    | { type: 'webhook'; secret_env: string }
    | { type: 'event'; connector: string; event: string; config?: Record<string, unknown>; account?: string }
    /**
     * @deprecated An Event source on the App's events: `{ type: 'log', event: 'app.<slug>.*', expect_event_within }`.
     * Still accepted.
     */
    | { type: 'app'; app: string; expect_event_within?: string }
    /**
     * @deprecated An Event source on merges: `{ type: 'log', event: 'change_request.merged', filter: { 'event.data.base_ref': '<branch>' } }`.
     * Still accepted.
     */
    | { type: 'change_request'; cr_id?: string; base?: string }
    /**
     * An event of the workspace event log: `event` is one type glob or a list
     * (`"sales.*"`, `"app.crm.*"`, `"change_request.merged"`); `source` and
     * `subject` narrow it, and `filter` matches fields of its payload
     * (`{ "event.data.base_ref": "main" }`). On one App's events,
     * `expect_event_within` (5m to 30d, e.g. `1h`) alerts the owner once when
     * the App sends nothing for that long; its next event clears it. A trigger
     * that wakes its own session on an event is how an agent waits for
     * something to happen.
     */
    | { type: 'log'; event: string | string[]; source?: string; subject?: string; filter?: Record<string, unknown>; expect_event_within?: string };
  target:
    | { session_id: string }
    | { agent: string }
    /** `path` defaults to `/`, `method` to `POST`; `payload` is merged under each fire's payload. */
    | { app: string; path?: string; method?: 'POST' | 'GET'; payload?: Record<string, unknown> };
}

const runtimePath = (projectId: string, triggerId: string) =>
  `/workspaces/${projectId}/triggers/runtime/${encodeURIComponent(triggerId)}`;

/** Every trigger the caller can see: kortix.yaml triggers, loops, and runtime triggers. */
export async function listUnifiedTriggers(projectId: string) {
  return unwrap(await backendApi.get<UnifiedTriggerList>(`/workspaces/${projectId}/triggers/all`));
}

/**
 * One runtime row — a loop (`reminder.<hex>`) or a runtime trigger
 * (`trigger.<hex>`) — with `scheduling`. `null` when it is gone (404). A
 * session-target row takes the loop gates; an agent-target one
 * `project.trigger.read`.
 */
export async function getRuntimeTrigger(projectId: string, triggerId: string): Promise<UnifiedTrigger | null> {
  const response = await backendApi.get<UnifiedTrigger>(runtimePath(projectId, triggerId), { showErrors: false });
  if (response.error?.status === 404) return null;
  return unwrap(response);
}

/** Create a runtime trigger: stored in the database, no kortix.yaml commit. */
export async function createRuntimeTrigger(projectId: string, input: CreateRuntimeTriggerInput) {
  return unwrap(await backendApi.post<UnifiedTrigger>(`/workspaces/${projectId}/triggers/runtime`, input));
}

/** Pause or resume a runtime trigger. */
export async function updateRuntimeTrigger(projectId: string, triggerId: string, input: { enabled: boolean }) {
  return unwrap(await backendApi.patch<UnifiedTrigger>(runtimePath(projectId, triggerId), input));
}

/** Fire a runtime trigger once now. The schedule does not move. */
export async function runRuntimeTrigger(projectId: string, triggerId: string) {
  return unwrap(await backendApi.post<UnifiedTrigger>(`${runtimePath(projectId, triggerId)}/run`, {}));
}

export async function deleteRuntimeTrigger(projectId: string, triggerId: string) {
  return unwrap(await backendApi.delete<{ ok: boolean }>(runtimePath(projectId, triggerId)));
}
