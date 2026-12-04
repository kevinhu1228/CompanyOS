import type { EnvironmentNetwork } from '@kortix/shared/sandbox';
import { produceIfWanted, sessionAudience, sessionCreatedEvent } from '../events/producers';
import { copySessionLog, withForkAttachmentCleanup } from '../session-log-fork';
import { platformDefaultModelId } from '../../llm-gateway/models/served-managed-models';
import { servableProjectCatalog } from '../../llm-gateway/models/servable-catalog';
import { randomUUID } from 'node:crypto';
import { SESSION_INITIAL_CONTEXT_MAX_CHARS, SessionCreateInputSchema } from '@kortix/api-contract';
import { projectSessionConnectorBindings, projectSessionGrants, projectSessionRuntimeContexts, projectSessions, sessionLifecycleCommands, sessionProviderSecretPools } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { canonicalAgentName, isMyKortixAgentName, isMyKortixSandboxSlug, MY_KORTIX_AGENT_NAME, MY_KORTIX_SANDBOX_SLUG } from '@kortix/shared';
import { checkBillingAdmission } from '../../billing/services/billing-gate';
import { accountMayUseManagedModels } from '../../billing/services/entitlements';
import { type SandboxProviderName, config } from '../../config';


import { agentMayUseConnector } from '../../iam/agent-scope';
import { decideSessionOnBehalfOf } from './on-behalf-of';
import {
  loadSessionGrants,
  resolveInheritedSessionSharing,
  type SecretGrant,
  type SessionVisibility,
} from '../../connectors/share';
import { setContextField } from '../../lib/request-context';
import {
  isModelServableForAccount,
  resolveEffectiveModel,
} from '../../llm-gateway/resolution/default-model';
import {
  type ModelSource,
  toSessionModelRef,
} from '../../llm-gateway/resolution/effective';
import { checkClaudeAgentRef } from '../../llm-gateway/resolution/claude-agent';
import { claudeSubscriptionRequiredBody, missingClaudeSubscription, promptModelRef } from '../claude-subscription/gate';

import { selectProvider } from '../../platform/services/provider-balancer';
import { ProvisionTimeline } from '../../platform/services/provision-timeline';
import { provisionSessionSandbox } from '../../platform/services/session-sandbox';
import { resolveSessionPlacement } from '../../platform/services/sandbox-region';
import {
  recordedWorkspaceVolume,
  startWorkspaceVolume,
  WORKSPACE_VOLUME_SESSION_KEY,
  workspaceCacheNamespace,
  type WorkspaceVolume,
} from '../../platform/services/workspace-volume';


import { db } from '../../shared/db';
import { notifySessionProvisioningFailed } from '../../shared/session-failure-notifier';
import { DEFAULT_SANDBOX_SLUG, resolveTemplate } from '../../snapshots/builder';
import {
  grantFromLoadedAgents,
  isLaunchableAgentName,
  loadProjectAgents,
  projectRequiresDeclaredAgents,
  resolveGovernedAgentGrant,
  sandboxFromLoadedAgents,
  networkFromLoadedAgents,
} from '../agents';
import { convertPendingPromptToInboxRow } from '../session-lifecycle/pending-prompt';

import { listResolvedProjectSecrets, parseSessionSecretsAllowlist, secretKeyCollisionInAllowlist } from '../secrets';


import { withProjectGitAuth } from './git';
import { repositoryGeneration } from './repository-generation';
import { euBoundarySessionProvider, resolveSessionProvider, sessionProviderIsLocked } from './provider-precedence';
import { accountDataBoundary, DataBoundaryError, dataBoundaryRefusal } from '../../accounts/data-boundary';
import {
  DEPRECATED_PROVIDER_CODE,
  DEPRECATED_PROVIDER_ERROR,
  isDeprecatedProvider,
} from '../../platform/providers/deprecated';

import { type ProjectRow, type ProjectSessionRow, type RequestAuditContext, normalizeString } from './serializers';
import { normalizeJsonObject } from '../../shared/json';
import { isUuid } from '../../shared/validate';
import { agentRunsProgram } from '../agents/program';
import {
  canonicalConnectorAlias,
  isSessionChannelConnector,
  parseSessionConnectorBindings,
  sessionConnectorBindingsRequirePrivateVisibility,
  validateSessionConnectorBindings,
} from './session-connector-bindings';

import {
  TITLE_SOURCE_MAX_CHARS,
  generateSessionTitleFromFirstPrompt,
  titleSourceForCreate,
} from '../session-title-generate';
import { prepareInitialSandboxTurn } from '../session-turn-ledger';
import { canOverride, inheritParentOrigin, resolveSessionOrigin } from './session-origin';
import { resolveRootSessionInitiator, type SessionInitiator } from './session-initiator';
import { sessionCreatedAuditAttribution } from './session-audit';
import {
  projectImageAllowedForSession,
  resolveSessionSandboxSlug,
} from './session-sandbox-metadata';
import { projectSessionMetadataMerge } from './session-metadata-merge';
import { transitionSession } from '../session-lifecycle/status-transitions';
import { mergeSessionSandboxEnv, parseSessionRuntimeContext, reservedRuntimeContextRefusal } from './session-runtime-context';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { ConfigReadDeadlineError, ConfigVolumeNoManifestError, VOLUME_VERSION_ID } from '../config-source/volume';
import { AGENT_CHAT_CONTEXT_KEY, startsAgentChat } from './agent-directory';
import { FRONT_THREAD_CONTEXT_KEY, FRONT_THREAD_METADATA_KEY, sessionIsFrontThread, sessionSpaceAgents, spaceRosterAllows, startsFrontThread } from './front-thread';
import { SPACE_WATCHER_SOURCE, WATCHER_CONTEXT_KEY } from './space-watch/keys';
import { botSessionCreateMarks, withoutBotContextKeys } from './bots/keys';
import { botChildRuntimeContext, botSessionRuntimeContext } from './bots/context';
import { recordBotChatRun, recordBotChildRun } from './bots/runs';
import { resolveMyKortixSandbox } from './my-kortix-agent';
import { spaceAccessFor } from '../../shared/space-access';
import { FIRST_PROMPT_MAX_CHARS, SPACE_NOT_FOUND, ensureDefaultSpace, findForkSourceSpace, forkSourceVisibility, findLiveChannel, findSessionSpace, inheritedPrivateSpace, spaceSessionVisibility } from './project-spaces';
import { liveTriggerSpace, triggerRunSpace } from './trigger-space';
import { findSessionGroup } from './session-groups';
import { canSeeGroup, groupMemberIds } from '../../shared/session-group-access';
import { groupViewerFor, privateSpaceCreateSharing, privateSpaceOfSession, SPACE_SESSION_PRIVATE } from './session-group-viewer';

import {
} from '../../git-proxy/project-snapshot';

import { buildSessionSandboxEnvVars } from './session-sandbox-env-build';
import { sandboxCallbackUnreachableReason, sandboxCallbackDeadTunnelReason } from './session-callback-probe';
import type { Actor } from '../../iam/actor';
import { repositoryAccessFor } from './session-repository-access';
import { loadVisibleSession, sessionIsTombstoned } from './session-visibility';
import { HUMAN_SESSION_SURFACES } from './session-surface';
import { isWorkflowRunnerContext, sessionIsWorkflowRunner } from './workflow-runner';
import { isInlineColleagueContext } from './inline-colleague';
import {
  askColleagueAccess,
  checkColleagueAccessItems,
  type ColleagueAccess,
  colleagueAccessHash,
  colleagueAccessPendingText,
  consumeColleagueAccessAllow,
  COLLEAGUE_ACCESS_APPROVAL_REQUIRED,
  findColleagueAccessAllow,
  parseColleagueAccess,
} from './colleague-access';
import { surfaceSessionIdOf } from './session-asks';
import { childSessionLimitRefusal } from './child-session-limit';
import type { SessionInvocationSource } from '../session-lifecycle/types';
import { captureProductEvent } from '../../shared/product-analytics';
import type { AnalyticsSource } from '../../middleware/analytics-source';
/** Every status a failed create answers with. Routes that create a session
 *  declare these, so the published spec lists them. */
export const SESSION_CREATE_ERROR_STATUSES = [400, 402, 403, 404, 409, 429, 500, 503] as const;
export type SessionCreateErrorStatus = (typeof SESSION_CREATE_ERROR_STATUSES)[number];

/** A status from an HTTPException thrown inside the create, narrowed to the
 *  declared set. Nothing in the insert throws one outside it today; an
 *  undeclared 4xx would answer 400 rather than a status the spec omits. */
function sessionCreateErrorStatus(status: number): SessionCreateErrorStatus {
  return (SESSION_CREATE_ERROR_STATUSES as readonly number[]).includes(status)
    ? (status as SessionCreateErrorStatus)
    : 400;
}

// `sendSessionCreateError` answers a failed create on the Hono response, so it
// lives in `http-session-create-error.ts`. Re-exported here so every importer
// keeps working.
export { sendSessionCreateError } from './http-session-create-error';

export type SessionCreateError = {
  status: SessionCreateErrorStatus;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
};

/** The fields postgres.js attaches to a `Failed query:` error (pg error codes). */
type PostgresErrorFields = {
  code?: string;
  constraint?: string;
  detail?: string;
  table?: string;
  column?: string;
  message?: string;
};

/**
 * Map a failure of the session-insert transaction to an HTTP error body.
 *
 * A postgres.js error's `message` embeds the FULL SQL statement and EVERY bound
 * parameter value (attachment filenames, model config, opaque ids). Returning
 * that message to the client leaked customer data into the caller's error
 * tracker as an opaque `ApiError` (Better Stack pattern `9aecd4f8…`) and hid the
 * cause, which the old `catch` never logged. Log the real cause server-side
 * here, and return a stable, non-leaking body the caller can branch on.
 *
 * A `23505` unique violation on the session PK means the caller retried a
 * create with a `session_id` that already exists; that is an idempotent race,
 * not a defect, so it maps to a typed 409 (`createProjectGoal` retries rely on it).
 *
 * A `42703` undefined column or `42P01` undefined table means the schema is
 * ahead of this code: a release migration renamed or dropped what this
 * (previous) API task still names, and the task serves until the rollout
 * replaces it (v0.15.0: ~8 min, KRTX-4341). That window is accepted downtime,
 * so it maps to a typed, retryable 503 the web does not report as an error.
 */
export function resolveSessionInsertFailure(error: unknown): SessionCreateError {
  // Drizzle throws its own `Failed query: …` error and keeps the postgres.js
  // error, which carries `code` and `constraint`, on `cause`.
  const outer = (error ?? {}) as PostgresErrorFields & { cause?: unknown };
  const cause = (outer.cause ?? null) as PostgresErrorFields | null;
  // DETAIL carries the violated key or the whole failing row (`Key (session_id)=(…)`,
  // `Failing row contains (…)`): it is dropped. Code, constraint and statement identify the insert.
  const pg: PostgresErrorFields = {
    ...(outer.code || !cause || typeof cause !== 'object' ? outer : { ...cause, message: outer.message ?? cause.message }),
    detail: undefined,
  };
  // postgres.js appends the bound parameter values after "\nparams:" in the
  // message. Keep the statement (column names only) and drop the values, so the
  // server log identifies the failing insert without duplicating customer data.
  const message = (pg.message ?? String(error)).split('\nparams:')[0];
  console.error('[projects] session insert failed', {
    pgCode: pg.code ?? null,
    constraint: pg.constraint ?? null,
    table: pg.table ?? null,
    column: pg.column ?? null,
    detail: pg.detail ?? null,
    message,
  });
  if (pg.code === '23505') {
    return {
      status: 409,
      body: { error: 'A session with this id already exists', code: 'session_already_exists' },
    };
  }
  if (pg.code === '42703' || pg.code === '42P01') {
    return {
      status: 503,
      headers: { 'Retry-After': '30' },
      body: { error: 'An update is in progress. Try again in a moment.', code: 'deploy_in_progress', retry: true },
    };
  }
  return {
    status: 500,
    body: { error: 'Failed to create session', code: 'SESSION_CREATE_FAILED', retry: true },
  };
}

/**
 * Resolve the concrete agent stored on a new session.
 *
 * A v2 manifest is durable project truth. `project.metadata.default_agent` is
 * only a read mirror and can lag an external git push, so it must never
 * override the manifest value. The mirror remains the legacy fallback for v1
 * projects, whose manifests do not declare a top-level default.
 */
export function resolveSessionAgentName(input: {
  requestedAgent: string | null;
  manifestDefaultAgent: string | null;
  mirroredDefaultAgent: string | null;
}): string {
  const explicit =
    input.requestedAgent && input.requestedAgent !== 'default' ? input.requestedAgent : null;
  return explicit ?? input.manifestDefaultAgent ?? input.mirroredDefaultAgent ?? 'default';
}

/**
 * Read the SPAWNING session, scoped to the same account and project as the
 * session being created. A stale or cross-project caller id (should not happen;
 * defense in depth) returns null: the new session is then a root, and takes
 * the caller's normal defaults instead of inheriting anything.
 */
