/**
 * The public service surface of `projects/`: the names other domains import.
 *
 * A module outside `projects/` imports from `projects` (index.ts) or from this
 * file, never from a file deeper in the folder (lint: kortix-api/projects-surface).
 * This file holds no routes, so a service can import it without pulling in the
 * route registrations that index.ts loads.
 */

// The subagent notices register their delivery at import (a reaped or failed
// box tells the parent session). Every process that runs projects code loads
// this surface, the worker included, so the registration lives here instead
// of only behind the routes that also import the module.
import './subagent-notice';

// The config store seam (Config Volume Plan): the one way to read and write a
// workspace's config (kortix.yaml and what it imports). Outside projects/, read it
// through these names, never through the git readers (lint: kortix-api/git-config-read).
export {
  ConfigPathInvalidError,
  ConfigVersionInvalidError,
  // A config volume read a retry can outlast: every route answers it 503 (http-errors.ts).
  ConfigVolumeUnavailableError,
  configVolumeUnavailableBody,
  rethrowConfigVolumeUnavailable,
  configReaderAt,
  configSourceFor,
  configWriterFor,
  type ConfigGitRefresh,
  type ConfigManifestAtOptions,
  type ConfigManifestFile,
  type ConfigManifestLegacy,
  type ConfigManifestReadOptions,
  type ConfigRefReader,
  type ConfigSource,
  type ConfigStoreProject,
  type ConfigWrite,
  type ConfigWriteResult,
  type ConfigWriter,
} from './config-source';

// A config volume at one version (consumed by config-releases: the release of a volume version).
export { VOLUME_VERSION_ID } from './config-source/volume';
export { findConfigVolume, isVersionNotInVolume, readConfigFileBytes, readConfigHead, readConfigTree } from './config-volume';

// Git-proxy public API (consumed by ../git-proxy).
export {
  withProjectGitAuth,
  resolveProjectUpstream,
  authorizeGitProxy,
  RETRYABLE_GIT_AUTH_REASONS,
  type GitProxyAuth,
} from './lib/git';

// Auto-merge after a session's push, the tip a session's own accepted push
// records, and the mark a push by anyone else to a session's branch leaves
// (consumed by ../git-proxy).
export { autoMergeAfterPush } from './change-request-automerge';
export { markForeignSessionBranchPush, recordSessionBranchMove } from './lib/session-foreign-push';

// A My Kortix session's grant, with the list a person allowed a colleague (consumed by platform/services/session-sandbox).
export { myKortixSessionGrant } from './lib/colleague-access';

// A session's repository access, decided again from the current kortix.yaml (consumed by config-releases/routes).
export { refreshSessionRepositoryAccess } from './lib/session-repository-access';

// A session's stored repository access, as the Git proxy reads it (consumed by drives/project-folder).
export { repositoryAccessFromSessionMetadata } from './lib/session-sandbox-metadata';

// The change request routes' base and self-merge rules (consumed by drives/project-folder).
export { refusesSelfMerge, resolveChangeRequestBase } from './change-request-policy';

// Idle sessions off a fallback model (consumed by worker/jobs/session-model-fallback).
export { revertIdleSessionFallbacks } from './lib/session-model-fallback-revert';

// Chat (`chat`): a thread's board of the chat's other threads (consumed by the turn-start path).
export { chatThreadBoardTurn } from './lib/chat-threads';
export { sessionWhereTurn } from './lib/session-where';
// The phone channel binds a conversation's session to its number's account.
export { ensureChannelAccountSessionBinding } from './lib/session-connector-bindings';
export { messageAddressesOnlyPeople, notifyMessageMentions } from './lib/space-posts';
export { runSpaceWatcherTick } from './lib/space-watch/wake';
export { runSpaceMemoryTick } from './lib/space-memory-update/service';
export { runGoalReconcilerTick } from './goals/reconcile';
export { sessionSpaceAgents } from './lib/front-thread';
// Reactions (`channels`): unseen reactions on a thread, for the agent's next turn.
export { reactionsTurnContext } from './message-reactions/service';
// Reactions as answers: the yes/no rule a Slack reaction applies to a posted question.
export { answerIntent, chatReactionMayAnswer, optionForIntent, tappableQuestion } from './message-reactions/service';

