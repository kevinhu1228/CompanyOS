/** DB-backed GatewayDeps for one principal (makeDbGatewayDeps) and the approval carry-over reads it uses. */
import {
  accountTokens,
  connectionCredentials,
  connectorConnections,
  connectorActions,
  connectors,
  connectorCalls,
  connectorHeldCalls,
  connectorProjectSettings,
  projectSessions,
} from '@kortix/db';
import { appAuthorizationForConnectorCall } from '../apps/connector-assertion';
import { callAppTarget } from '../apps/app-call';
import { appConnectorActionPath } from './app-connector';
import { and, desc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { resolveEmailApiKey } from '../channels/resend-email-api';
import { bindSlackThreadToSession } from '../channels/slack/binding';
import { slackUserNames } from '../channels/slack/labels';
import { slackAgentPersona } from '../channels/slack/persona';
import {
  emailOwnKeyForAccount,
  emailOwnKeyForInbox,
  loadDefaultEmailInboxAccount,
  loadSlackTeamIdForProject,
  loadSlackTokenForProject,
  loadTeamsBotCredentials,
  loadTeamsTenantForProject,
  loadTelegramBotToken,
  loadDiscordInstall,
} from '../channels/install-store';
import { discordConfigured } from '../channels/discord/api';
import { approvalPageUrl } from '../setup-links/token';
import { config } from '../config';
import { logger } from '../lib/logger';
import type { ConnectionOwnerType } from '../projects/lib/connection-access';
import {
  getProjectSecretConsumerConfigurationStatus,
  getProjectSecretValueForConsumer,
} from '../projects/secrets';
import {
  canonicalConnectorAlias,
  listEntitledConnectorConnections,
  resolveSessionConnectorConnectionOutcome,
} from '../projects/lib/session-connector-bindings';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { executeComputerCall } from '../tunnel/core/rpc-core';
import { APPROVAL_RERUN_WINDOW_MS, DEFAULT_APPROVAL_TTL_SECONDS, approvalNotExpired } from './approval-expiry';
import { connectorAttachmentStore } from './attachments';
import { gateChannelRead } from './channel-read-scope';
import { gateChannelWrite } from './channel-write-scope';
import {
  connectionIdsWithCredentials,
  connectionSignedIn,
  resolveCredentialValue,
  resolveConnectionCredentialValue,
} from './credentials';
import { recordFinishedComposioAuthorization } from './db-deps-connect';
import { connectorEgressFetch } from './egress';
import { KORTIX_CALLER_AGENT_HEADER, KORTIX_CALLER_SESSION_HEADER, KORTIX_CALLER_USER_HEADER, kortixAgentServiceForUrl } from './kortix-agent/host';
import { CredentialNotSharedError } from './gateway';
import type { ExecutionRecord, GatewayAction, GatewayConnector, GatewayDeps, HeldApprovalVerdict } from './gateway';
import { HELD_RUN_CEILING_MS, sealHeldInput } from './held-call-store';
import { graphToken } from '../channels/teams-auth';
import { runPipedreamAction, runPipedreamProxy } from './pipedream';
import type { ConnectorPrincipal } from './router-contract';
import { closestActionPaths } from './action-suggest';
import { COMPUTER_SLUG, withComputerCatalog } from './computers';
import { ensureProjectComputer } from './sync';
import { isUuid } from '../shared/validate';
import { unannotatedActionRisk } from './action-risk';
import type { ActionBinding, Risk } from './types';
import {
  type ConnectorRow,
  authOf,
  baseUrlOf,
  channelPlatform,
  composioConnectedAccountId,
  composioConnectionIsNoAuth,
  headersOf,
  loadConnectorPoliciesFor,
  loadConnectorPolicySetFor,
  loadDefaultModeFor,
  loadProjectPoliciesFor,
  resolveActiveConnectorConnection,
} from './db-deps-rows';
import { accountDataBoundary, dataBoundaryRefusal } from '../accounts/data-boundary';

/**
 * The call path reads connector/project policies and the project's default
 * mode on EVERY /call — through these loaders directly. A TTL memo here
 * (measured: warm calls saved ~5 statements) was reverted: the flow suite
 * pins that a policy row seeded or edited between two calls is enforced by
 * the very next call (CONN-32), and no TTL can honor that without an
 * invalidation hook the raw-SQL seeds and the admin routes don't share.
 * The bounded per-call statement count this issue promises comes from the
 * stored-grant hint, the single git-project read and the single manifest
 * load — not from caching policy rows.
 */

/**
 * Claim a recent approval for one exact request digest. The guarded UPDATE on
 * the not-yet-consumed marker is atomic, so two racing calls cannot both claim
 * it. Newest approval first; one claim per approval.
 */
export async function consumeApprovedExecution(input: {
  sessionId: string | null;
  actingUserId: string;
  connectorId: string;
  actionPath: string;
  requestDigest: string;
}): Promise<false | { resolvedDigest: string | null; resolvedError: boolean }> {
  const cutoff = new Date(Date.now() - APPROVAL_RERUN_WINDOW_MS);
  const candidates = await db
    .select({
      executionId: connectorCalls.executionId,
      resultSummary: connectorCalls.resultSummary,
    })
    .from(connectorCalls)
    .where(
      and(
        input.sessionId
          ? eq(connectorCalls.sessionId, input.sessionId)
          : isNull(connectorCalls.sessionId),
        eq(connectorCalls.actingUserId, input.actingUserId),
        eq(connectorCalls.connectorId, input.connectorId),
        eq(connectorCalls.actionPath, input.actionPath),
        eq(connectorCalls.requestDigest, input.requestDigest),
        // A human-approved gate: the resolve endpoint flips the pending row to
        // `ok` + stamps approvedBy. Rows from actual runs never have approvedBy.
        eq(connectorCalls.status, 'ok'),
        isNotNull(connectorCalls.approvedBy),
        gt(connectorCalls.resolvedAt, cutoff),
        sql`${connectorCalls.resultSummary} ->> 'decision' = 'approve'`,
        sql`${connectorCalls.resultSummary} ->> 'consumed_at' IS NULL`,
        // A gate that held its input runs through the held run, never through a repeat.
        sql`NOT EXISTS (SELECT 1 FROM kortix.connector_held_calls h WHERE h.execution_id = ${qualifiedColumn(connectorCalls.executionId)})`,
      ),
    )
    .orderBy(desc(connectorCalls.resolvedAt))
    .limit(3);
  for (const candidate of candidates) {
    const summary =
      typeof candidate.resultSummary === 'object' && candidate.resultSummary
        ? (candidate.resultSummary as Record<string, unknown>)
        : {};
    const claimed = await db
      .update(connectorCalls)
      .set({
        resultSummary: {
          ...summary,
          consumed_at: new Date().toISOString(),
        },
      })
      .where(
        and(
          eq(connectorCalls.executionId, candidate.executionId),
          sql`${connectorCalls.resultSummary} ->> 'consumed_at' IS NULL`,
        ),
      )
      .returning({ id: connectorCalls.executionId });
    if (claimed.length > 0) {
      // The content the human approved (approval-enrichers.ts); the gateway
      // re-reads it before the call runs.
      return {
        resolvedDigest: typeof summary.resolved_digest === 'string' ? summary.resolved_digest : null,
        resolvedError: typeof summary.resolved_error === 'string',
      };
    }
  }
  return false;
}

/** Bind a legacy retry identifier to the exact unresolved request it names. */
export async function isPendingApprovalExecution(input: {
  executionId: string;
  projectId: string;
  sessionId: string | null;
  actingUserId: string;
  connectorId: string;
  actionPath: string;
  requestDigest: string;
}): Promise<boolean> {
  const [row] = await db
    .select({ executionId: connectorCalls.executionId })
    .from(connectorCalls)
    .where(
      and(
        eq(connectorCalls.executionId, input.executionId),
        eq(connectorCalls.projectId, input.projectId),
        input.sessionId
          ? eq(connectorCalls.sessionId, input.sessionId)
          : isNull(connectorCalls.sessionId),
        eq(connectorCalls.actingUserId, input.actingUserId),
        eq(connectorCalls.connectorId, input.connectorId),
        eq(connectorCalls.actionPath, input.actionPath),
        eq(connectorCalls.requestDigest, input.requestDigest),
        eq(connectorCalls.status, 'pending_approval'),
        isNull(connectorCalls.approvedBy),
        isNull(connectorCalls.resolvedAt),
        approvalNotExpired,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * The approved held run's claim: the gate is `approved`, its held row is
 * `dispatched` (the run's fence), and the re-computed digest is the gate's.
 */
export async function verifyHeldApproval(input: {
  executionId: string;
  projectId: string;
  requestDigest: string;
}): Promise<HeldApprovalVerdict> {
  const [row] = await db
    .select({
      status: connectorCalls.status,
      requestDigest: connectorCalls.requestDigest,
      resultSummary: connectorCalls.resultSummary,
      state: connectorHeldCalls.state,
    })
    .from(connectorCalls)
    .innerJoin(connectorHeldCalls, eq(connectorHeldCalls.executionId, connectorCalls.executionId))
    .where(and(eq(connectorCalls.executionId, input.executionId), eq(connectorCalls.projectId, input.projectId)))
    .limit(1);
  if (!row || row.status !== 'approved' || row.state !== 'dispatched') {
    return { ok: false, reason: 'approval_not_found' };
  }
  if (row.requestDigest !== input.requestDigest) return { ok: false, reason: 'request_changed' };
  const summary = (row.resultSummary ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    resolvedDigest: typeof summary.resolved_digest === 'string' ? summary.resolved_digest : null,
    resolvedError: typeof summary.resolved_error === 'string',
  };
}

/**
 * The newest gate of this exact request whose held call can still finish: held
 * and decidable, queued inside its run window, or dispatched inside the run
 * ceiling. A queued row whose job died, or a run that never settled, no
 * longer matches: the repeat opens a new gate instead of waiting forever.
 */
export async function findOpenHeldExecution(input: {
  projectId: string;
  sessionId: string | null;
  actingUserId: string;
  connectorId: string;
  actionPath: string;
  requestDigest: string;
}): Promise<string | null> {
  const [row] = await db
    .select({ executionId: connectorCalls.executionId })
    .from(connectorCalls)
    .innerJoin(connectorHeldCalls, eq(connectorHeldCalls.executionId, connectorCalls.executionId))
    .where(
      and(
        eq(connectorCalls.projectId, input.projectId),
        input.sessionId ? eq(connectorCalls.sessionId, input.sessionId) : isNull(connectorCalls.sessionId),
        eq(connectorCalls.actingUserId, input.actingUserId),
        eq(connectorCalls.connectorId, input.connectorId),
        eq(connectorCalls.actionPath, input.actionPath),
        eq(connectorCalls.requestDigest, input.requestDigest),
        or(
          and(
            eq(connectorHeldCalls.state, 'held'),
            eq(connectorCalls.status, 'pending_approval'),
            approvalNotExpired,
          ),
          and(
            eq(connectorCalls.status, 'approved'),
            eq(connectorHeldCalls.state, 'queued'),
            gt(connectorHeldCalls.runDeadline, sql`now()`),
          ),
          and(
            eq(connectorCalls.status, 'approved'),
            eq(connectorHeldCalls.state, 'dispatched'),
            gt(connectorHeldCalls.dispatchedAt, sql`now() - make_interval(secs => ${HELD_RUN_CEILING_MS / 1000})`),
          ),
        ),
      ),
    )
    .orderBy(desc(connectorCalls.createdAt))
    .limit(1);
  return row?.executionId ?? null;
}

async function channelToken(
  projectId: string,
  platform: string | null,
  slug?: string | null,
): Promise<string | null> {
  if (platform === 'slack') return loadSlackTokenForProject(projectId);
  if (platform === 'teams') {
    const tenant = await loadTeamsTenantForProject(projectId);
    if (!tenant) return null;
    const creds = await loadTeamsBotCredentials(projectId);
    return graphToken(tenant, creds).catch(() => null);
  }
  if (platform === 'email') {
    // `slug` here is the selected account's inbox id when it names one.
    if (slug) return resolveEmailApiKey(await emailOwnKeyForInbox(projectId, slug));
    const account = await loadDefaultEmailInboxAccount(projectId);
    return account ? resolveEmailApiKey(await emailOwnKeyForAccount(account)) : null;
  }
  // A phone call carries its token from the gateway's phone context (gateway.ts), for the account it resolved.
  if (platform === 'phone') return null;
  if (platform === 'telegram') return loadTelegramBotToken(projectId);
  // The Kortix Discord application's token, for a project with a server installed.
  if (platform === 'discord') return (await loadDiscordInstall(projectId)) && discordConfigured() ? config.DISCORD_BOT_TOKEN : null;
  return null;
}

export function toGatewayConnector(
  row: ConnectorRow,
  connection?: {
    connectionId: string;
    isDefault: boolean;
    metadata: Record<string, unknown>;
    // Optional: only `resolveActiveConnectorConnection` (session-scoped calls)
    // carries these. Other callers (catalog/discovery paths) pass connections
    // without them and the gateway simply has no account to echo.
    label?: string;
    ownerType?: ConnectionOwnerType;
  } | null,
): GatewayConnector {
  const { auth, hasAuth: configuredHasAuth } = authOf(row);
  const hasAuth = row.providerType === 'composio'
    ? !composioConnectionIsNoAuth(connection?.metadata)
    : configuredHasAuth;
  return {
    connectorId: row.connectorId,
    authSecret: row.authSecret,
    connectionId: connection?.connectionId ?? null,
    connectionIsDefault: connection?.isDefault ?? false,
    connectionMetadata: connection?.metadata ?? {},
    connectionLabel: connection?.label ?? null,
    connectionOwnerType: connection?.ownerType ?? null,
    slug: row.slug,
    provider: row.providerType,
    app: row.providerType === 'app' ? String((row.config as { app?: unknown }).app ?? '') || null : null,
    platform: channelPlatform(row.config),
    baseUrl: baseUrlOf(row),
    auth,
    headers: headersOf(row),
    hasAuth,
    // `per_user` was removed 2026-07-05; every row is `shared` (DB-enforced by
    // a CHECK constraint), so this is a defensive cast, not a live branch.
    credentialMode: 'shared',
    enabled: row.enabled,
    sensitive: (row.config as { sensitive?: unknown } | null)?.sensitive === true,
  };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Inserts the audit row and returns its execution id. */
async function insertConnectorCall(exec: Tx | typeof db, rec: ExecutionRecord): Promise<string | null> {
  const [row] = await exec
    .insert(connectorCalls)
    .values({
      accountId: rec.accountId,
      projectId: rec.projectId,
      connectorId: rec.connectorId,
      connectionId: rec.connectionId,
      actionPath: rec.actionPath,
      actingUserId: rec.actingUserId,
      sessionId: rec.sessionId,
      status: rec.status,
      risk: rec.risk,
      requestDigest: rec.requestDigest ?? null,
      resultSummary: rec.resultSummary,
      // A pending_approval row is genuinely UNRESOLVED — it's awaiting a human
      // approve/deny (the approvals inbox). Every terminal status (ok/error/
      // denied) resolves at insert. Leaving pending rows unresolved is what lets
      // the inbox query surface exactly the actions still waiting on a decision.
      resolvedAt: rec.status === 'pending_approval' ? null : new Date(),
      // The decision window: the project's `approvals.ttl`, else 24 h.
      expiresAt:
        rec.status === 'pending_approval'
          ? sql`now() + make_interval(secs => coalesce((select ${connectorProjectSettings.approvalTtlSeconds} from ${connectorProjectSettings} where ${connectorProjectSettings.projectId} = ${rec.projectId}), ${DEFAULT_APPROVAL_TTL_SECONDS}))`
          : null,
    })
    .returning({ id: connectorCalls.executionId });
  return row?.id ?? null;
}

/**
 * Writes the held input in a savepoint inside the gate's transaction. A failed
 * write rolls back only the held row: the gate commits and Approve falls back
 * to the carry-over. The log names the gate, never the input.
 */
async function holdCallInput(
  tx: Tx,
  principal: ConnectorPrincipal,
  rec: ExecutionRecord,
  executionId: string,
): Promise<void> {
  const tokenId = principal.tokenId;
  if (!config.KORTIX_APPROVAL_RUNS_HELD_CALL || !rec.held || !rec.requestDigest || !tokenId) return;
  try {
    const inputEnc = sealHeldInput({
      v: 1,
      execution_id: executionId,
      project_id: rec.projectId,
      request_digest: rec.requestDigest,
      account_id: principal.accountId,
      connector_slug: rec.held.connectorSlug,
      action_path: rec.held.actionPath,
      args: rec.held.args,
      connection_id: rec.connectionId,
      approval_context: rec.held.approvalContext,
      policy_set: rec.held.policySet,
      acting_token_id: tokenId,
      session_id: principal.sessionId,
      user_id: principal.userId,
      agent_grant: principal.agentGrant ?? null,
      agent_principal: principal.agentPrincipal ?? null,
    });
    await tx.transaction(async (sp) => {
      // Only a project-scoped token can be re-checked server-side at run
      // time. A dashboard JWT or an unscoped PAT keeps the carry-over.
      const [token] = await sp
        .select({ tokenId: accountTokens.tokenId })
        .from(accountTokens)
        .where(and(eq(accountTokens.tokenId, tokenId), eq(accountTokens.projectId, rec.projectId)))
        .limit(1);
      if (!token) return;
      await sp.insert(connectorHeldCalls).values({
        executionId,
        projectId: rec.projectId,
        accountId: rec.accountId,
        inputEnc,
        state: 'held',
        updatedAt: new Date(),
      });
    });
  } catch (error) {
    logger.warn('[approvals] held input not stored; approve falls back to the carry-over', {
      executionId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export function makeDbGatewayDeps(principal: ConnectorPrincipal): GatewayDeps {
  return {
    attachmentStore: connectorAttachmentStore,
    // Spec 2026-09-22 §2.5: an agent session calling a same-project Kortix App.
    appAuthorizationFor: (input) => appAuthorizationForConnectorCall(input),
    // An App connector's action, run by the App with the account's credential for this call.
    callAppAction: async (input) => {
      const answer = await callAppTarget({
        projectId: input.projectId, app: input.app, method: 'POST', path: appConnectorActionPath(input.action),
        payload: { input: input.args, account: input.account }, headers: {}, readJson: true,
      });
      return { status: answer.status ?? 502, ok: answer.ok, data: answer.json ?? (answer.ok ? {} : { error: answer.error }) };
    },
    connectorDataBoundaryRefusal: async (accountId) =>
      (await accountDataBoundary(accountId)) ? dataBoundaryRefusal('connectors').error : null,
    loadConnectorBySlug: async (projectId, slug) => {
      if (canonicalConnectorAlias(slug) === COMPUTER_SLUG) {
        await ensureProjectComputer(projectId, principal.userId);
      }
      const [row] = await db
        .select()
        .from(connectors)
        .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
        .limit(1);
      if (!row) return null;
      const connection = await resolveActiveConnectorConnection(principal, row);
      if (!connection) return null;
      const connector = toGatewayConnector(row, connection);
      if (row.providerType === 'computer') {
        const [machine] = await db
          .select({ tunnelId: connectorConnections.tunnelId })
          .from(connectorConnections)
          .where(eq(connectorConnections.connectionId, connection.connectionId))
          .limit(1);
        connector.connectionTunnelId = machine?.tunnelId ?? null;
      }
      return connector;
    },
    selectComputerAccount: async (projectId, slug, selector) => {
      const [row] = await db
        .select({ connectorId: connectors.connectorId, providerType: connectors.providerType })
        .from(connectors)
        .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
        .limit(1);
      if (row?.providerType !== 'computer') return 'not_computer';
      const name = typeof selector === 'string' ? selector.trim() : '';
      if (!name) return null;
      // A tunnel id names the machine; its account ids go first. The name
      // itself is tried last as an account label or connection id.
      const byMachine = isUuid(name)
        ? await db
            .select({ connectionId: connectorConnections.connectionId })
            .from(connectorConnections)
            .where(
              and(
                eq(connectorConnections.connectorId, row.connectorId),
                eq(connectorConnections.tunnelId, name),
                eq(connectorConnections.status, 'active'),
              ),
            )
        : [];
      const named = principal.requestedConnectorAccount
        ? await makeDbGatewayDeps(principal).loadConnectorBySlug(projectId, slug)
        : null;
      for (const account of [...byMachine.map((match) => match.connectionId), name]) {
        const selected = await makeDbGatewayDeps({
          ...principal,
          requestedConnectorAccount: account,
        }).loadConnectorBySlug(projectId, slug);
        if (!selected) continue;
        // --account and the legacy argument must agree.
        if (principal.requestedConnectorAccount && named?.connectionId !== selected.connectionId) {
          return null;
        }
        return selected;
      }
      return null;
    },
    explainMissingConnector: async (projectId, slug) => {
      const [row] = await db
        .select({
          connectorId: connectors.connectorId,
          enabled: connectors.enabled,
          status: connectors.status,
          providerType: connectors.providerType,
        })
        .from(connectors)
        .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
        .limit(1);
      if (!row) return 'connector_not_found';
      if (!row.enabled || row.status === 'disabled') return 'connector_disabled';
      // Re-run the SAME resolution `loadConnectorBySlug` just failed (session
      // binding, visibility, explicit-only gate — all of it), to learn WHY:
      // `ambiguous` (several reachable accounts, none named or pinned) is
      // `account_required`, a denial the caller can fix by naming one. Every
      // other `none` outcome keeps the original `connector_not_connected`.
      const outcome = await resolveSessionConnectorConnectionOutcome({
        accountId: principal.accountId,
        projectId,
        sessionId: principal.sessionId,
        alias: slug,
        actingUserId: principal.userId,
        account: principal.requestedConnectorAccount ?? null,
        agentPrincipal: principal.agentPrincipal ?? null,
      });
      if (outcome.kind === 'ambiguous') return 'account_required';
      // Unpairing revokes the machine's accounts and nulls their tunnel_id
      // (DELETE /tunnel/connections/:id). The caller's own such account, or the
      // one they named, says why: the computer is gone, not unconnected.
      if (row.providerType === 'computer') {
        const named = principal.requestedConnectorAccount?.trim();
        const [unpaired] = await db
          .select({ connectionId: connectorConnections.connectionId })
          .from(connectorConnections)
          .where(
            and(
              eq(connectorConnections.connectorId, row.connectorId),
              eq(connectorConnections.status, 'revoked'),
              isNull(connectorConnections.tunnelId),
              eq(connectorConnections.ownerType, 'member'),
              eq(connectorConnections.ownerId, principal.userId),
              named ? eq(connectorConnections.label, named) : undefined,
            ),
          )
          .limit(1);
        if (unpaired) return 'computer_unpaired';
      }
      // A signed-in account exists that this caller cannot reach (another
      // member's, a shared one narrowed away from this agent, or one this
      // session may not enter). A sign-in would only add a duplicate account:
      // its owner shares it instead. A channel's credential is its install, so
      // it is never "not shared".
      if (row.providerType !== 'channel') {
        const named = principal.requestedConnectorAccount?.trim().toLowerCase();
        const live = await db
          .select({
            connectionId: connectorConnections.connectionId,
            label: connectorConnections.label,
            metadata: connectorConnections.metadata,
          })
          .from(connectorConnections)
          .where(
            and(
              eq(connectorConnections.connectorId, row.connectorId),
              eq(connectorConnections.status, 'active'),
              or(eq(connectorConnections.ownerType, 'project'), eq(connectorConnections.ownerType, 'member')),
            ),
          );
        const candidates = named
          ? live.filter(
              (connection) =>
                connection.connectionId.toLowerCase() === named ||
                connection.label.trim().toLowerCase() === named,
            )
          : live;
        if (candidates.length > 0) {
          const credentialed = await connectionIdsWithCredentials(candidates.map((connection) => connection.connectionId));
          const signedIn = candidates.filter((connection) =>
            connectionSignedIn(connection.metadata ?? {}, credentialed.has(connection.connectionId)),
          );
          if (signedIn.length > 0) {
            // Reachable under the owner/audience and visibility rules, so only
            // the session's own connector scope left it out: that is a session
            // started without it, not an unshared account.
            const [session] = principal.sessionId
              ? await db
                  .select({ visibility: projectSessions.visibility })
                  .from(projectSessions)
                  .where(eq(projectSessions.sessionId, principal.sessionId))
                  .limit(1)
              : [];
            const reachable = await listEntitledConnectorConnections({
              accountId: principal.accountId,
              projectId,
              alias: slug,
              actingUserId: principal.userId,
              visibility: session?.visibility ?? (principal.agentPrincipal ? 'project' : 'private'),
              agentPrincipal: principal.agentPrincipal ?? null,
            });
            const reachableIds = new Set(reachable.map((connection) => connection.connectionId));
            if (!signedIn.some((connection) => reachableIds.has(connection.connectionId))) {
              return 'connector_not_shared';
            }
          }
        }
      }
      return 'connector_not_connected';
    },
    loadAction: async (connectorId, relPath, providerType) => {
      // The call path already holds the connector row (it loaded it to
      // authorize the call) and passes its provider.
      const [stored] = await db
        .select()
        .from(connectorActions)
        .where(
          and(eq(connectorActions.connectorId, connectorId), eq(connectorActions.path, relPath)),
        )
        .limit(1);
      const a =
        providerType === 'computer'
          ? withComputerCatalog(connectorId, 'computer', []).find((row) => row.path === relPath)
          : stored;
      if (!a) return null;
      return {
        path: a.path,
        relPath: a.path,
        inputSchema: a.inputSchema ?? null,
        // Composio and Pipedream store a fallback `write`; the reviewed
        // classifier decides for them (action-risk.ts).
        risk: unannotatedActionRisk(providerType, {
          path: a.path,
          description: a.description,
          risk: a.risk as Risk,
          bindingKind: (a.binding as { kind?: string } | null)?.kind ?? null,
        }),
        binding: a.binding as unknown as ActionBinding,
      } satisfies GatewayAction;
    },
    suggestActions: async (connectorId, relPath, providerType) => {
      const paths =
        providerType === 'computer'
          ? withComputerCatalog(connectorId, 'computer', []).map((row) => row.path)
          : (
              await db
                .select({ path: connectorActions.path })
                .from(connectorActions)
                .where(eq(connectorActions.connectorId, connectorId))
            ).map((row) => row.path);
      return closestActionPaths(relPath, paths);
    },
    completeComposioAuthorization: async ({ projectId, connector }) => {
      if (!connector.connectionId) return null;
      try {
        return await recordFinishedComposioAuthorization({
          projectId,
          slug: connector.slug,
          connectionId: connector.connectionId,
          metadata: connector.connectionMetadata ?? {},
        });
      } catch (error) {
        logger.warn('[composio] recording a finished sign-in failed; the call answers needs_auth', {
          connectionId: connector.connectionId,
          error: error instanceof Error ? error.message.split('\n')[0] : String(error),
        });
        return null;
      }
    },
    resolveCredential: async (connector, userId) => {
      // Channel connectors resolve to their platform install token (server-side);
      // the provider is already in hand, so only the channel path does a lookup —
      // every other connector takes the original connection_credentials path.
      if (connector.provider === 'channel') {
        const [row] = await db
          .select({
            projectId: connectors.projectId,
            slug: connectors.slug,
            config: connectors.config,
          })
          .from(connectors)
          .where(eq(connectors.connectorId, connector.connectorId))
          .limit(1);
        const platform = row ? channelPlatform(row.config) : null;
        // An email account names its inbox; the key is that inbox account's.
        const scope =
          platform === 'email'
            ? typeof connector.connectionMetadata?.inbox_id === 'string'
              ? connector.connectionMetadata.inbox_id
              : null
            : row?.slug;
        return row ? channelToken(row.projectId, platform, scope) : null;
      }
      if (connector.provider === 'composio') {
        return composioConnectedAccountId(connector.connectionMetadata);
      }
      if (connector.connectionId) {
        const credential = await resolveConnectionCredentialValue({
          connectorId: connector.connectorId,
          connectionId: connector.connectionId,
        });
        if (credential !== null) return credential;
        // A Kortix agent-identity account mints its credential on first use (kortix-agent/provision.ts).
        if (connector.provider === 'mcp') {
          const [row] = await db
            .select({ projectId: connectors.projectId, config: connectors.config })
            .from(connectors)
            .where(eq(connectors.connectorId, connector.connectorId))
            .limit(1);
          const service = row ? kortixAgentServiceForUrl(String((row.config as { url?: unknown } | null)?.url ?? '')) : null;
          if (row && service) {
            const { ensureKortixAgentAccount } = await import('./kortix-agent/provision');
            return ensureKortixAgentAccount({ projectId: row.projectId, connectorId: connector.connectorId, connectionId: connector.connectionId, service });
          }
        }
        if (!connector.connectionIsDefault) return null;
      }
      const storedCredential =
        connector.connectionIsDefault || !connector.connectionId
          ? await resolveCredentialValue(connector.connectorId, userId)
          : null;
      if (storedCredential !== null) return storedCredential;
      if (!connector.authSecret) return null;
      const value = await getProjectSecretValueForConsumer({
        projectId: principal.projectId,
        accountId: principal.accountId,
        sessionId: principal.sessionId,
        actorUserId: principal.secretsAsProject ? null : principal.userId,
        name: connector.authSecret,
        consumer: 'connector',
        throwWhenUndecryptable: true,
      });
      if (value !== null) return value;
      // A configured secret that resolved to nothing for this caller is one
      // narrowed to an audience they are outside of.
      const status = await getProjectSecretConsumerConfigurationStatus({
        projectId: principal.projectId,
        name: connector.authSecret,
        consumer: 'connector',
      });
      if (status === 'configured') throw new CredentialNotSharedError(connector.authSecret);
      return null;
    },
    // Session metadata is user-writable, so it is not a trusted routing source
    // for inbox, thread, or message identifiers. A future channel-owned binding
    // may provide this context; until then callers must pass explicit action args.
    bindSlackThread: (input) => bindSlackThreadToSession(input),
    // ponytail: 25 distinct authors per read; a longer thread keeps ids past it.
    nameSlackUsers: async ({ projectId, token, userIds }) =>
      slackUserNames(
        token,
        (await loadSlackTeamIdForProject(projectId).catch(() => null)) ?? `project:${projectId}`,
        userIds,
        25,
      ),
    gateChannelRead: (input) => gateChannelRead(input),
    gateChannelWrite: (input) => gateChannelWrite(input),
    slackAuthor: (input) => slackAgentPersona(input),
    loadEmailSessionContext: async () => null,
    // No selected account: the project's default inbox.
    loadEmailConnectorContext: async (projectId) => {
      const account = await loadDefaultEmailInboxAccount(projectId).catch(() => null);
      return account ? { inboxId: account.inboxId } : null;
    },
    resolveEmailCredentialForInbox: async (projectId, inboxId) =>
      resolveEmailApiKey(await emailOwnKeyForInbox(projectId, inboxId)),
    // Only the account the gateway resolved for this caller (its session binding, `--account`,
    // the agent's allowlist, the default): never another number of the workspace.
    phoneActionToken: async (projectId, connectionId, sessionId) => {
      if (!connectionId) return null;
      const { loadPhoneNumberAccount } = await import('../channels/phone/numbers');
      const { mintPhoneActionToken } = await import('../channels/phone/actions');
      const account = await loadPhoneNumberAccount(projectId, connectionId).catch(() => null);
      return account ? mintPhoneActionToken({ p: projectId, c: account.connectionId, s: sessionId }) : null;
    },
    loadPolicies: loadConnectorPoliciesFor,
    loadPolicySet: loadConnectorPolicySetFor,
    loadProjectPolicies: loadProjectPoliciesFor,
    loadDefaultMode: loadDefaultModeFor,
    // The link expires with the approval it points at (`expires_at`). A failed
    // read still mints the link, with the default 24 h token.
    mintApprovalLink: async ({ projectId, executionId, sessionId }) => {
      let expiresAt: Date | null = null;
      try {
        const [row] = await db
          .select({ expiresAt: connectorCalls.expiresAt })
          .from(connectorCalls)
          .where(eq(connectorCalls.executionId, executionId))
          .limit(1);
        expiresAt = row?.expiresAt ?? null;
      } catch (error) {
        logger.warn('[approvals] expires_at read failed; minting a 24h approval link', {
          executionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return approvalPageUrl(projectId, executionId, sessionId, config.FRONTEND_URL, expiresAt);
    },
    // Lazy: channels import connectors, so a static import here would cycle.
    postApprovalCard: async (input) =>
      (await import('../channels/approval-card-relay')).postApprovalCard(input),
    // A held call writes the gate and its held input in one transaction.
    recordExecution: (rec) =>
      rec.held && rec.status === 'pending_approval'
        ? db.transaction(async (tx) => {
            const executionId = await insertConnectorCall(tx, rec);
            if (executionId) await holdCallInput(tx, principal, rec, executionId);
            return executionId;
          })
        : insertConnectorCall(db, rec),
    consumeApprovedExecution: consumeApprovedExecution,
    isPendingApprovalExecution: isPendingApprovalExecution,
    verifyHeldApproval,
    findOpenHeldExecution,
    executePipedream: ({ projectId, connectorSlug, app, actionKey, args, accountId, userId }) =>
      runPipedreamAction(projectId, connectorSlug, app, actionKey, args, accountId, userId),
    executePipedreamProxy: ({ projectId, connectorSlug, args, accountId, userId }) =>
      runPipedreamProxy(projectId, connectorSlug, args, accountId, userId),
    // Computer connectors relay to the resolved account's machine through the
    // shared tunnel RPC core (wire permission → relay → audit).
    executeComputerCall,
    // Every connector request resolves and checks its target, on each
    // redirect hop too. See egress.ts. Kortix's own in-process servers also
    // learn who calls (kortix-agent/host.ts), set last so no declared header
    // can name another session or person.
    fetchImpl: (url, init) =>
      connectorEgressFetch(
        url,
        kortixAgentServiceForUrl(url)
          ? {
              ...init,
              headers: {
                ...init.headers,
                [KORTIX_CALLER_SESSION_HEADER]: principal.sessionId ?? '',
                [KORTIX_CALLER_USER_HEADER]: principal.userId ?? '',
                [KORTIX_CALLER_AGENT_HEADER]: principal.sessionId ? '' : (principal.agentGrant?.agent ?? ''),
              },
            }
          : init,
      ),
    markCredentialRejected: async (connectionId, rejected) => {
      await db
        .update(connectorConnections)
        .set({
          metadata: rejected
            ? sql`${connectorConnections.metadata} || jsonb_build_object('credential_rejected_at', now())`
            : sql`${connectorConnections.metadata} - 'credential_rejected_at'`,
        })
        .where(eq(connectorConnections.connectionId, connectionId));
    },
    credentialKind: async (connectionId) => {
      const [row] = await db
        .select({ kind: connectionCredentials.kind })
        .from(connectionCredentials)
        .where(eq(connectionCredentials.connectionId, connectionId))
        .limit(1);
      return row?.kind ?? null;
    },
    enforcePolicies: true,
  };
}