async function loadParentSession(
  callerSessionId: string,
  accountId: string,
  projectId: string,
): Promise<{
  sessionId: string;
  visibility: SessionVisibility;
  origin: string;
  initiator: SessionInitiator | null;
  spaceId: string | null;
} | null> {
  const [parent] = await db
    .select({
      visibility: projectSessions.visibility,
      spaceId: projectSessions.spaceId,
      projectId: projectSessions.projectId,
      origin: projectSessions.origin,
      initiatorType: projectSessions.initiatorType,
      initiatorId: projectSessions.initiatorId,
    })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, callerSessionId), eq(projectSessions.accountId, accountId)))
    .limit(1);
  if (!parent || parent.projectId !== projectId) return null;
  return {
    sessionId: callerSessionId,
    visibility: parent.visibility as SessionVisibility,
    origin: parent.origin,
    initiator: parent.initiatorType ? { type: parent.initiatorType, id: parent.initiatorId } : null,
    spaceId: parent.spaceId,
  };
}

async function loadParentSessionGrants(
  parent: { sessionId: string; visibility: SessionVisibility },
): Promise<{ visibility: SessionVisibility; grants: SecretGrant[] }> {
  if (parent.visibility !== 'restricted') return { visibility: parent.visibility, grants: [] };
  const grants = (await loadSessionGrants([parent.sessionId])).get(parent.sessionId) ?? [];
  return { visibility: parent.visibility, grants };
}

type CreateProjectSessionInput = Parameters<typeof createProjectSession>[0];
/** A create step either refuses the create or hands its results on. */
type SessionCreateStep<T> = { error: SessionCreateError } | ({ error?: undefined } & T);
type LoadedProjectAgents = Awaited<ReturnType<typeof loadProjectAgents>>;
type ParentSession = Awaited<ReturnType<typeof loadParentSession>>;
type SessionSharing = ReturnType<typeof resolveInheritedSessionSharing>;
type SessionOrigin = ReturnType<typeof inheritParentOrigin>;
type SessionRuntimeContextValue = Extract<ReturnType<typeof parseSessionRuntimeContext>, { ok: true }>['context'];
type ParsedSessionConnectorBindings = Extract<ReturnType<typeof parseSessionConnectorBindings>, { ok: true }>;
type ValidatedSessionConnectorBindings = Extract<
  Awaited<ReturnType<typeof validateSessionConnectorBindings>>,
  { ok: true }
>['bindings'];
type PendingPromptConversion = ReturnType<typeof convertPendingPromptToInboxRow>;
type SessionCreateMetadata = ReturnType<typeof buildSessionCreateMetadata>['metadata'];

/**
 * `project_sessions.metadata.config_version`: the config volume version id
 * (`vc_…`) the create read the agent roster at, on a workspace served from its
 * config volume. Only the create compile reads it. Absent for a session git
 * serves. Server-managed (`SERVER_MANAGED_SESSION_METADATA_KEYS`).
 */
export const SESSION_CONFIG_VERSION_KEY = 'config_version';

/**
 * The session's config pin: the config volume version the roster was read at
 * (`loadedAgents.manifest.commit`), so the box compiles the config the create
 * checked the agent against. Null for a workspace git serves. Under the
 * last-valid rule that version is the last valid one, never an invalid head.
 */
function sessionConfigPin(project: { metadata: unknown }, loadedAgents: LoadedProjectAgents): string | null {
  const read = loadedAgents.manifest?.commit ?? null;
  if (!read || !resolveFeatureFlag(project.metadata, 'config_volume')) return null;
  return VOLUME_VERSION_ID.test(read) ? read : null;
}

/**
 * The project's agents, read strictly. A config store that refuses the read
 * answers a typed error (`sessionConfigReadFailure`); any other failure throws.
 */
async function readSessionRoster(
  project: CreateProjectSessionInput['project'],
): Promise<SessionCreateStep<{ loadedAgents: LoadedProjectAgents }>> {
  try {
    const loadedAgents = await loadProjectAgents(project, {
      // The same freshness the per-prompt grant read asks for (`MirrorRefresh`):
      // no `ls-remote` when the branch tip was proven inside the interval.
      forceRefresh: 'tip-proof',
      rethrowReadErrors: true,
    });
    return { loadedAgents };
  } catch (err) {
    const error = sessionConfigReadFailure(err);
    if (error) return { error };
    throw err;
  }
}

/** The create's answer when the config store refused the roster read; null for any other error. */
function sessionConfigReadFailure(err: unknown): SessionCreateError | null {
  if (err instanceof ConfigVolumeNoManifestError) {
    return { status: 409, body: { error: 'The workspace config has no kortix.yaml.', code: 'config_volume_no_manifest' } };
  }
  if (err instanceof ConfigReadDeadlineError) {
    return { status: 503, body: { error: 'The workspace config could not be read in time.', code: 'config_read_timeout', retry: true } };
  }
  return null;
}

/**
 * `chat` on: the space the body names, checked, and the sharing it
 * implies (`spaceSessionVisibility`: a channel thread is project-visible
 * unless the caller chose otherwise, a DM thread is private, a fork keeps its
 * source's sharing). Flag off: `space_id` is ignored. `space_id: null` on a
 * person's own create: no space (`filed: false`), as with the flag off.
 */
export async function resolveRequestedSessionSpace(input: CreateProjectSessionInput): Promise<
  SessionCreateStep<{ filed: boolean; spaceId: string | null; visibility?: 'project' | 'private' | 'restricted' }>
> {
  const { project, body, userId } = input;
  const access = () => spaceAccessFor(project.projectId, userId, input.callerSessionId ?? null);
  // A fork or child of a private channel's thread stays in it, whatever the
  // flag or the body says (`inheritedPrivateSpace`). A trigger run names no
  // source, so it is not affected. No source named: no access read.
  const sourced = [body.fork_from_session_id, input.callerSessionId, body.parent_session_id].some(
    (id) => typeof id === 'string' && id.length > 0,
  );
  const inherited = !sourced
    ? null
    : await inheritedPrivateSpace(
        project.projectId,
        {
          forkFromSessionId: body.fork_from_session_id,
          parentSessionId: input.callerSessionId ?? null,
          bodyParentSessionId: body.parent_session_id,
          requestedSpaceId: body.space_id,
        },
        await access(),
      );
  if (inherited) return 'error' in inherited ? inherited : { filed: true, spaceId: inherited.spaceId };
  if (!resolveFeatureFlag(project.metadata, 'chat')) return { filed: false, spaceId: null };
  // A run of a repo trigger lands in the trigger's live space, read when the
  // create executes (a queued run sees the space as it is then). The space
  // was checked when it was set on the trigger: a DM was the setter's own,
  // while the run's actor is the automation stand-in. None or archived:
  // `#general`, as is a DM whose agent the trigger no longer runs
  // (`triggerRunSpace`). `source` and `trigger_*` are server-set (`createSession`).
  const meta = input.metadata ?? {};
  if (typeof meta.source === 'string' && meta.source.startsWith('trigger:') && meta.trigger_kind === 'git') {
    const space = triggerRunSpace(
      typeof meta.trigger_slug === 'string' ? await liveTriggerSpace(project.projectId, meta.trigger_slug) : null,
      normalizeString(body.agent_name),
    );
    return space ? { filed: true, spaceId: space.spaceId, visibility: spaceSessionVisibility(space.kind) } : { filed: true, spaceId: null };
  }
  // A person's own create from the regular new-session composer: `space_id:
  // null` files it in no space, as with the flag off. A fork or child keeps
  // the rules below (null there reads as absent).
  if (body.space_id === null && !sourced) return { filed: false, spaceId: null };
  if (body.space_id === undefined || body.space_id === null) {
    // A fork lands in its source's space while the caller may still post there,
    // with its source's sharing (never wider); else in `#general`.
    const fork = typeof body.fork_from_session_id === 'string'
      ? await findForkSourceSpace(project.projectId, body.fork_from_session_id, await access())
      : null;
    if (!fork) return { filed: true, spaceId: null };
    return { filed: true, spaceId: fork.space.spaceId, visibility: spaceSessionVisibility(fork.space.kind, fork.visibility) };
  }
  const space = typeof body.space_id === 'string' && isUuid(body.space_id)
    ? await findSessionSpace(project.projectId, body.space_id, await access())
    : null;
  if (!space) return { error: { status: 404, body: SPACE_NOT_FOUND } };
  // A fork into a named space keeps its source's sharing too, so naming a
  // channel cannot publish a private or restricted transcript.
  const sourceVisibility = typeof body.fork_from_session_id === 'string'
    ? await forkSourceVisibility(project.projectId, body.fork_from_session_id)
    : null;
  return { filed: true, spaceId: space.spaceId, visibility: spaceSessionVisibility(space.kind, sourceVisibility) };
}

/**
 * `session_groups` on: the space (session group) a person's own top-level
 * create names (`group_id`), checked; a fork with none named keeps its
 * source's space only when the caller sees that space. A session another
 * session starts is never filed: it reads its parent's space
 * (`sessionGroupOf`). Flag off, or `null`: no space. An id that is not a group
 * of this project, or one the caller does not see: 404 `group_not_found`.
 */
export async function resolveRequestedSessionGroup(
  input: CreateProjectSessionInput,
): Promise<SessionCreateStep<{ groupId: string | null; privateGroup?: boolean }>> {
  const { project, body } = input;
  if (!resolveFeatureFlag(project.metadata, 'session_groups')) return { groupId: null };
  const parentId = input.callerSessionId ?? (typeof body.parent_session_id === 'string' && body.parent_session_id.length > 0 ? body.parent_session_id : null);
  // A child is never filed itself: it reads its parent's Space, and inherits its rule (private stays private).
  if (parentId) return { groupId: null, privateGroup: (await privateSpaceOfSession(project.projectId, parentId)) !== null };
  if (body.group_id === null) return { groupId: null };
  if (body.group_id === undefined) {
    if (typeof body.fork_from_session_id !== 'string') return { groupId: null };
    const [source] = await db
      .select({ groupId: projectSessions.groupId })
      .from(projectSessions)
      .where(and(eq(projectSessions.projectId, project.projectId), eq(projectSessions.sessionId, body.fork_from_session_id)))
      .limit(1);
    // A space shares its Files folder read-write with every session in it. A
    // fork of a session someone shared with you, from a space that is not
    // shared with you, lands outside that space.
    const forked = source?.groupId ? await visibleGroup(input, source.groupId) : null;
    return { groupId: forked?.groupId ?? null, privateGroup: forked?.visibility === 'private' };
  }
  const group = typeof body.group_id === 'string' && isUuid(body.group_id) ? await visibleGroup(input, body.group_id) : null;
  // A private group says nothing to someone it is not shared with: the same 404.
  if (!group) return { error: { status: 404, body: { error: 'No such space in this workspace.', code: 'group_not_found' } } };
  return { groupId: group.groupId, privateGroup: group.visibility === 'private' };
}

/** The group when it is a group of this project that the caller sees; else null. */
async function visibleGroup(input: CreateProjectSessionInput, groupId: string): Promise<{ groupId: string; visibility: string } | null> {
  const { project } = input;
  const group = await findSessionGroup(project.projectId, groupId);
  if (!group || !input.userId) return null;
  const members = (await groupMemberIds([group.groupId])).get(group.groupId) ?? [];
  return canSeeGroup(group, members, await groupViewerFor(input.userId, project.accountId)) ? { groupId: group.groupId, visibility: group.visibility } : null;
}

/** The session's sharing: explicit, or inherited from the spawning session. */
async function resolveSessionSharing(
  input: CreateProjectSessionInput,
  accountId: string,
  projectId: string,
): Promise<{ parentSession: ParentSession; visibility: SessionSharing['visibility']; inheritedGrants: SecretGrant[] }> {
  // A session spawned by ANOTHER running session (a sub-agent/coordinator
  // worker, via that session's own bound token) inherits the SPAWNING
  // session's sharing instead of defaulting to private — see
  // resolveInheritedSessionSharing. Automation callers (triggers, channels)
  // always pass `visibility` explicitly, so the lookup is skipped for them.
  const parentSession = input.callerSessionId
    ? await loadParentSession(input.callerSessionId, accountId, projectId)
    : null;
  const parentSharing =
    input.visibility === undefined && parentSession ? await loadParentSessionGrants(parentSession) : null;
  const { visibility, grants: inheritedGrants } = resolveInheritedSessionSharing(
    input.visibility,
    parentSharing,
  );
  return { parentSession, visibility, inheritedGrants };
}

/** Parse the request's runtime context and connector bindings; a malformed one answers 400. */
function parseSessionCreateBody(body: Record<string, unknown>): SessionCreateStep<{
  parsedRuntimeContext: Extract<ReturnType<typeof parseSessionRuntimeContext>, { ok: true }>;
  parsedConnectorBindings: ParsedSessionConnectorBindings;
}> {
  const parsedRuntimeContext = parseSessionRuntimeContext(body.runtime_context);
  if (!parsedRuntimeContext.ok) {
    return {
      error: {
        status: 400,
        body: {
          error: parsedRuntimeContext.error,
          code: 'INVALID_SESSION_RUNTIME_CONTEXT',
        },
      },
    };
  }
  const parsedConnectorBindings = parseSessionConnectorBindings(body.connector_bindings);
  if (!parsedConnectorBindings.ok) {
    return {
      error: {
        status: 400,
        body: {
          error: parsedConnectorBindings.error,
          code: 'INVALID_SESSION_CONNECTOR_BINDINGS',
        },
      },
    };
  }
  return { parsedRuntimeContext, parsedConnectorBindings };
}