// The eval runner's tick (consumed by worker/jobs/eval-runner). Loaded on the
// first tick, not at import: the runner reaches provisioning and account
// deletion, and a static re-export put that whole graph into every module that
// loads this surface (the sandbox-proxy boot order, session-sandbox).
export async function runWorkspaceCacheBuilderTick(now?: Date): Promise<number> {
  const { runWorkspaceCacheBuilderTick: tick } = await import('./workspace-cache/builder');
  return tick(now);
}

export async function runEvalRunnerTick(now?: Date): Promise<number> {
  const { runEvalRunnerTick: tick } = await import('./evals/runner');
  return tick(now);
}

// A person's pins and archive (consumed by account erasure and offboarding).
export { deleteMemberSessionStates, deleteUserSessionStates } from './lib/session-user-state';

// Bots (`kortix_bot`): a Bot's two memory layers (consumed by memory/layers.ts) a Bot turn's memory list (memory/turn-context.ts), and a Bot session's folder mount (drives/service.ts).
export { botFolderGrantsFor, botMemoryLayer, botSessionFolder, botTurnMemory, parseBotMemoryLayerKey } from './lib/bots/memory';
export { sweepStaleBotRuns } from './lib/bots/runs';

// Session helpers (consumed by channels and provisioning).
export {
  buildSessionSandboxEnvVars,
  createProjectSession,
  resolveSessionAgentName,
} from './lib/sessions';

export {
  buildContinueSessionCommandValues,
  createCommandStatus,
  createSession,
  startSession,
  continueSession,
  deleteSession,
  deliverThroughQueue,
  drainSessionLifecycleQueue,
  resolveProjectAutomationActor,
} from './session-lifecycle';
export type { CreateSessionCommand } from './session-lifecycle';
export type { PromptPartWire } from './session-lifecycle/prompt-payload';
export { promptWireModel } from './lib/effort-default';
export { continuationOverrides } from './session-lifecycle/queued-continue-delivery';
export { sessionIsTombstoned } from './lib/session-visibility';

// The shutdown hand-back of lifecycle claims (consumed by bootstrap.ts).
export { handBackClaims } from './session-lifecycle/claim-handover';

// Trigger + manifest helpers (consumed by channels and connectors).
export {
  drainTriggerExecutionQueue,
  runProjectTriggerSweep,
  schedulerSweepIsStale,
  loadManifestForEdit,
  commitManifest,
} from './lib/triggers';

// Every declared agent's grant (consumed by the connectors rules matrix).
export { extractAgents, grantsByAgent, loadProjectAgents } from './agents';
export { mentionTokens } from './lib/mentions';
export { resolveAndAuthorizeAgentAs } from './lib/agent-access';
export { isSpawnAncestor, loadVisibleSession, loadVisibleSessionsForList, sessionTokenMayMessage } from './lib/session-visibility';
// The workspace gate of the session routes, for a service that acts on many
// sessions at once (accounts/data-boundary-sessions.ts).
export { authorizeProjectAccess, loadProjectRow } from './lib/project-access';
export { callerHasManagerStanding } from './lib/session-visibility';
export { sessionHoldsLiveTurn } from './session-lifecycle/inbox-admission';
// Does a sandbox's runtime keep a prompt's message id (consumed by the sandbox proxy's wire-id placement).
export { sandboxKeepsMessageIds } from './session-lifecycle/inbox-admission';

// Project access, the route app and the secret envelope.
export { assertProjectCapability, loadProjectForUser, projectCapabilityAllowed } from './lib/access';

// An App delete takes the triggers that name the App (consumed by ../apps routes and app-manifest).
export { dropRetiredAppTriggers, runtimeTriggersNamingApp, withoutAppTriggers } from './lib/app-trigger-retire';

// An always-on App that keeps crashing alerts the triggers that name it (consumed by ../apps/idle-reaper).
export { clearAppCrashAlerts, raiseAppCrashAlerts } from './lib/app-health-alerts';