/** MANDATORY DECLARED AGENTS: an undeclared agent answers 400 before any row exists. */
function checkDeclaredSessionAgent(params: {
  project: ProjectRow;
  agentName: string;
  loadedAgents: LoadedProjectAgents;
  platformMetaAgent: boolean;
  projectDefaultAgent: string | null;
}): { error: SessionCreateError } | null {
  const { project, agentName, loadedAgents, platformMetaAgent, projectDefaultAgent } = params;
  // MANDATORY DECLARED AGENTS (flagged — Phase 2). Only projects "subject" to enforcement (the
  // platform-wide flag, or a project stamped `metadata.require_declared_agents`
  // at creation) pay for this: an extra manifest read, done synchronously here so
  // an undeclared agent is REJECTED with an explicit 400 before any row is
  // inserted or sandbox provisioned — never left to resolve to the permissive
  // null grant `resolveAgentGrant` falls back to on a later hiccup (see the
  // `.catch` in session-sandbox.ts `mintConnectorToken`, which must stay
  // fail-safe for NON-subject projects). Non-subject projects take the exact
  // same path as before this flag existed (zero added I/O, zero behavior change).
  if (
    !platformMetaAgent &&
    projectRequiresDeclaredAgents(project.metadata, config.KORTIX_REQUIRE_DECLARED_AGENTS)
  ) {
    const governed = resolveGovernedAgentGrant(agentName, loadedAgents, {
      subject: true,
      projectDefaultAgent,
    });
    if (!governed.ok) {
      return { error: { status: 400, body: { error: governed.error, code: governed.code } } };
    }
  }
  return null;
}

/**
 * Backend-only per-session secrets allowlist: origin gate, shape, then
 * existence and env-key collisions against the project's runtime secrets.
 */
async function validateSessionSecretsAllowlist(params: {
  body: Record<string, unknown>;
  origin: SessionOrigin;
  projectId: string;
  userId: string;
}): Promise<SessionCreateStep<{ secretsAllowlist: string[] | null }>> {
  const { body, origin, projectId, userId } = params;
  // Backend-only per-session secrets allowlist. Presence-gate on the raw body
  // FIRST (a non-backend caller that even mentions the field is rejected, before
  // shape is considered), then validate shape, then existence — narrowing the
  // sandbox env to (agent grant) ∩ (this list). `[]` = inject zero secrets.
  if (body.secrets !== undefined && !canOverride(origin, 'secrets')) {
    return {
      error: {
        status: 403,
        body: {
          error:
            'secrets may only be set by a backend-origin session — authenticate with an API key / PAT or a service-account bearer',
          code: 'origin_override_forbidden',
        },
      },
    };
  }
  const parsedSecrets = parseSessionSecretsAllowlist(body.secrets);
  if (!parsedSecrets.ok) {
    return {
      error: { status: 400, body: { error: parsedSecrets.error, code: 'INVALID_SESSION_SECRETS' } },
    };
  }
  const secretsAllowlist = parsedSecrets.value ?? null;
  if (secretsAllowlist && secretsAllowlist.length > 0) {
    // The creator's own audience: a value shared only with them is a valid
    // allowlist entry. Delivery re-applies the session's audience at boot.
    const resolvedProjectSecrets = await listResolvedProjectSecrets(projectId, userId, {
      personId: userId,
      agentId: null,
    });
    // Every allowlisted identifier must name an existing runtime secret in the
    // project (KORTIX_*/connector rows are already excluded by the resolver), so
    // a typo fails fast at create rather than silently injecting nothing.
    const known = new Set(resolvedProjectSecrets.map((r) => r.identifier.toUpperCase()));
    const missing = secretsAllowlist.filter((id) => !known.has(id.toUpperCase()));
    if (missing.length > 0) {
      return {
        error: {
          status: 404,
          body: {
            error: `unknown secret identifier(s): ${missing.join(', ')}`,
            code: 'SECRET_IDENTIFIER_NOT_FOUND',
          },
        },
      };
    }
    // Reject a KEY collision at create — two allowlisted identifiers resolving to
    // one env KEY throw AmbiguousSecretGrantError at boot, and the immutable
    // allowlist would leave the session permanently unbootable.
    const collision = secretKeyCollisionInAllowlist(resolvedProjectSecrets, secretsAllowlist);
    if (collision) {
      return {
        error: {
          status: 409,
          body: {
            error: `secrets allowlist names multiple identifiers for env key "${collision.key}": ${collision.identifiers.join(', ')}`,
            code: 'SECRET_IDENTIFIER_KEY_COLLISION',
          },
        },
      };
    }
  }
  return { secretsAllowlist };
}

/**
 * A new thread in a channel with no agent named runs the channel's default
 * (its first agent) for every caller: CLI, SDK, triggers, integrations. A
 * fork keeps its source's agent and a child its spawner's choice.
 */
async function channelDefaultAgents(
  input: CreateProjectSessionInput,
  projectId: string,
  spaceId: string | null,
): Promise<readonly string[]> {
  const { body } = input;
  const unnamed =
    !normalizeString(body.agent_name ?? body.agentName) &&
    body.fork_from_session_id === undefined &&
    body.parent_session_id === undefined &&
    !input.callerSessionId;
  return spaceId && unnamed ? ((await findLiveChannel(projectId, spaceId))?.agents ?? []) : [];
}

/** Resolve the session's agent: explicit request, meta coordinator, manifest or mirrored default. */
async function resolveSessionAgent(params: {
  input: CreateProjectSessionInput;
  projectId: string;
  /** The channel the session is filed in: its first launchable agent stands in for an unnamed one. */
  channelAgents: readonly string[];
}): Promise<
  SessionCreateStep<{
    loadedAgents: LoadedProjectAgents;
    projectDefaultAgent: string | null;
    agentName: string;
    platformMetaAgent: boolean;
    repositoryAccess: boolean;
    myKortixColleague: boolean;
    /** {@link SESSION_CONFIG_VERSION_KEY}: the version the roster was read at, or null. */
    configVersion: string | null;
  }>
> {
  const { input, projectId } = params;
  const { project, body } = input;
  const roster = await readSessionRoster(project);
  if (roster.error) return { error: roster.error };
  const { loadedAgents } = roster;
  // The literal "default" is a non-binding legacy sentinel. It must not block
  // the configured project default. This rule applies to every caller,
  // including older triggers and channel adapters that still send the sentinel.
  // A client from before the My Kortix rename sends `meta`: it starts a `mykortix` session.
  const requestedAgent =
    canonicalAgentName(normalizeString(body.agent_name ?? body.agentName)) ??
    params.channelAgents.find((name) => isLaunchableAgentName(name, loadedAgents)) ??
    null;
  const mirroredDefaultAgent = normalizeString(
    (project.metadata as Record<string, unknown> | null | undefined)?.default_agent,
  );
  const projectDefaultAgent = normalizeString(loadedAgents.defaultAgent) ?? mirroredDefaultAgent;
  // My Kortix (slug `mykortix`) runs only when kortix.yaml sets
  // `builtin_agents.my_kortix: true`.
  // Off: a session that would run My Kortix is refused with 409
  // builtin_agent_disabled. Without the refusal it ran with My Kortix's grant,
  // prompt and sandbox anyway.
  const metaAgentEnabled = loadedAgents.builtinAgents?.my_kortix === true;
  // Meta→meta recursion stop. Anyone — dashboard users included — may start
  // My Kortix. The one exception is a caller that IS a My Kortix session: its
  // omitted agent resolves to a project agent (the observed failure was meta
  // "spawning a worker" and getting another coordinator), and an explicit
  // My Kortix request is rejected.
  let callerIsMeta = false;
  if (metaAgentEnabled && input.callerSessionId) {
    const [caller] = await db
      .select({ agentName: projectSessions.agentName })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.sessionId, input.callerSessionId),
          eq(projectSessions.projectId, projectId),
        ),
      )
      .limit(1);
    callerIsMeta = !!caller && isMyKortixAgentName(caller.agentName);
  }
  const manifestDefaultAgent = normalizeString(loadedAgents.defaultAgent);
  // A session that names no agent runs `default_agent`. A project that runs My
  // Kortix and sets no `default_agent` runs My Kortix; the mirrored default is
  // not read then, since it can name an agent the file turned off.
  const agentName =
    metaAgentEnabled && !requestedAgent && !manifestDefaultAgent && !callerIsMeta
      ? MY_KORTIX_AGENT_NAME
      : resolveSessionAgentName({
          requestedAgent,
          manifestDefaultAgent,
          mirroredDefaultAgent,
        });
  // kortix.yaml is not YAML: repair mode. Only My Kortix runs, so the file can
  // be fixed. Any other agent is a typed refusal that names the error, never a 500.
  if (loadedAgents.manifestSyntaxError && !isMyKortixAgentName(agentName)) {
    return {
      error: {
        status: 409,
        body: {
          error: `kortix.yaml is not valid YAML (${loadedAgents.manifestSyntaxError}). Only My Kortix runs until it is fixed.`,
          code: 'manifest_invalid',
        },
      },
    };
  }
  if (!metaAgentEnabled && isMyKortixAgentName(agentName)) {
    return {
      error: {
        status: 409,
        body: {
          error:
            'My Kortix is off in this project. Pick a project agent, or set `builtin_agents: { my_kortix: true }` in kortix.yaml.',
          code: 'builtin_agent_disabled',
        },
      },
    };
  }
  const platformMetaAgent = metaAgentEnabled && isMyKortixAgentName(agentName);
  // My Kortix's own background workflow runs in a My Kortix runner (workflow-runner.ts); a runner never starts another.
  const myKortixWorkflowRunner =
    platformMetaAgent &&
    callerIsMeta &&
    isWorkflowRunnerContext(body.runtime_context) &&
    !(await sessionIsWorkflowRunner(input.callerSessionId!));
  // A router (flag `chat_front`, front-thread.ts) only talks: it may start My Kortix workers.
  const callerIsFront =
    callerIsMeta &&
    !myKortixWorkflowRunner &&
    resolveFeatureFlag(input.project.metadata, 'chat_front') &&
    (await sessionIsFrontThread(input.callerSessionId!));
  const frontWorker = platformMetaAgent && callerIsFront;
  // A space's agents are a boundary: a router's worker runs only an agent of its space.
  if (callerIsFront) {
    const spaceAgents = await sessionSpaceAgents(input.callerSessionId!);
    const check = spaceAgents ? spaceRosterAllows(spaceAgents, projectDefaultAgent, agentName) : null;
    if (check && !check.allowed) {
      return {
        error: {
          status: 400,
          body: {
            error: `"${agentName}" is not an agent of this channel. Pick one of: ${check.roster.join(', ')}.`,
            code: 'AGENT_NOT_IN_SPACE',
            roster: check.roster,
          },
        },
      };
    }
  }
  // My Kortix names who works: a project agent, or itself for a colleague or a
  // workflow runner. Nothing is picked for it from `default_agent` or the order
  // of the agents: an unnamed child is refused with the agents to name. A
  // router's worker is the exception: the router picks by space (above).
  // Both refusals list the project agents and the exact field to set, so a
  // caller (the CLI's `--agent`, an SDK host) can retry without guessing.
  const startableAgents = () =>
    loadedAgents.specs
      .filter((spec) => spec.enabled && !isMyKortixAgentName(spec.name))
      .map((spec) => spec.name);
  if (callerIsMeta && !requestedAgent && !callerIsFront && !isWorkflowRunnerContext(body.runtime_context)) {
    const agents = startableAgents();
    return {
      error: {
        status: 400,
        body: {
          error: `A session My Kortix starts names its agent. ${nameAnAgentHint(agents)} To start a colleague, give the agent tool inline instructions, and list the connectors and secrets it needs.`,
          code: 'AGENT_REQUIRED',
          agents,
        },
      },
    };
  }
  // An inline colleague (inline-colleague.ts) has My Kortix's own access, the list a person allowed it, and its own prompt.
  const myKortixColleague = platformMetaAgent && callerIsMeta && isInlineColleagueContext(body.runtime_context);
  if (platformMetaAgent && callerIsMeta && !myKortixWorkflowRunner && !frontWorker && !myKortixColleague) {
    const agents = startableAgents();
    return {
      error: {
        status: 400,
        body: {
          error: `My Kortix cannot start another My Kortix session. ${nameAnAgentHint(agents)} To start a colleague, give the agent tool inline instructions.`,
          code: 'META_AGENT_RECURSION',
          agents,
        },
      },
    };
  }
  // Whether this session's box may receive repository bytes (the full config
  // release, every agent's compiled config, the project image) and use the
  // repository routes. Decided by grants: the agent's grant must allow
  // `project.gitops.read` and the launching person must hold
  // `project.file.read`. A service account is governed by its own grant alone.
  // The same rule runs again when the grant changes (session-repository-access.ts).
  const repositoryAccess = await repositoryAccessFor({
    agentName,
    loadedAgents,
    launcher:
      input.requestingPrincipalType === 'service_account'
        ? { kind: 'service_account' }
        : { kind: 'person', userId: input.userId },
    accountId: project.accountId,
    projectId,
  });

  const configVersion = sessionConfigPin(project, loadedAgents);
  return { loadedAgents, projectDefaultAgent, agentName, platformMetaAgent, repositoryAccess, myKortixColleague, configVersion };
}