// Who may decide a gated connector call (consumed by ../setup-links/approval-app,
// so the approval page refuses exactly whom the resolve route refuses).
export { mayResolveApproval } from './lib/approval-authority';
export { approvalCallerOf } from './lib/http-approval-caller';
export { approvalTargetSession, expireDueApprovals } from './lib/connector-approval-decision';
export { projectsApp } from './lib/app';
export { decryptProjectSecret, encryptProjectSecret } from './secrets/envelope';
export { listProjectSecretNamesForConsumer, listResolvedProjectSecrets, resolveProjectSecretForConsumer } from './secrets';
export { browserLoginSavedPrompt, saveBrowserLoginsFromLink } from './lib/browser-logins';
// App events (`type: app` triggers): apps/event-routes.ts appends through these.
export {
  APP_EVENT_LOG_STATUSES,
  asTestEvents,
  emitAppPlatformEvent,
  isAppPlatformEvent,
  decodeAppEventCursor,
  ingestAppEvents,
  listAppEventLog,
  parseAppEventsBody,
  type AppEventInput,
  type AppEventLogEntry,
  type AppEventLogStatus,
} from './lib/app-events';
// One-off App runs (runAfter / runAt) on the trigger engine.
export { cancelAppRun, insertAppRun } from './lib/app-runs';
export { currentInstanceId } from './instance-scope';

// What account erasure deletes outside the database (consumed by
// ../billing/services/account-deletion): each project's session files and its
// Kortix-managed repo.
export { sessionAttachmentStore } from './lib/session-attachments';
export { deleteManagedProjectRepo } from './lib/project-deletion';
export { isAlreadyNotRunning } from './reaping/policy';

// The stamp the removal gate reads: mark a teardown as Kortix-initiated BEFORE
// the provider call so its `removed` webhook cannot read as a lost runtime
// (consumed by ../billing/services account deletion).
export { markKortixRemovalIntent } from './runtime-identity';

// Offboarding pauses the reminders a departed member set (consumed by
// ../accounts/core/offboard-member).
export { disableRemindersAuthoredBy } from './lib/session-reminders';

// Nested `projects.metadata` writes (consumed by ../feature-flags/write).
export { metadataClearSubtreeKey, metadataMerge, metadataMergeSubtree } from '../workspaces/rows';
export { MANIFEST_PROJECT_NAME_KEY, projectNameAction } from './lib/manifest-project-name';
// Workspace name = account name = project name (consumed by account rename and manifest sync).
export { renameAccountOfSoleProject, renameSoleProjectOfAccount } from './lib/workspace-name';

// Whether any app-event adapter is configured (consumed by ../feature-flags/registry).

// App-event subscriptions (consumed by connector sync/connect and account
// deletion). Loaded on first call: their import chain reaches back into
// connectors/, which imports this file, and an eager re-export closes that cycle
// with a half-initialized module.
const eventSubscriptions = () => import('./trigger-events/subscriptions');
export const reconcileEventSubscriptions: typeof import('./trigger-events/subscriptions').reconcileEventSubscriptions =
  async (...args) => (await eventSubscriptions()).reconcileEventSubscriptions(...args);
export const reconcileEventSubscriptionsFromCatalog: typeof import('./trigger-events/subscriptions').reconcileEventSubscriptionsFromCatalog =
  async (...args) => (await eventSubscriptions()).reconcileEventSubscriptionsFromCatalog(...args);
export const releaseProjectEventSubscriptions: typeof import('./trigger-events/subscriptions').releaseProjectEventSubscriptions =
  async (...args) => (await eventSubscriptions()).releaseProjectEventSubscriptions(...args);
// The save-time model check of triggers (consumed by connector sync, which
// reconciles kortix.yaml triggers). Lazy for the same cycle as above.
export const gateTriggerSetup: typeof import('./lib/trigger-setup-pause').gateTriggerSetup =
  async (...args) => (await import('./lib/trigger-setup-pause')).gateTriggerSetup(...args);
// Kortix-polled app events (consumed by replica/trigger-event-poll.ts). Loading the
// module registers the delivery queue's job handler. Lazy for the same cycle as above.
export const runDueEventPolls = async (onSlotFree?: () => void): Promise<number> =>
  (await import('./trigger-events/mcp-poll')).runDueEventPolls(onSlotFree);
export const loadEventPoller = async (): Promise<void> => {
  await import('./trigger-events/mcp-poll');
};