/** The fix for an unnamed or My Kortix child: the field, the CLI flag and the agents to name. */
function nameAnAgentHint(agents: string[]): string {
  if (agents.length === 0) {
    return 'No project agent is declared: add one under `agents:` in kortix.yaml, then set `agent_name` (CLI: `--agent <name>`).';
  }
  return `Set \`agent_name\` (CLI: \`--agent <name>\`) to one of: ${agents.join(', ')}.`;
}

/**
 * The connectors and secrets My Kortix hands this colleague
 * (colleague-access.ts), checked with the request: the shape, that the caller
 * is My Kortix starting a colleague, and that every item exists. Null: no
 * access asked. Records nothing.
 */
async function checkColleagueAccessForCreate(params: {
  input: CreateProjectSessionInput;
  projectId: string;
  colleague: boolean;
}): Promise<SessionCreateStep<{ colleagueAccess: ColleagueAccess | null }>> {
  const { input, projectId } = params;
  const parsed = parseColleagueAccess(input.body.colleague_access);
  if (!parsed.ok) return { error: { status: 400, body: { error: parsed.error, code: 'INVALID_COLLEAGUE_ACCESS' } } };
  if (!parsed.value) return { colleagueAccess: null };
  if (!params.colleague || !input.callerSessionId) {
    return {
      error: {
        status: 400,
        body: {
          error: 'colleague_access is only for a colleague My Kortix starts: the agent tool with inline instructions. A project agent brings its own access.',
          code: 'COLLEAGUE_ACCESS_NOT_ALLOWED',
        },
      },
    };
  }
  const checked = await checkColleagueAccessItems({ projectId, userId: input.userId, access: parsed.value });
  if (!checked.ok) return { error: { status: checked.status, body: checked.body } };
  return { colleagueAccess: checked.access };
}

/**
 * The person's allow of this exact list for the calling session: its id, used
 * in the insert. Without one, an ask for the person, and a 409 no session
 * follows. The last step before the row, so nothing after it refuses a start
 * the person was just asked about.
 */
async function resolveColleagueAccessApproval(params: {
  input: CreateProjectSessionInput;
  projectId: string;
  accountId: string;
  access: ColleagueAccess | null;
}): Promise<SessionCreateStep<{ colleagueAccessAllowId: string | null }>> {
  const { input, projectId, accountId, access } = params;
  if (!access || !input.callerSessionId) return { colleagueAccessAllowId: null };
  const accessHash = colleagueAccessHash(access);
  const allowId = await findColleagueAccessAllow(input.callerSessionId, accessHash);
  if (allowId) return { colleagueAccessAllowId: allowId };
  const title = (normalizeString(input.body.name) ?? 'A colleague').replace(/ \(inline agent\)$/, '');
  const ask = await askColleagueAccess({
    accountId,
    projectId,
    sessionId: input.callerSessionId,
    surfaceSessionId: await surfaceSessionIdOf(input.callerSessionId),
    title,
    access,
    accessHash,
  });
  return {
    error: {
      status: 409,
      body: {
        error: colleagueAccessPendingText(access),
        code: COLLEAGUE_ACCESS_APPROVAL_REQUIRED,
        ask_id: `access:${ask.id}`,
        connectors: access.connectors,
        secrets: access.secrets,
      },
    },
  };
}

/**
 * The model ref of the first prompt's pick (`pending_prompt.model`), or null.
 * `{ providerID: 'claude-agent', modelID: 'opus' }` is `claude-agent/opus`;
 * an unknown Claude id is null.
 */
export function firstPromptModelRef(pendingPrompt: unknown): string | null {
  if (!pendingPrompt || typeof pendingPrompt !== 'object' || Array.isArray(pendingPrompt)) return null;
  const model = (pendingPrompt as { model?: unknown }).model as { providerID?: unknown; modelID?: unknown } | null | undefined;
  const providerID = typeof model?.providerID === 'string' ? model.providerID.trim() : '';
  const modelID = typeof model?.modelID === 'string' ? model.modelID.trim() : '';
  if (!providerID || !modelID || /\s/.test(providerID + modelID)) return null;
  const ref = `${providerID}/${modelID}`;
  const claude = checkClaudeAgentRef(ref);
  if (claude.kind === 'invalid') return null;
  return claude.kind === 'valid' ? claude.ref : ref;
}

/** The parent turn's model a child's create carries in `runtime_context` (kortixd `cloud-subagent.ts`). */
function parentTurnModel(runtimeContext: unknown): string | null {
  if (!runtimeContext || typeof runtimeContext !== 'object') return null;
  const value = (runtimeContext as Record<string, unknown>)['kortix.parent_model'];
  return typeof value === 'string' && value.trim() && !/\s/.test(value.trim()) ? value.trim() : null;
}

/**
 * Resolve and validate the session model, and the provider key selection a
 * pooled-key model needs. Runs before the billing hold.
 */
/** The session-create refusal when no model can run the session. */
export function noModelAvailableBody(freeModelsOnly: boolean): { error: string; code: 'no_model_available'; plan_upgrade: boolean } {
  return {
    error: freeModelsOnly
      ? 'No model: upgrade to the Credits plan or add your own provider key.'
      : 'No model: add a provider key or turn on Kortix Managed Models in Models.',
    code: 'no_model_available',
    // The Free plan has no managed models; upgrading is one of the two fixes.
    plan_upgrade: freeModelsOnly,
  };
}

/** True when the project's servable catalog (what the box registers at boot) is empty, refused keys not counted. */
async function projectHasNoServableModel(input: {
  projectId: string;
  accountId: string;
  userId: string;
  personalUserId: string | null | undefined;
}): Promise<boolean> {
  const catalog = await servableProjectCatalog({
    projectId: input.projectId,
    accountId: input.accountId,
    principalUserId: input.userId,
    ...(input.personalUserId !== undefined ? { personalUserId: input.personalUserId } : {}),
    // pi would select a model of a refused key and die on the provider's 401.
    withoutRefusedKeys: true,
  });
  return Object.keys(catalog.models ?? {}).length === 0;
}

async function resolveSessionModel(params: {
  input: CreateProjectSessionInput;
  accountId: string;
  projectId: string;
  agentName: string;
  loadedAgents: LoadedProjectAgents;
  visibility: SessionSharing['visibility'];
  origin: SessionOrigin;
}): Promise<
  SessionCreateStep<{
    providerSecretPools: Record<string, string[]> | undefined;
    sessionModel: string | null;
    sessionModelSource: ModelSource | null;
  }>
> {
  const { input, accountId, projectId, agentName, loadedAgents, visibility, origin } = params;
  const { project, userId, body } = input;
  // The key selection this session starts with: the caller's, else none, and
  // the gateway uses every key the session may use when it runs.
  const providerSecretPools = body.provider_secret_pools as Record<string, string[]> | undefined;
  // A program agent runs its command for each turn and never calls a model: it
  // pins none, a requested model is ignored, and no catalog refuses it.
  const spec = loadedAgents.specs.find((candidate) => candidate.name === agentName);
  if (agentRunsProgram(spec, project.metadata)) return { providerSecretPools, sessionModel: null, sessionModelSource: null };
  const freeModelsOnly = !(await accountMayUseManagedModels(accountId));
  // Whose personal keys the gateway will use for this session (spec 2026-09-22
  // §2.3): a private session's person, nobody for a shared or unattended one.
  // Every model check below uses it, so a model reached only through one
  // person's keys is not accepted for a session that cannot use them. A child
  // session's person is its parent's, unknown here: undefined keeps the
  // creator's scope.
  const personalUserId = input.callerSessionId
    ? undefined
    : visibility === 'private'
      ? decideSessionOnBehalfOf({
          userId,
          origin,
          // The metadata the session will carry: the request's, then the caller's.
          metadata: { ...normalizeJsonObject(body.metadata), ...normalizeJsonObject(input.metadata) },
          isAccountMember: true,
          slackRequiresUserIdentity: config.SLACK_REQUIRE_USER_IDENTITY !== false,
          teamsRequiresUserIdentity: config.TEAMS_REQUIRE_USER_IDENTITY !== false,
        })
      : null;
  const scope = personalUserId === undefined ? {} : { personalUserId };

  // Model: normalize + fail-fast at create. Validate against the same
  // servability resolver the gateway uses and store the runtime ref form
  // (`kortix/<wire>`). An unservable / retired / typo'd pin previously only
  // failed at prompt time (a dead turn); a bare managed id (`claude-opus-4-8`)
  // silently dropped to the daemon's default because OpenCode addressed
  // managed models only as `kortix/<id>`.
  //
  // Runs BEFORE the billing hold so a bad model never costs a credit
  // reservation. Mirrors the channel-model gate (routes/channel-bindings.ts).
  // `opencode_model` is the pin an old CLI (v0.13.0–v0.14.19) sends beside
  // `model`; `model` wins (see SessionCreateInputSchema).
  const requestedModel = normalizeString(body.model ?? body.opencode_model);
  let sessionModel: string | null = null;
  let sessionModelSource: ModelSource | null = null;
  if (requestedModel) {
    if (/\s/.test(requestedModel)) {
      return {
        error: {
          status: 400,
          body: { error: `"${requestedModel}" doesn't look like a model id`, code: 'INVALID_SESSION_MODEL' },
        },
      };
    }
    const claudeAgent = checkClaudeAgentRef(requestedModel);
    if (claudeAgent.kind === 'invalid') {
      return { error: { status: 400, body: { error: claudeAgent.message, code: 'INVALID_SESSION_MODEL' } } };
    }
    // A Claude subscription model needs a Claude account, so a first prompt
    // without one could only fail in the box.
    const initialPrompt = normalizeString(body.initial_prompt ?? body.initialPrompt);
    if (claudeAgent.kind === 'valid' && initialPrompt && !input.callerSessionId) {
      const missing = await missingClaudeSubscription({ accountId, projectId, userId, model: claudeAgent.ref });
      if (missing) return { error: { status: 409, body: claudeSubscriptionRequiredBody(missing) } };
    }
    // A caller that names only the model (the CLI, the SDK, a chat channel)
    // selects no keys: the gateway serves the model with every key the
    // session may use, the Models panel's keys included.
    const servable = await isModelServableForAccount({
      userId,
      accountId,
      projectId,
      freeModelsOnly,
      model: requestedModel,
      providerSecretPools,
      ...scope,
    });
    if (!servable) {
      return {
        error: {
          status: 400,
          body: {
            error: `Model "${requestedModel}" is not available for this account`,
            code: 'INVALID_SESSION_MODEL',
          },
        },
      };
    }
    sessionModel = toSessionModelRef(requestedModel);
    sessionModelSource = 'explicit';
  } else {
    try {
      const resolved = await resolveEffectiveModel({
        userId,
        accountId,
        projectId,
        agentName,
        explicit: null,
        freeModelsOnly,
        providerSecretPools,
        ...scope,
      });
      // A child session (another session called create) whose agent pins no
      // model runs on the model its parent's turn runs, not the project
      // default: a hand-off from a chat on model A must not quietly switch to
      // model B. The parent's box sends it as `kortix.parent_model`. An agent's
      // own pin still wins, and an unservable parent model falls through.
      const parentModel = input.callerSessionId && resolved.source !== 'agent' ? parentTurnModel(body.runtime_context) : null;
      if (
        parentModel &&
        (await isModelServableForAccount({ userId, accountId, projectId, freeModelsOnly, model: parentModel, providerSecretPools, ...scope }))
      ) {
        sessionModel = toSessionModelRef(parentModel);
        sessionModelSource = 'explicit';
        return { providerSecretPools, sessionModel, sessionModelSource };
      }
      // An account without managed models gets no platform default: it runs
      // its own connected model (already in `resolved`) or none.
      const concreteModel = resolved.model ?? (freeModelsOnly ? null : platformDefaultModelId() || null);
      if (concreteModel) {
        sessionModel = toSessionModelRef(concreteModel);
        sessionModelSource = resolved.model ? resolved.source : 'platform';
      } else {
        // No default: the box would boot with no model, and pi does not start
        // without one. The web names the person's pick only on the first prompt.
        const picked = firstPromptModelRef(body.pending_prompt);
        if (picked && (await isModelServableForAccount({ userId, accountId, projectId, freeModelsOnly, model: picked, providerSecretPools, ...scope }))) {
          sessionModel = toSessionModelRef(picked);
          sessionModelSource = 'explicit';
        } else if (await projectHasNoServableModel({ projectId, accountId, userId, personalUserId: scope.personalUserId })) {
          // No KORTIX_MODEL and an empty catalog is exactly the box that never
          // boots ("pi harness has no model", harness/pi/model.ts). Refuse
          // before a sandbox, a billing hold or a row exists. A non-empty
          // catalog is fine: pi selects its first model.
          return { error: { status: 409, body: noModelAvailableBody(freeModelsOnly) } };
        }
      }
    } catch (error) {
      console.error('[projects] Failed to resolve the session default model:', error);
      return {
        error: {
          status: 503,
          body: {
            error: 'The session default model could not be resolved',
            code: 'SESSION_MODEL_RESOLUTION_FAILED',
          },
        },
      };
    }
  }
  return { providerSecretPools, sessionModel, sessionModelSource };
}

/** Every explicitly bound connector must be granted to the agent and resolve to a usable connection. */
async function validateSessionConnectorsForAgent(params: {
  input: CreateProjectSessionInput;
  accountId: string;
  projectId: string;
  agentName: string;
  loadedAgents: LoadedProjectAgents;
  parsedConnectorBindings: ParsedSessionConnectorBindings;
  visibility: SessionSharing['visibility'];
}): Promise<SessionCreateStep<{ validatedConnectorBindings: { ok: true; bindings: ValidatedSessionConnectorBindings } }>> {
  const { input, accountId, projectId, agentName, loadedAgents, parsedConnectorBindings, visibility } = params;
  const { userId } = input;
  // Every connector this session binds explicitly must be granted to the
  // session's agent, except the connector of the channel that creates it (an
  // email thread binds its inbox): an agent with `connectors: none` still
  // answers on its channel. Nothing is required any more: an unconnected
  // connector no longer refuses the create, it denies at the call with a connect link.
  const grantCheckAliases = new Set<string>(
    parsedConnectorBindings.bindings ? Object.keys(parsedConnectorBindings.bindings) : [],
  );
  let loadedAgentGrant: ReturnType<typeof grantFromLoadedAgents> | undefined;
  if (grantCheckAliases.size > 0) {
    loadedAgentGrant = grantFromLoadedAgents(agentName, loadedAgents);
    for (const alias of grantCheckAliases) {
      if (
        !agentMayUseConnector(loadedAgentGrant, canonicalConnectorAlias(alias)) &&
        !(await isSessionChannelConnector(projectId, alias, input.metadata?.source))
      ) {
        return {
          error: {
            status: 403,
            body: {
              error: `Agent "${agentName}" is not granted connector "${alias}"`,
              code: 'CONNECTOR_NOT_ASSIGNED',
            },
          },
        };
      }
    }
  }
  const validatedConnectorBindings = await validateSessionConnectorBindings({
    accountId,
    projectId,
    actingUserId: userId,
    actingPrincipalIsServiceAccount: input.requestingPrincipalType === 'service_account',
    mayManageSystemConnections: input.mayManageSystemConnections ?? false,
    bindings: parsedConnectorBindings.bindings,
  });
  if (!validatedConnectorBindings.ok) {
    return {
      error: {
        status: validatedConnectorBindings.code === 'CONNECTOR_CONNECTION_NOT_FOUND' ? 404 : 409,
        body: {
          error: validatedConnectorBindings.error,
          code: validatedConnectorBindings.code,
        },
      },
    };
  }
  if (
    visibility !== 'private' &&
    sessionConnectorBindingsRequirePrivateVisibility(validatedConnectorBindings.bindings)
  ) {
    return {
      error: {
        status: 409,
        body: {
          error: 'Sessions using a personal connection must remain private',
          code: 'PERSONAL_CONNECTOR_CONNECTION_REQUIRES_PRIVATE_SESSION',
        },
      },
    };
  }
  return { validatedConnectorBindings };
}

/** Pick the sandbox template slug and the sandbox provider for the session. */
async function resolveSessionSandboxPlacement(params: {
  project: ProjectRow;
  body: Record<string, unknown>;
  agentName: string;
  loadedAgents: LoadedProjectAgents;
  platformMetaAgent: boolean;
}): Promise<
  SessionCreateStep<{
    sandboxSlug: string;
    providerLocked: boolean;
    providerName: SandboxProviderName;
    network: EnvironmentNetwork | null;
  }>
> {
  const { project, body, agentName, loadedAgents, platformMetaAgent } = params;
  // Explicit request wins. The selected agent environment is next. The
  // project default and platform default remain the final fallbacks.
  const projectDefaultSandboxSlug = normalizeString(
    (project.metadata as Record<string, unknown> | null | undefined)?.default_sandbox_slug,
  );
  const requestedSandboxSlug = normalizeString(body.sandbox_slug ?? body.sandboxSlug);
  let sandboxSlug: string;
  if (platformMetaAgent) {
    // The meta coordinator is locked to its own sandbox. An explicit request for
    // any other slug is the only failure here, so scope the catch to this branch.
    try {
      sandboxSlug = resolveMyKortixSandbox(requestedSandboxSlug);
    } catch {
      return {
        error: {
          status: 400,
          body: {
            error: `Agent "${MY_KORTIX_AGENT_NAME}" always uses sandbox "${MY_KORTIX_SANDBOX_SLUG}"`,
            code: 'META_SANDBOX_LOCKED',
          },
        },
      };
    }
  } else {
    sandboxSlug = resolveSessionSandboxSlug({
      explicit: requestedSandboxSlug,
      agent: sandboxFromLoadedAgents(agentName, loadedAgents),
      project: projectDefaultSandboxSlug,
    });
  }
  // Sandbox provider: explicit request › per-project pin (Customize → Settings) ›
  // weighted balancer. The pin lets you put ONE project on e.g. platinum regardless
  // of the global distribution weights — see resolveSessionProvider.
  const picked = resolveSessionProvider({
    requested: normalizeString(body.provider) ?? null,
    projectPin:
      normalizeString(
        (project.metadata as Record<string, unknown> | null | undefined)?.default_sandbox_provider,
      ) ?? null,
    allowed: config.ALLOWED_SANDBOX_PROVIDERS,
    isEnabled: (p) => config.isProviderEnabled(p as SandboxProviderName),
  });
  if ('badRequest' in picked) {
    return {
      error: {
        status: 400,
        body: { error: `Unknown or disabled sandbox provider: ${picked.badRequest}` },
      },
    };
  }
  // The agent's environment network. My Kortix runs on its own sandbox with open internet.
  const network = platformMetaAgent ? null : networkFromLoadedAgents(agentName, loadedAgents);
  // EU data boundary: Platinum (EU) only, locked so no failover leaves the EU.
  if (await accountDataBoundary(project.accountId)) {
    const eu = euBoundarySessionProvider(picked, (p) => config.isProviderEnabled(p as SandboxProviderName));
    if ('refused' in eu) return { error: { status: 403, body: { ...dataBoundaryRefusal('sandbox_provider') } } };
    return { sandboxSlug, providerLocked: true, providerName: eu.provider, network };
  }
  const providerLocked = sessionProviderIsLocked(picked);
  const providerName: SandboxProviderName = providerLocked
    ? (picked as { provider: string }).provider as SandboxProviderName
    : await selectProvider();
  return { sandboxSlug, providerLocked, providerName, network };
}

/** A non-default sandbox template must exist in the project before the session row does. */
async function validateSessionSandboxTemplate(params: {
  project: ProjectRow;
  projectId: string;
  platformMetaAgent: boolean;
  sandboxSlug: string;
}): Promise<{ error: SessionCreateError } | null> {
  const { project, projectId, platformMetaAgent, sandboxSlug } = params;
  if (
    !platformMetaAgent &&
    sandboxSlug &&
    sandboxSlug !== DEFAULT_SANDBOX_SLUG
  ) {
    try {
      await resolveTemplate(
        {
          projectId,
          repoUrl: project.repoUrl,
          defaultBranch: project.defaultBranch,
          manifestPath: project.manifestPath,
          gitAuthToken: null,
        },
        sandboxSlug,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        error: {
          status: 400,
          body: { error: message, code: 'UNKNOWN_SANDBOX_TEMPLATE' },
        },
      };
    }
  }
  return null;
}

/** Billing admission for the project's owning account; a refusal answers 402. */
async function checkSessionBillingAdmission(accountId: string): Promise<{ error: SessionCreateError } | null> {
  const billingCheck = await checkBillingAdmission(accountId);
  if (!billingCheck.ok) {
    return {
      error: {
        status: 402,
        body: {
          error: billingCheck.message,
          message: billingCheck.message,
          code: billingCheck.reason,
          balance: billingCheck.balance,
          // Lets the client tell a genuinely-free/no-plan account ("subscribe")
          // from a paying Team account whose wallet ran dry ("top up") instead
          // of pitching the Free plan to a Team account. See web error-handler.
          has_subscription: billingCheck.hasSubscription,
          // The unambiguous state — the one field a client should branch on.
          billing_state: billingCheck.billingState,
          // The account that actually needs the upgrade — the project's owning
          // (team) account, NOT the caller's primary account. The upgrade dialog
          // scopes itself to this so a non-billing member sees the *team's*
          // billing state (and a gated CTA), not their own personal account.
          account_id: accountId,
        },
      },
    };
  }
  return null;
}

/** The session id, the first-turn authority, and the durable first prompt. */
function resolveSessionIdentity(params: {
  input: CreateProjectSessionInput;
  projectId: string;
  accountId: string;
}): SessionCreateStep<{
  sessionId: string;
  initialPrompt: string | null;
  initialContext: string | null;
  initialTurn: ReturnType<typeof prepareInitialSandboxTurn> | null;
  pendingPromptConversion: PendingPromptConversion | null;
}> {
  const { input, projectId, accountId } = params;
  const { userId, body } = input;
  const requestedSessionId = normalizeString(body.session_id ?? body.sessionId);
  if (requestedSessionId && !isUuid(requestedSessionId)) {
    return { error: { status: 400, body: { error: 'Invalid session id' } } };
  }
  const sessionId = requestedSessionId ?? randomUUID();

  const initialPrompt = normalizeString(body.initial_prompt ?? body.initialPrompt);
  // Harness context riding beside the prompt (see `initial_context` in the
  // create contract). Bounded here because the create route validates the
  // body ad hoc, not through the contract schema.
  const initialContext = normalizeString(body.initial_context ?? body.initialContext);
  if (initialContext && initialContext.length > SESSION_INITIAL_CONTEXT_MAX_CHARS) {
    return {
      error: {
        status: 400,
        body: { error: `initial_context must be at most ${SESSION_INITIAL_CONTEXT_MAX_CHARS} characters` },
      },
    };
  }
  const initialTurn = initialPrompt ? prepareInitialSandboxTurn() : null;
  const pendingPrompt =
    body.pending_prompt &&
    typeof body.pending_prompt === 'object' &&
    !Array.isArray(body.pending_prompt) &&
    typeof (body.pending_prompt as Record<string, unknown>).text === 'string'
      ? (body.pending_prompt as Record<string, unknown>)
      : null;
  // The first prompt becomes a durable inbox row in the SAME transaction as
  // the session row — see `convertPendingPromptToInboxRow` for the contract
  // (and why stored metadata keeps only the picks).
  const pendingPromptConversion = pendingPrompt
    ? convertPendingPromptToInboxRow({
        pendingPrompt,
        projectId,
        accountId,
        sessionId,
        actorUserId: userId,
        authorSessionId: input.callerSessionId ?? null,
      })
    : null;
  if (pendingPromptConversion?.error) {
    return {
      error: {
        status: 400,
        body: { error: `pending_prompt: ${pendingPromptConversion.error}` },
      },
    };
  }
  return { sessionId, initialPrompt, initialContext, initialTurn, pendingPromptConversion };
}