// A person's Slack channel message as a `slack.message` connector event (consumed by
// channels/slack/dispatch.ts). Lazy for the same cycle as above.
export const deliverSlackMessage = async (...args: Parameters<typeof import('./trigger-events/channel-source').slackMessageDeliveries>): Promise<void> => {
  const [{ CHANNEL_SOURCE_ID, slackMessageDeliveries }, { deliverEvents }] = await Promise.all([
    import('./trigger-events/channel-source'),
    import('./trigger-events/deliver'),
  ]);
  const deliveries = slackMessageDeliveries(...args);
  if (deliveries.length) await deliverEvents(CHANNEL_SOURCE_ID, deliveries);
};

// Emit a workspace event, best effort, with the handler runs it matches (consumed by channels/core/channel-event.ts).
export const produceWorkspaceEvent: typeof import('./events/producers').produce =
  async (...args) => (await import('./events/producers')).produce(...args);

// Drive sync's last push before a synced box loses a writable folder (consumed by drives/service.ts).
export { flushDriveSyncBeforeStop } from './reaping/stop-box';

// Close the stored copy of a question a client answered (consumed by ../sandbox-proxy).
export { clearOpenQuestions } from './lib/pending-questions';
export { closeRepliedPermission } from './lib/pending-permissions';

// A chat button answers a stored question, in the turn it blocks or as a
// follow-up (consumed by channels/telegram).
export {
  advancePendingQuestionSteps,
  getPendingQuestion,
  pendingQuestionStepsBy,
  renderAnswerPrompt,
  resolvePendingQuestion,
} from './lib/pending-questions';
export { releaseRuntimeQuestion } from './session-lifecycle/release-runtime-question';

// Abort a session's running turn (consumed by chrome/, on a user's Stop in Chrome, and by
// channels/core/commands.ts, on a chat's /stop and /new).
export { abortRuntimeTurn } from './session-lifecycle/abort-runtime-turn';

// The retention purge of session content (consumed by worker/jobs/session-log-purge.ts).
export { PURGE_BATCH_SIZE, purgeSessionContent } from './session-log-purge';
// The liveness rule of a closed account, shared with billing/services/retention-erasure.ts.
export { LIVE as liveClosedAccountSql } from './session-log-purge';

// Git reads (consumed by config-releases/publish.ts and config-releases/base-tip.ts).
export { resolveCommitSha, resolveCommitShaAt } from './git/commits';
export { publishTipProofsTo, refreshIntervalMs, refreshMirror, useSharedTipProof } from './git/mirror';
export type { GitBackedProject } from './git/types';
// Saved config summaries, rebuilt when a base ref moves (consumed by ../config-releases/publish).
export { savedProjectConfig, scheduleConfigSummary } from './config-summary/service';

// Who may stop a running turn (consumed by channels/core/turn-stop.ts and
// sandbox-proxy/forward/abort-authority.ts).
export { readRunningTurn, sessionLifecycleStandingFor, turnPrompterOf } from './session-lifecycle/turn-stop-authority';
// A chat's /stop and /new: the source of the running turn's prompt (consumed by channels/core/commands.ts).
export { turnPromptSource } from './lib/notification-recipients';
// Who may rewind a session (consumed by sandbox-proxy/forward/forward-to-sandbox.ts).
export { mayRewindSession } from './session-lifecycle/rewind-authority';
// Wakes the first prompts waiting on a box that went active on any replica (consumed by bootstrap.ts).
export { signalSessionRuntimeActive } from './session-lifecycle/runtime-active-signal';
// The session-open admission read, handed to the turn-start gates (consumed by runtime-convergence).
export { noteSandboxHealthBody } from './lib/turn-start-convergence';

export { registerRuntimeFork } from './lib/runtime-session-snapshot';
// A provider edge refused a daemon-port request: start the dead-daemon relaunch now (consumed by sandbox-proxy/forward/retry.ts).
// Behind a dynamic import: the wiring module must stay out of the proxy's static graph (sandbox-proxy/module-graph.test.ts).
export async function repairDeadDaemonOnEdgeRefusal(sandboxId: string): Promise<boolean> {
  const wiring = await import('./lib/legacy-runtime-bootstrap-wiring');
  return wiring.repairDeadDaemonOnEdgeRefusal(sandboxId);
}

// `chat` on: file every session into `#general`, and the "turned on
// again" record (consumed by ../feature-flags/toggle-effects).
export { turnOnChannels } from './lib/project-spaces';
export { recordChannelsReenabled } from './lib/channels-onboarding';

// Author names written into memory files (consumed by ../memory/layers.ts).
export { resolveUserIdentities } from './lib/user-identity';
export { readPublicResponse } from './lib/public-response';
// Shutdown: the Claude sign-ins this task runs (bootstrap.ts).
export { drainClaudeLogins } from './claude-subscription/flows';
// The turn gate for Claude subscription models (sandbox-proxy/forward/turn-start.ts).
export { missingClaudeSubscription, sessionModelPin } from './claude-subscription/gate';

// The push gate's manifest check (consumed by the git proxy).
export {
  MAX_CHECKED_PUSH_BYTES,
  pushedChangedPaths,
  pushedManifestRefusal,
  pushedManifestSyntaxError,
} from './git/push-manifest-check';
// A manifest write refused while the default branch's kortix.yaml is not YAML (consumed by the HTTP error handler).
export { CONFIG_VOLUME_SERVED_CODE, ConfigServedFromVolumeError, ManifestWriteRefusedError } from './manifest-io';
export { refusedServedConfigPaths, servedConfigVolumeHead, volumeServedWriteRule } from './lib/config-volume-head';
export { notifyConfigSourceSwitched } from './lib/config-convergence-triggers';

// The transfer engine and the workspace split's data movement (consumed by workspaces/split).
export {
  afterProjectMoved,
  copyProjectSiteBlobs,
  moveOwnedRows,
  PROJECT_TRANSFER_APP_TABLES,
  PROJECT_TRANSFER_LEAVE_TABLES,
  PROJECT_TRANSFER_TABLES,
} from './lib/project-transfer';
export {
  countRotatingLogins,
  isRotatingLogin,
  projectGrantCounts,
  reachingGroupsSql,
  reachingUsersSql,
  ProjectSplitError,
  reverseProjectSplit,
  splitProjectIntoNewAccount,
  type SplitCopiedIds,
} from './lib/workspace-split-copy';

// Session and sandbox status transitions (consumed by the preview proxy's
// lifecycle writes) and the canonical live session set (consumed by every
// domain that counts or stops live sessions).
export { settleLiveSessionsOfAccounts, transitionSandbox, transitionSession } from './session-lifecycle/status-transitions';
export { ACTIVE_SESSION_STATUSES, PROVISIONING_SESSION_STATUSES } from './lib/session-status';
// Spaces (session groups): whether a Space the caller sees shares a session (the preview proxy's gate injects it).
export { sessionSharedThroughSpace } from './lib/session-group-viewer';

export { type ConnectorPolicyAction, type ConnectorPolicySpec, extractConnectors } from './connectors';
export { type DefaultMode, type ProjectPolicySpec, extractProjectPolicies, projectPoliciesToManifestEntries, projectPolicySettingsToManifest } from './policies';

// One QualiLoop test turn against the real agent (consumed by ../qualiloop).
export { runQualiloopTurn, QualiloopTurnError } from './qualiloop/turn';

// A session's box onto its agent environment's current `network` (consumed by config-releases/repoint).
export { applySessionNetworkPolicy } from './lib/session-network-apply';

// The write-time check for a value the sandbox environment cannot carry (consumed by setup-links/public-app).
export { secretValueWriteRefusalFor } from './lib/secret-env-budget';

// The config import of a workspace (Config Volume Plan P3.2; consumed by
// admin/config-import-routes.ts and scripts/config-volume-import.ts). Loaded
// on first use: it reaches the Platinum volume client and the git reader.
export function loadConfigImport(): Promise<typeof import('./config-volume/import')> {
  return import('./config-volume/import');
}

// The project folder import of a workspace (Config Volume Plan P6.1; consumed by
// admin/project-folder-import-routes.ts and scripts/config-volume-import.ts).
// Loaded on first use, like the config import it builds on.
export function loadProjectFolderImport(): Promise<typeof import('./config-volume/project-folder-import')> {
  return import('./config-volume/project-folder-import');
}

// Other people's private work in the workspace-wide logs (consumed by ../accounts/audit).
export { auditSearchOpenToSql, redactPrivateAuditRows } from './lib/private-work';