/** The initiator and the metadata the session row is created with. */
function buildSessionCreateMetadata(params: {
  input: CreateProjectSessionInput;
  projectId: string;
  accountId: string;
  sessionId: string;
  origin: SessionOrigin;
  agentName: string;
  visibility: SessionSharing['visibility'];
  providerName: SandboxProviderName;
  validatedConnectorBindings: { bindings: ValidatedSessionConnectorBindings };
  secretsAllowlist: string[] | null;
  initialPrompt: string | null;
  initialContext: string | null;
  pendingPromptConversion: PendingPromptConversion | null;
  sessionModel: string | null;
  sessionModelSource: ModelSource | null;
  parentSession: ParentSession;
  repositoryAccess: boolean;
  sandboxSlug: string;
  /** Filed into a space: the first prompt is stored for the channel timeline. */
  filed: boolean;
  /** {@link SESSION_CONFIG_VERSION_KEY}: null for a session git serves. */
  configVersion: string | null;
  workspaceVolume: WorkspaceVolume | null;
}) {
  const {
    input,
    projectId,
    accountId,
    sessionId,
    origin,
    agentName,
    visibility,
    providerName,
    validatedConnectorBindings,
    secretsAllowlist,
    initialPrompt,
    initialContext,
    pendingPromptConversion,
    sessionModel,
    sessionModelSource,
    parentSession,
    repositoryAccess,
    sandboxSlug,
    filed,
    workspaceVolume,
  } = params;
  const { project, userId, body } = input;
  // A name supplied at create is an EXPLICIT, user-chosen name — the same thing
  // `PATCH /sessions/:id` writes when the user renames. It belongs in
  // `metadata.custom_name`, NOT `metadata.name`: `name` is the auto-title slot
  // the first prompt fills, and it is the WEAKEST link in the display chain
  // (`custom_name ?? runtimeTitle ?? name`). Writing it there let the runtime's
  // own auto-title (`runtimeTitle` from the runtime snapshot, and the client
  // mirror that copies it) displace the name the user chose, seconds after the
  // first prompt. `custom_name` is the single authoritative key every reader
  // (`serializeSession`, `getSessionDisplayTitle`, `patchKortixSessionTitleMirrors`)
  // and both title-writer gates (`needsTitle`, the `persistTitle` CAS) already
  // respect, so a session born named is never auto-titled.
  const sessionName = normalizeString(body.name);
  // An explicit `title_source` means the baked prompt is a rendered envelope
  // (Slack/Teams/Telegram turn instructions + workspace/channel ids) and these
  // are the user's actual words. Store it so a LATER fallback hook — which only
  // ever sees the envelope — titles from the same clean text the create hook
  // would have used, instead of leaking the scaffolding into a project-visible
  // title when this create-time attempt fails.
  const explicitTitleSource = normalizeString(body.title_source ?? body.titleSource);
  const invocationSource =
    typeof (input.metadata as Record<string, unknown> | undefined)?.source === 'string'
      ? ((input.metadata as Record<string, unknown>).source as string)
      : null;
  const auditAttribution = sessionCreatedAuditAttribution({
    accountId,
    projectId,
    sessionId,
    actorUserId: userId,
    requestingPrincipalType: input.requestingPrincipalType,
    inSession: input.inSession,
    origin,
    invocationSource,
    callerSessionId: input.callerSessionId,
    agentName,
    visibility,
    sandboxProvider: providerName,
    connectorBindingCount: validatedConnectorBindings.bindings.length,
    secretAllowlistCount: secretsAllowlist?.length ?? 0,
  });
  // The surface the create came through. The route stamps every HTTP create
  // `ui`; a spawn from another session's credential is an `agent`. Derived from
  // the authenticated credential, never a client header. Informational only:
  // no policy reads these values (origin keys on `trigger:`/`system:` and channels).
  const sessionSource =
    HUMAN_SESSION_SURFACES.has(invocationSource as SessionInvocationSource) && input.callerSessionId ? 'agent' : invocationSource;
  const initiator: SessionInitiator =
    parentSession?.initiator ??
    resolveRootSessionInitiator({
      source: invocationSource,
      triggerSlug: normalizeString((input.metadata as Record<string, unknown> | undefined)?.trigger_slug),
      userId,
      requestingPrincipalType: input.requestingPrincipalType,
      channelSenderIsLinked:
        invocationSource === 'slack'
          ? config.SLACK_REQUIRE_USER_IDENTITY !== false
          : invocationSource === 'teams'
            ? config.TEAMS_REQUIRE_USER_IDENTITY !== false
            : false,
    });
  const requestMetadata = normalizeJsonObject(body.metadata);
  // The user's words: the clean title source of an envelope, else the prompt.
  const firstPrompt = filed
    ? (explicitTitleSource ??
      normalizeString((body.pending_prompt as Record<string, unknown> | undefined)?.text) ??
      initialPrompt)
    : null;
  const metadata = {
    ...requestMetadata,
    ...(sessionName ? { custom_name: sessionName } : {}),
    ...(firstPrompt ? { first_prompt: firstPrompt.slice(0, FIRST_PROMPT_MAX_CHARS) } : {}),
    ...(initialPrompt ? { initial_prompt: initialPrompt } : {}),
    // Harness context beside the prompt; server-read by the initial-turn claim.
    ...(initialContext ? { initial_context: initialContext } : {}),
    // Picks only — the prompt itself is a durable inbox row (see below), and a
    // pre-deploy web bundle replays `pending_prompt.text` client-side, so
    // storing the text would double-send it.
    ...(pendingPromptConversion ? { pending_prompt: pendingPromptConversion.metadataPicks } : {}),
    ...(explicitTitleSource
      ? { title_source: explicitTitleSource.slice(0, TITLE_SOURCE_MAX_CHARS) }
      : {}),
    ...(sessionModel ? { model: sessionModel } : {}),
    ...(sessionModelSource ? { model_source: sessionModelSource } : {}),
    ...(input.metadata ?? {}),
    // Persist the coordinator→worker link. The sidebar badges child sessions
    // with it, and the turn-end deadline shortener stops child sandboxes on a
    // tight grace so finished workers don't idle at full compute.
    ...(input.callerSessionId ? { spawned_by_session: input.callerSessionId } : {}),
    ...(sessionSource && sessionSource !== invocationSource ? { source: sessionSource } : {}),
    repository_access: repositoryAccess,
    repository_generation: repositoryGeneration(project.metadata as Record<string, unknown>),
    // Rollback compatibility: older API replicas must also enforce this restriction.
    workspace_mode: repositoryAccess ? 'branch' : 'runtime',
    sandbox_slug: sandboxSlug,
    // The session's /workspace volume: every box of the session mounts it (platform/services/workspace-volume.ts).
    ...(workspaceVolume ? { [WORKSPACE_VOLUME_SESSION_KEY]: workspaceVolume } : {}),
    audit_v2: {
      actor_type: auditAttribution.actorType,
      authoritative_source: auditAttribution.authoritativeSource,
      initiator_actor_type: auditAttribution.initiatorActorType,
      initiator_actor_id: auditAttribution.initiatorActorId,
      delegation_depth: auditAttribution.delegationDepth,
    },
    // Last, so a caller's own `metadata.config_version` never stands: only a
    // session on a workspace served from its config volume carries the key
    // (undefined is dropped when the row is written).
    [SESSION_CONFIG_VERSION_KEY]: params.configVersion ?? undefined,
  };
  return { initiator, metadata };
}

/** Session row, create-command link, key pools, context, first prompt, bindings and grants: one transaction. */
async function insertSessionAndBindings(
  params: {
    input: CreateProjectSessionInput;
    sessionId: string;
    accountId: string;
    projectId: string;
    baseRef: string;
    providerName: SandboxProviderName;
    agentName: string;
    visibility: SessionSharing['visibility'];
    origin: SessionOrigin;
    parentSession: ParentSession;
    initiator: SessionInitiator;
    secretsAllowlist: string[] | null;
    connectorBindingsConfigured: boolean;
    inheritUnbound: boolean;
    metadata: SessionCreateMetadata;
    providerSecretPools: Record<string, string[]> | undefined;
    pendingPromptConversion: PendingPromptConversion | null;
    inheritedGrants: SecretGrant[];
    spaceId: string | null;
    groupId: string | null;
    /** A person's allow of this colleague's access, used once here (colleague-access.ts). */
    colleagueAccessAllowId: string | null;
  },
  runtimeContext: SessionRuntimeContextValue,
  connectorBindings: ValidatedSessionConnectorBindings,
): Promise<ProjectSessionRow> {
  const {
    input,
    sessionId,
    accountId,
    projectId,
    baseRef,
    providerName,
    agentName,
    visibility,
    origin,
    parentSession,
    initiator,
    secretsAllowlist,
    connectorBindingsConfigured,
    inheritUnbound,
    metadata,
    providerSecretPools,
    pendingPromptConversion,
    inheritedGrants,
    spaceId,
    groupId,
    colleagueAccessAllowId,
  } = params;
  const { userId, body } = input;
  const created = await db.transaction(async (tx) => {
    const [row] = await tx
    .insert(projectSessions)
    .values({
      sessionId,
      accountId,
      projectId,
      branchName: sessionId,
      baseRef,
      sandboxProvider: providerName,
      sandboxId: sessionId,
      // Do not set runtimeSessionId during wrapper-session creation.
      // Runtime root discovery persists it only after the runtime creates its root.
      agentName,
      status: 'provisioning',
      // Sessions are private to their creator by default; share via the
      // session-header control (visibility = project | restricted).
      createdBy: userId,
      visibility,
      origin,
      parentSessionId: parentSession?.sessionId ?? SessionCreateInputSchema.shape.parent_session_id.parse(body.parent_session_id) ?? null,
      spaceId,
      groupId,
      initiatorType: initiator.type,
      initiatorId: initiator.id,
      secretsAllowlist,
      labels: SessionCreateInputSchema.shape.labels.parse(body.labels) ?? [],
      connectorBindingsConfigured,
      connectorBindingsInheritUnbound: inheritUnbound,
      metadata: typeof body.fork_from_session_id === 'string'
        ? { ...metadata, forkedFromSessionId: body.fork_from_session_id }
        : metadata,
      updatedAt: new Date(),
    })
    .returning();
  if (!row) throw new Error('Session insert returned no row');
  if (typeof body.fork_from_session_id === 'string') {
    await copySessionLog(tx, { sourceId: body.fork_from_session_id, sessionId, projectId, accountId });
  }
  if (input.createCommandId) {
    // Same transaction as the session row: a create command whose worker
    // dies after this commit is reclaimed WITH its session id, and
    // executeQueuedCreate returns this session instead of provisioning a
    // second one.
    await tx
      .update(sessionLifecycleCommands)
      .set({ sessionId, updatedAt: new Date() })
      .where(
        and(
          eq(sessionLifecycleCommands.commandId, input.createCommandId),
          eq(sessionLifecycleCommands.commandType, 'create_session'),
          isNull(sessionLifecycleCommands.sessionId),
        ),
      );
  }
  if (providerSecretPools && Object.keys(providerSecretPools).length > 0) {
    await tx.insert(sessionProviderSecretPools).values(
      Object.entries(providerSecretPools).map(([providerId, secretIds]) => ({ sessionId, providerId, secretIds })),
    );
  }
  if (runtimeContext !== undefined) {
      await tx
        .insert(projectSessionRuntimeContexts)
        .values({
          sessionId,
           context: runtimeContext,
           byteSize: new TextEncoder().encode(JSON.stringify(runtimeContext))
            .byteLength,
        })
        .returning({ sessionId: projectSessionRuntimeContexts.sessionId });
  }
    if (pendingPromptConversion?.rowValues) {
      // Same transaction as the session row: either the session exists WITH
      // its first prompt durable, or neither does. No conflict handling —
      // `sessionId` is fresh here, so the idempotency key cannot collide
      // without the projectSessions PK colliding first.
      const insertPrompt = tx
        .insert(sessionLifecycleCommands)
        .values(pendingPromptConversion.rowValues);
      // Only a handle prompt reads its payload back, for binding. A legacy
      // prompt can carry up to 12 MiB of data-URL parts it never needs again.
      if ((pendingPromptConversion.rowValues.payload.parts as Array<{ attachment_id?: string }> | undefined)?.some((part) => part.attachment_id)) {
        const [promptCommand] = await insertPrompt.returning({
          commandId: sessionLifecycleCommands.commandId,
          accountId: sessionLifecycleCommands.accountId,
          projectId: sessionLifecycleCommands.projectId,
          actorUserId: sessionLifecycleCommands.actorUserId,
          payload: sessionLifecycleCommands.payload,
        });
        if (promptCommand) {
          const { bindPromptAttachments } = await import('../prompt-attachments');
          await bindPromptAttachments(tx, promptCommand, input.attachmentSourceCommandId);
        }
      } else {
        await insertPrompt.returning({ commandId: sessionLifecycleCommands.commandId });
      }
    }
    if (connectorBindings.length > 0) {
      await tx
        .insert(projectSessionConnectorBindings)
        .values(
           connectorBindings.map((binding) => ({
            sessionId,
            accountId,
            projectId,
            connectorAlias: binding.alias,
            connectorId: binding.connectorId,
            connectionId: binding.connectionId,
            source: 'request' as const,
            createdBy: userId,
          })),
        )
        .returning({ sessionId: projectSessionConnectorBindings.sessionId });
    }
    if (inheritedGrants.length > 0) {
      await tx.insert(projectSessionGrants).values(
        inheritedGrants.map((g) => ({
          sessionId,
          principalType: g.principalType,
          principalId: g.principalId,
        })),
      );
    }
    // The allow and the colleague land together: a failed create leaves it unused, a second start cannot reuse it.
    if (colleagueAccessAllowId) {
      const used = await consumeColleagueAccessAllow(tx, { id: colleagueAccessAllowId, colleagueSessionId: sessionId });
      if (!used) {
        throw new HTTPException(409, {
          message: 'Another start used this access approval first. Start the colleague again; the person is asked again.',
        });
      }
    }
    return row;
  });
  // In the workspace event log when a trigger listens to it, caused by the event that started it.
  const createdMetadata = (created.metadata ?? {}) as Record<string, unknown>;
  await produceIfWanted(
    projectId,
    sessionCreatedEvent({
      sessionId,
      agent: created.agentName,
      source: created.origin,
      createdBy: created.createdBy,
      audience: sessionAudience(created),
      causedBy: typeof createdMetadata.caused_by_event_id === 'string' ? createdMetadata.caused_by_event_id : null,
      trigger: typeof createdMetadata.trigger_slug === 'string' ? createdMetadata.trigger_slug : null,
    }),
  );
  return created;
}

/** Merge telemetry into the new session's metadata. */
async function mergeCreatedSessionMetadata(sessionId: string, extra: Record<string, unknown>): Promise<void> {
  await db
    .update(projectSessions)
    .set({
      metadata: projectSessionMetadataMerge(extra),
      updatedAt: new Date(),
    })
    .where(eq(projectSessions.sessionId, sessionId));
}

/** Build the env and kick off provisionSessionSandbox() for a new session row. */
async function provisionCreatedSession(params: {
  input: CreateProjectSessionInput;
  sessionId: string;
  projectId: string;
  accountId: string;
  baseRef: string;
  agentName: string;
  sessionModel: string | null;
  platformMetaAgent: boolean;
  repositoryAccess: boolean;
  providerName: SandboxProviderName;
  providerLocked: boolean;
  initialTurn: ReturnType<typeof prepareInitialSandboxTurn> | null;
  sandboxSlug: string;
  network: EnvironmentNetwork | null;
  /** {@link SESSION_CONFIG_VERSION_KEY}: the compile's pin. Null: the compile reads `baseRef`. */
  configVersion: string | null;
}): Promise<void> {
  const {
    input,
    sessionId,
    projectId,
    accountId,
    baseRef,
    agentName,
    sessionModel,
    platformMetaAgent,
    repositoryAccess,
    providerName,
    providerLocked,
    initialTurn,
    sandboxSlug,
    network,
    configVersion,
  } = params;
  const { project, userId, body } = input;
  const tl = new ProvisionTimeline(sessionId, 'session-create');
  try {
    // Resolve git auth and user env concurrently. Git auth is needed for
    // background freshness checks, but a session can boot from an existing
    // ready snapshot without waiting for it.
    const projectWithGitAuthPromise = withProjectGitAuth(project).then((gitProject) => {
      tl.mark('git-auth');
      return gitProject;
    });
    const envPromise = buildSessionSandboxEnvVars({
      accountId,
      projectId,
      sessionId,
      userId,
      repoUrl: project.repoUrl,
      baseRef,
      agentName,
      sessionModel,
      platformMetaAgent,
      defaultBranch: project.defaultBranch,
      manifestPath: project.manifestPath,
      projectMetadata: project.metadata,
      configPin: configVersion,
      repositoryAccess,
    })
      .then((envVars) => {
        tl.mark('env-vars');
        return envVars;
      });

    // No session branch is pushed to origin here. The box creates it locally
    // from the base checkout and publishes it with the session's first push
    // (`git push origin HEAD:refs/heads/<session>`) or change request. The
    // push at create made one origin branch per session (the company repo
    // held ~20,900, 2026-10-30) and dropped the project's git mirror proofs
    // on every create.

    // Not awaited here: provisioning reads it only when it builds the provider
    // input, so the env build overlaps the image check and the token mint.
    const extraEnvVars = envPromise.then((env) => {
      return mergeSessionSandboxEnv(env, input.extraEnvVars);
    });
    // KRTX-2064: extraEnvVars is the end of the env-build chain and the only
    // link that can sit unconsumed — if anything throws between here and
    // provisionSessionSandbox attaching its own catch, a later env-build
    // failure (fail-closed secret grant on a git auth error) would surface as
    // an unhandled rejection, which on Bun is process-fatal. The real error is
    // still owned by the provisioner's catch and the catch below; this only
    // detaches the no-consumer case (same pattern as the guard inside
    // provisionSessionSandbox).
    extraEnvVars.catch(() => undefined);

    const provisionPromise = provisionSessionSandbox({
      sandboxId: sessionId,
      accountId,
      projectId,
      userId,
      agentName,
      allowProjectImage: projectImageAllowedForSession(agentName, repositoryAccess),
      provider: providerName,
      providerLocked,
      metadata: {
        session_id: sessionId,
        project_id: projectId,
        ...(input.metadata ?? {}),
      },
      initialTurn,
      extraEnvVars,
      projectMetadata: project.metadata,
      gitProject: {
        projectId,
        repoUrl: project.repoUrl,
        defaultBranch: project.defaultBranch,
        manifestPath: project.manifestPath,
        gitAuthToken: null,
        // The config store decides the `config_volume` flag from it with no query.
        metadata: project.metadata,
      },
      resolveGitProject: async () => projectWithGitAuthPromise,
      baseRef,
      sandboxSlug,
      network,
    });

    // provisionSessionSandbox returns once its row is inserted; provider
    // create and remote branch push both continue in detached background work.
    await provisionPromise;
    tl.mark('kicked');
    const sessionStartTimeline = tl.log();
    // Fire-and-forget: the timeline write is pure telemetry. Awaiting it
    // here used to add ~30-80ms of DB round-trip to every session start.
    void mergeCreatedSessionMetadata(sessionId, { session_start_timeline: sessionStartTimeline }).catch(() => {});
  } catch (err) {
    const message = (err as Error)?.message || 'Sandbox provisioning failed';
    console.error(`[projects] Failed to kick off sandbox for session ${sessionId}:`, err);
    try {
      // Merge, never re-write the create-time snapshot: by the time
      // provisioning fails the row may already carry a generated title
      // or the start timeline. A session deleted meanwhile
      // keeps its tombstone.
      await transitionSession('fail', sessionId, {
        error: message,
        metadata: { provisioning_error: message },
      });
    } catch (markErr) {
      console.error(`[projects] Failed to mark session ${sessionId} failed:`, markErr);
    }
    // Surface the failure to the originating channel (Slack) so the thread
    // doesn't sit on a ⏳ until the 30-min GC. No-op for non-channel sessions.
    notifySessionProvisioningFailed(sessionId, message);
  }
}

/**
 * The `source` of a create's product events: the client the request named
 * (`desktop` included), else the invocation source in the analytics names
 * (the web app's `ui` is `web`).
 */
function createEventSource(analyticsSource: AnalyticsSource | undefined, invocationSource: unknown): string | null {
  if (analyticsSource) return analyticsSource;
  if (invocationSource === 'ui') return 'web';
  return typeof invocationSource === 'string' ? invocationSource : null;
}

/**
 * The /workspace volume of a fork's source session, or null (no fork, a source
 * without one, or one outside this project and account: `copySessionLog`
 * refuses that source later in the same create).
 */
async function forkSourceWorkspaceVolume(projectId: string, accountId: string, sourceId: unknown): Promise<WorkspaceVolume | null> {
  if (typeof sourceId !== 'string' || !sourceId) return null;
  const [source] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sourceId), eq(projectSessions.projectId, projectId), eq(projectSessions.accountId, accountId)))
    .limit(1);
  if (!source || typeof source.metadata?.deletedAt === 'string') return null;
  return recordedWorkspaceVolume(sourceId, source.metadata);
}
export async function createProjectSession(rawInput: {
  attachmentSourceCommandId?: string;
  /** The `create_session` command to link the new session to, atomically. */
  createCommandId?: string;
  project: ProjectRow;
  userId: string;
  requestingPrincipalType: 'human' | 'service_account';
  body: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  extraEnvVars?: Record<string, string>;
  request?: RequestAuditContext;
  /**
   * Sessions default to private (owner-only). Automation callers (triggers,
   * Slack/Telegram channels) pass 'project' — those sessions belong to the
   * project, not to the stand-in owner they're attributed to, and would
   * otherwise be invisible to everyone but the account's first owner.
   */
  visibility?: 'private' | 'project' | 'restricted';
  /**
   * Caller's token kind (auth.ts `authType`), its apiKeyType (user | sandbox,
   * for authType==='apiKey'), and whether the token operates from inside a
   * running session (`inSession`: session-bound or agent-scoped). Combined with
   * the invocation source these derive the session ORIGIN — never trusted from
   * the body. A programmatic customer credential (service_account, pat, or a
   * 'user' apiKey) that is NOT in-session resolves to 'backend' and may set
   * backend-only override fields. See session-origin.ts.
   */
  authType?: string | null;
  apiKeyType?: string | null;
  inSession?: boolean | null;
  /** The caller's own session when the credential is session-bound (the
   *  connector PAT injected into a sandbox). Used only to stop meta→meta
   *  recursion — a meta coordinator must spawn project agents, not itself. */
  callerSessionId?: string | null;
  parentActor?: Actor;
  /** The request-time capability verdict for operator-managed (non-member)
   * connections. Personal connections ignore this and remain owner-only. */
  mayManageSystemConnections?: boolean;
  /** The client that asked, for the product events (`CreateSessionCommand.analyticsSource`). */
  analyticsSource?: AnalyticsSource;
  /** `CreateSessionCommand.botChatId`: set only by `ensureBotChat`. Never read from a request body. */
  botChatId?: string | null;
}): Promise<{
  row?: ProjectSessionRow;
  error?: SessionCreateError;
  pendingPromptIdempotencyKey?: string | null;
}> {
  // Only the platform names a Bot chat (`kortix_bot`): a caller's `bot_id` and `source: bot` are dropped
  // here, before any step reads the metadata or the body.
  const marks = botSessionCreateMarks(rawInput);
  let input = { ...rawInput, body: marks.body, metadata: marks.metadata };
  const { project, userId, body } = input;
  const projectId = project.projectId;
  const accountId = project.accountId;
  if (!input.callerSessionId && body.parent_session_id !== undefined) {
    const parentId = SessionCreateInputSchema.shape.parent_session_id.safeParse(body.parent_session_id);
    if (!parentId.success || !parentId.data) return { error: { status: 400, body: { error: 'Invalid parent session' } } };
    const parent = await loadVisibleSession({ row: project, userId, actor: input.parentActor }, parentId.data, null, null);
    if (!parent || sessionIsTombstoned(parent.row)) return { error: { status: 404, body: { error: 'Not found' } } };
  }
  // A session starting its own child: the cap on children per window (child-session-limit.ts), before any side effect.
  if (input.callerSessionId) {
    const limited = await childSessionLimitRefusal(input.callerSessionId, projectId);
    if (limited) return { error: limited };
  }

  // The id first: a /workspace-volume session starts opening its volume now,
  // so the open runs alongside the checks below instead of before the box create.
  const identity = resolveSessionIdentity({ input, projectId, accountId });
  if (identity.error) return { error: identity.error };
  // Where the session's boxes run: the project's Files' region, else its
  // `us_region` flag. The /workspace volume opens there, so no box ever has to
  // mount volumes of two regions.
  // EU data boundary: Files outside the EU refuse here, before the session row.
  let sandboxRegion: Awaited<ReturnType<typeof resolveSessionPlacement>>;
  try {
    sandboxRegion = await resolveSessionPlacement(projectId, project.metadata);
  } catch (err) {
    if (err instanceof DataBoundaryError) return { error: { status: err.status, body: { ...err.body } } };
    throw err;
  }
  const workspaceVolume = startWorkspaceVolume({
    sessionId: identity.sessionId,
    location: sandboxRegion.location,
    // Flag `platinum_cache`: the volume starts as the project's newest saved workspace.
    cacheNamespace: resolveFeatureFlag(project.metadata, 'platinum_cache') ? workspaceCacheNamespace(projectId) : undefined,
    // A fork's /workspace starts as a copy of its source's.
    forkFrom: await forkSourceWorkspaceVolume(projectId, accountId, body.fork_from_session_id),
  });
  const requestedSpace = await resolveRequestedSessionSpace(input);
  if (requestedSpace.error) return { error: requestedSpace.error };
  const requestedGroup = await resolveRequestedSessionGroup(input);
  if (requestedGroup.error) return { error: requestedGroup.error };
  // A session of a private Space, or a child of a session in one, is private to its owner
  // (`SPACE_SESSION_PRIVATE`): with no sharing asked for it is made private; one asked or implied (a channel thread) beyond private is refused.
  const spaceRule = privateSpaceCreateSharing(!!requestedGroup.privateGroup, input.visibility ?? requestedSpace.visibility ?? null);
  if (spaceRule === 'refuse') return { error: { status: 409, body: SPACE_SESSION_PRIVATE } };
  if (spaceRule === 'private') input = { ...input, visibility: 'private' };
  // A space decides the sharing unless the caller set it explicitly; a private one (a DM, a fork of a private session) always does.
  const { parentSession, visibility, inheritedGrants } = await resolveSessionSharing(
    requestedSpace.visibility && (input.visibility === undefined || requestedSpace.visibility === 'private')
      ? { ...input, visibility: requestedSpace.visibility }
      : input,
    accountId,
    projectId,
  );
  const parsedBody = parseSessionCreateBody(body);
  if (parsedBody.error) return { error: parsedBody.error };
  const { parsedRuntimeContext, parsedConnectorBindings } = parsedBody;
  // The `kortix.` keys are facts kortixd acts on (depth, workflow runner, hand-off digest): only the box that
  // creates its own child, with its session token, may set them.
  const reservedRefusal = reservedRuntimeContextRefusal(parsedRuntimeContext.context, input.callerSessionId);
  if (reservedRefusal) {
    return { error: { status: 400, body: { error: reservedRefusal, code: 'INVALID_SESSION_RUNTIME_CONTEXT' } } };
  }
  if (isDeprecatedProvider(normalizeString(body.provider))) {
    return { error: { status: 400, body: { error: DEPRECATED_PROVIDER_ERROR, code: DEPRECATED_PROVIDER_CODE } } };
  }

  // `inherit_unbound` is a benign binding modifier: when this session binds any
  // connector, unbound aliases keep resolving to the PROJECT DEFAULT instead of
  // failing closed. It can only ever inherit the project default (never another
  // owner's connection), so unlike secrets it is NOT origin-gated.
  //
  // An ABSENT `inherit_unbound` defaults to `true`. A session that binds SOME
  // connectors keeps the project-default fallback for the rest unless the caller
  // EXPLICITLY opts into fail-closed with `inherit_unbound: false` (the
  // composer's "I picked these specific connections, turn the others off"
  // signal). Defaulting absent→true matches the re-scope path (routes/session-scope.ts), which
  // deliberately never flips this flag on a scope save. Before this, a caller
  // sending `connector_bindings: {...}` without `inherit_unbound` left it
  // `false`, hiding EVERY unbound connector from `kortix connectors ls`
  // / `kortix connectors call` — the whole catalog went empty.
  let inheritUnbound = body.inherit_unbound !== false;
  const connectorBindingsConfigured = body.connector_bindings !== undefined;

  // Origin is a POLICY CLASS derived from the caller's token kind (authType)
  // + invocation source (metadata.source), NEVER the body. It gates which
  // override fields the caller may set.
  const origin = inheritParentOrigin(
    resolveSessionOrigin({
      authType: input.authType,
      apiKeyType: input.apiKeyType,
      inSession: input.inSession,
      source: (input.metadata as Record<string, unknown> | undefined)?.source as string | undefined,
    }),
    parentSession?.origin,
  );
  const secretsCheck = await validateSessionSecretsAllowlist({ body, origin, projectId, userId });
  if (secretsCheck.error) return { error: secretsCheck.error };
  const { secretsAllowlist } = secretsCheck;

  const baseRef = normalizeString(body.base_ref ?? body.baseRef) ?? project.defaultBranch;
  const channelAgents = await channelDefaultAgents(input, projectId, requestedSpace.spaceId);
  const agent = await resolveSessionAgent({ input, projectId, channelAgents });
  if (agent.error) return { error: agent.error };
  const { loadedAgents, projectDefaultAgent, agentName, platformMetaAgent, repositoryAccess, configVersion } = agent;
  const colleagueAccessCheck = await checkColleagueAccessForCreate({ input, projectId, colleague: agent.myKortixColleague });
  if (colleagueAccessCheck.error) return { error: colleagueAccessCheck.error };
  const { colleagueAccess } = colleagueAccessCheck;

  const model = await resolveSessionModel({
    input,
    accountId,
    projectId,
    agentName,
    loadedAgents,
    visibility,
    origin,
  });
  if (model.error) return { error: model.error };
  const { providerSecretPools, sessionModel, sessionModelSource } = model;

  const connectors = await validateSessionConnectorsForAgent({
    input,
    accountId,
    projectId,
    agentName,
    loadedAgents,
    parsedConnectorBindings,
    visibility,
  });
  if (connectors.error) return { error: connectors.error };
  const { validatedConnectorBindings } = connectors;
  const declaredAgentCheck = checkDeclaredSessionAgent({
    project,
    agentName,
    loadedAgents,
    platformMetaAgent,
    projectDefaultAgent,
  });
  if (declaredAgentCheck) return declaredAgentCheck;
  const placement = await resolveSessionSandboxPlacement({
    project,
    body,
    agentName,
    loadedAgents,
    platformMetaAgent,
  });
  if (placement.error) return { error: placement.error };
  let { sandboxSlug } = placement;
  const { providerLocked, providerName, network } = placement;

  const callbackUnreachable =
    sandboxCallbackUnreachableReason() ?? (await sandboxCallbackDeadTunnelReason());
  if (callbackUnreachable) {
    return {
      error: { status: 503, body: { error: callbackUnreachable, code: 'KORTIX_URL_UNREACHABLE' } },
    };
  }

  // Validate the requested sandbox template up front so the user gets a clean
  // 400 instead of an async session-failed if they typed a slug that doesn't
  // exist. The platform default is always valid.
  const templateCheck = await validateSessionSandboxTemplate({
    project,
    projectId,
    platformMetaAgent,
    sandboxSlug,
  });
  if (templateCheck) return templateCheck;

  const billingCheck = await checkSessionBillingAdmission(accountId);
  if (billingCheck) {
    // A person's create only (the same surfaces `session_created` counts).
    const createSource = (input.metadata as Record<string, unknown> | undefined)?.source;
    if (
      input.requestingPrincipalType === 'human' &&
      !input.callerSessionId &&
      (createSource === 'ui' || createSource === 'mobile' || createSource === 'cli')
    ) {
      captureProductEvent({
        userId: input.userId,
        accountId,
        event: 'billing_gate_hit',
        properties: {
          project_id: projectId,
          reason: String((billingCheck.error.body as { code?: unknown }).code ?? 'unknown'),
          where: 'session_create',
          source: createEventSource(input.analyticsSource, createSource),
        },
      });
    }
    return billingCheck;
  }

  // Last check before the row: a list that waits for a person records an ask, so nothing after it may refuse.
  const approval = await resolveColleagueAccessApproval({ input, projectId, accountId, access: colleagueAccess });
  if (approval.error) return { error: approval.error };
  const { colleagueAccessAllowId } = approval;

  if (typeof body.fork_from_session_id === 'string') {
    if (!config.SESSION_LOG_RESTORE_ENABLED || !config.SESSION_LOG_INGEST_ENABLED) {
      return { error: { status: 503, body: { error: 'Session log restore is off' } } };
    }
    // The source's journal is its complete history, checked under the journal lock during the copy.
  }

  const { sessionId, initialPrompt, initialContext, initialTurn, pendingPromptConversion } = identity;
  // No space named: the spawning session's, else `#general`.
  const spaceId = requestedSpace.filed
    ? (requestedSpace.spaceId ?? parentSession?.spaceId ?? (await ensureDefaultSpace(projectId, accountId)).spaceId)
    : null;
  const { initiator, metadata } = buildSessionCreateMetadata({
    input,
    projectId,
    accountId,
    sessionId,
    origin,
    agentName,
    visibility,
    providerName,
    validatedConnectorBindings,
    secretsAllowlist,
    initialPrompt,
    initialContext,
    pendingPromptConversion,
    sessionModel,
    sessionModelSource,
    parentSession,
    repositoryAccess,
    sandboxSlug,
    filed: requestedSpace.filed,
    configVersion,
    // Only a Platinum session box mounts it. An unrecorded open is deleted.
    workspaceVolume: providerName === 'platinum' && !isMyKortixSandboxSlug(sandboxSlug) ? workspaceVolume : null,
  });

  // The router (`chat_front`): server-side state alone makes this session a front, never the body.
  const front = startsFrontThread({
    projectMetadata: project.metadata,
    spaceId,
    platformMetaAgent,
    callerSessionId: input.callerSessionId,
    parentSessionId: body.parent_session_id,
    forkFromSessionId: body.fork_from_session_id,
    source: (input.metadata as Record<string, unknown> | undefined)?.source,
  });
  const sessionMetadata = front ? { ...metadata, [FRONT_THREAD_METADATA_KEY]: true } : metadata;
  // A space's watcher (flag `spaces_proactive`, space-watch/): only the API's own create sets this source.
  const watcher = (input.metadata as Record<string, unknown> | undefined)?.source === SPACE_WATCHER_SOURCE;
  // A thread of a person's chat with an agent (`channels`): server-side state alone marks it.
  const agentChat = !front && !watcher
    ? await startsAgentChat({
        projectMetadata: project.metadata,
        spaceId,
        agentName,
        callerSessionId: input.callerSessionId,
        parentSessionId: typeof body.parent_session_id === 'string' ? body.parent_session_id : null,
      })
    : false;
  // A person's chat with a Bot (`kortix_bot`): only `ensureBotChat` passes `botChatId`; metadata never counts.
  const botContext = !front && !watcher && marks.botChatId ? await botSessionRuntimeContext(marks.botChatId, input.userId) : null;
  // Only the platform names a session's Bot: every `kortix.bot.*` key a caller wrote is dropped,
  // a box's own child included (a child naming another Bot would mount that Bot's folder).
  const callerRuntimeContext = withoutBotContextKeys(parsedRuntimeContext.context);
  const ownRuntimeContext = front
    ? { ...callerRuntimeContext, [FRONT_THREAD_CONTEXT_KEY]: true }
    : watcher
      ? { ...callerRuntimeContext, [WATCHER_CONTEXT_KEY]: true }
      : botContext
        ? { ...callerRuntimeContext, ...botContext }
        : agentChat
          ? { ...callerRuntimeContext, [AGENT_CHAT_CONTEXT_KEY]: true }
          : callerRuntimeContext;
  // A child a Bot session starts sees every workspace skill, like the Bot chat. Only a box's own create
  // names its parent here; any other create never carries the key, even when a box wrote it itself.
  const botChildContext = !botContext && !front && !watcher && parentSession ? await botChildRuntimeContext(parentSession.sessionId) : null;
  const runtimeContext = botChildContext ? { ...ownRuntimeContext, ...botChildContext } : ownRuntimeContext;

  let sessionRow: ProjectSessionRow | null = null;
  try {
    const insert = () => insertSessionAndBindings(
      {
        input,
        sessionId,
        accountId,
        projectId,
        baseRef,
        providerName,
        agentName,
        visibility,
        origin,
        parentSession,
        initiator,
        secretsAllowlist,
        connectorBindingsConfigured,
        inheritUnbound,
        metadata: sessionMetadata,
        providerSecretPools,
        pendingPromptConversion,
        inheritedGrants,
        spaceId,
        groupId: requestedGroup.groupId,
        colleagueAccessAllowId,
      },
      runtimeContext,
      validatedConnectorBindings.bindings,
    );
    sessionRow = typeof body.fork_from_session_id === 'string'
      ? await withForkAttachmentCleanup(projectId, sessionId, insert)
      : await insert();
  } catch (error) {
    // Besides a randomUUID() collision on the PK / (project_id, branch_name)
    // unique index, `sandbox_provider` is an ENUM: a provider this env enables
    // but the target DB's type is missing fails here with 22P02, not upstream —
    // resolveSessionProvider validates against config, never against the DB.
    // (That is how prod, whose faked baseline skipped 'platinum', 500'd every
    // create on a project pinned to it.) verify-live-schema.ts now gates that drift.
    // Session, context and connection bindings are one transaction. Nothing is
    // visible and provisioning never starts when any child insert fails.
    if (error instanceof HTTPException) {
      return {
        error: { status: sessionCreateErrorStatus(error.status), body: { error: error.message } },
      };
    }
    // Never return `(error as Error).message`: postgres.js embeds the whole
    // statement and its parameters in it (see `resolveSessionInsertFailure`).
    return { error: resolveSessionInsertFailure(error) };
  }

  if (sessionRow === null) {
    return {
      error: {
        status: 500,
        body: { error: 'Session insert returned no row', retry: true },
      },
    };
  }

  setContextField('sessionId', sessionId);
  // A child the Bot started (the `agent` tool) is one of its runs (`kortix_bot`, lib/bots/runs.ts).
  // Only the server-written spawn edge counts: the parent the caller's own box
  // credential names, never a `parent_session_id` from the request body.
  if (sessionRow.parentSessionId && input.callerSessionId && sessionRow.parentSessionId === input.callerSessionId) {
    await recordBotChildRun({ sessionId, parentSessionId: sessionRow.parentSessionId, title: titleSourceForCreate(body) ?? null });
  }
  // A Bot's chat session (`ensureBotChat` only): its run is recorded before the box boots, so the box mounts `/drives/bot`.
  if (botContext && marks.botChatId) {
    const name = (input.metadata as Record<string, unknown> | undefined)?.name;
    await recordBotChatRun({ botId: marks.botChatId, sessionId, userId: input.userId, title: typeof name === 'string' ? `Chat with ${name}` : null });
  }

  // A person's session only: triggers, channels, API keys and agent spawns run
  // under a stand-in owner and would count as that owner's activity.
  if (initiator?.type === 'member' && input.requestingPrincipalType === 'human' && !input.callerSessionId) {
    const source = (input.metadata as Record<string, unknown> | undefined)?.source;
    captureProductEvent({
      userId: input.userId,
      accountId,
      event: 'session_created',
      dedupeKey: sessionId,
      properties: {
        project_id: projectId,
        session_id: sessionId,
        source: createEventSource(input.analyticsSource, source),
        with_prompt: Boolean(body.pending_prompt ?? body.initial_prompt),
      },
    });
    // The first prompt rides inside the create on the workspace home, mobile
    // and the sessions board, and never reaches the prompt POST that reports
    // every later one. Same properties as that route.
    const createPrompt = pendingPromptConversion?.rowValues ?? null;
    if (createPrompt || initialPrompt) {
      const pendingModel = (body.pending_prompt as Record<string, unknown> | undefined)?.model;
      const parts = (createPrompt?.payload as { parts?: Array<{ type?: unknown }> } | undefined)?.parts ?? [];
      captureProductEvent({
        userId: input.userId,
        accountId,
        event: 'prompt_sent',
        dedupeKey: createPrompt?.idempotencyKey ?? `prompt:${sessionId}:initial`,
        properties: {
          project_id: projectId,
          session_id: sessionId,
          model: promptModelRef(pendingModel) ?? sessionModel ?? 'default',
          attachment_count: parts.filter((part) => part.type === 'file').length,
          source: createEventSource(input.analyticsSource, source),
          at_create: true,
        },
      });
    }
  }

  // A prompt supplied at create is claimed by the session daemon. This is the
  // earliest title source. No modelHint: the row already carries `model`.
  const titleSource = titleSourceForCreate(body);
  if (titleSource) {
    void generateSessionTitleFromFirstPrompt({
      sessionId,
      projectId,
      accountId,
      userId,
      firstPromptText: titleSource,
    });
  }

  // Fire-and-forget sandbox provisioning. The dashboard polls the sandbox
  // status endpoint and shows the ConnectingScreen during the long tail.
  void provisionCreatedSession({
    input,
    sessionId,
    projectId,
    accountId,
    baseRef,
    agentName,
    sessionModel,
    platformMetaAgent,
    repositoryAccess,
    providerName,
    providerLocked,
    initialTurn,
    sandboxSlug,
    network,
    configVersion,
  });

  return {
    row: sessionRow,
    pendingPromptIdempotencyKey:
      pendingPromptConversion?.rowValues?.idempotencyKey ?? null,
  };
}
