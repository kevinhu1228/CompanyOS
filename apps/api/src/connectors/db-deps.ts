/**
 * Production wiring for the connector router — DB-backed ConnectorRouterDeps +
 * GatewayDeps. Access lives on the connector; credentials are split per (connector,
 * user). The pure logic (gateway/share/execute/policy/normalize) is tested; this
 * is the glue to Postgres + the credential store + Pipedream.
 */
import { connectorConnections, connectors, projectSessions } from '@kortix/db';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { config } from '../config';
import { discordConfigured } from '../channels/discord/api';
import { bindIntegrationPrincipal } from '../shared/audit-scope';
import { isProjectSessionPrincipal } from '../middleware/agent-scope';
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import { invalidateProjectMirror } from '../projects/git';
import {
  connectionIsReachable,
  type ConnectorConnectOwner,
} from '../projects/lib/connection-access';
import {
  canonicalConnectorAlias,
  connectorConnectionIsConnected,
  listEntitledConnectorConnections,
} from '../projects/lib/session-connector-bindings';
// Namespace imports: suites that stub these modules with an explicit export
// list would otherwise fail to LINK on a name they omit.
import * as iamAuthorize from '../iam/authorize';
import * as serviceAccountsRepo from '../repositories/service-accounts';
import type { ConnectorAccountAudience, ConnectorAgentReach } from './agent-rules-matrix';
import { db } from '../shared/db';
import { completeConnection, connectConnection } from './connection-status';
import { connectorAttachmentStore } from './attachments';
import { notifyConnectorSession } from './notify-session';
import { type AdminConnector, type Connection, emptyWorkspaceConnectionSlot } from '@kortix/sdk';
import {
  connectionIdsWithCredentials,
  connectionSignedIn,
  defaultConnectionIdForConnector,
  deleteCredential,
  ensureDefaultConnection,
  ensureMemberConnection,
} from './credentials';
import {
  connectedAsOf,
  credentialRejectedAt,
  relabelToIdentity,
  resolveConnectedAs,
  rowMetadata,
} from './connection-identity';
import {
  type ConnectorDraft,
  deleteConnectorFromManifest,
  getProjectPoliciesFromManifest,
  rulesMatrixFromManifest,
  setConnectorCredentialModeInManifest,
  setConnectorAuthorizationStrategyInManifest,
  setConnectorCredentialShared,
  setConnectorNameInManifest,
  deleteConnectorPolicySetInManifest,
  renameConnectorPolicySetInManifest,
  setConnectorPoliciesInManifest,
  setConnectorSensitiveInManifest,
  upsertConnectorPolicySetInManifest,
  setProjectPoliciesInManifest,
  upsertConnectorInManifest,
} from './manifest-crud';
import {
  finalizePipedreamConnection,
  finalizePipedreamConnectionAuthorization,
  pipedreamCatalogPage,
  pipedreamCatalogSections,
  pipedreamConfigured,
  pipedreamConnectUrl,
  verifyWebhookSig,
} from './pipedream';
import type { ConnectorRouterDeps, SessionConnectRequestRow } from './router-contract';
import {
  connectorCatalogDirectIds,
  connectorCatalogDirectMcpUrls,
} from './connector-catalog';
import { catalogDegraded, catalogPublishesMcpUrl, kortixMcpCatalog, mcpAppForUrl } from './mcp-apps';
import { connectorIdentity } from './catalog-install';
import { catalogTools } from './catalog-tools';
import { oauth2ConnectionStatus, startConnectionSignIn } from './oauth2-store';
import { discoverDraftConnectorAuth, syncProjectConnectors } from './sync';
import {
  createComputerConnector,
  deleteComputerConnectorProfile,
  getConnectorConfig,
  getConnectorPolicies,
  listConnectorPolicySets,
  policySetsUnsupportedFor,
  setComputerConnectorName,
  setComputerConnectorPolicies,
  setComputerConnectorSensitive,
  setConnectorSecretBinding,
} from './db-deps-admin';
import { listCatalog, listConnectors } from './db-deps-catalog';
import {
  composioConnectionMetadata,
  composioMetadataWrite,
  composioStableUserId,
  connectLinkEligibility,
  connectLinkNeedsManagedProvider,
  loadComposioAdapter,
  loadComposioConnector,
  loadMcpConnector,
  loadPipedreamConnector,
  mergeRequestingSession,
  readRequestingSessionId,
  takeRequestingSession,
} from './db-deps-connect';
import { makeDbGatewayDeps } from './db-deps-gateway';
import {
  resolveAccountHolder,
  resolveAdmin,
  resolveConnectionsManager,
  resolvePrincipal,
  resolveProjectPrincipal,
  resolveReader,
  resolveSecretBindingAdmin,
  resolveSecretReader,
  sessionVisibleTo,
} from './db-deps-principal';
import { authOf, connectorConnected, type ConnectorRow } from './db-deps-rows';
import { accountKeyOfWorkspace } from '../workspaces/rows';

export {
  composioConnectionMetadata,
  connectLinkEligibility,
} from './db-deps-connect';
export {
  makeDbGatewayDeps,
} from './db-deps-gateway';
export {
  projectSessionIdForProjectPrincipal,
  resolveTokenBoundSessionId,
} from './db-deps-principal';
export {
  composioConnectedAccountId,
  composioConnectionIsNoAuth,
} from './db-deps-rows';
import { assertNoProjectDataBoundary } from '../accounts/data-boundary';

export const dbConnectorRouterDeps: ConnectorRouterDeps = {
  attachmentStore: connectorAttachmentStore,
  resolvePrincipal,
  resolveProjectPrincipal,
  makeGatewayDeps: (principal) => makeDbGatewayDeps(principal),
  listCatalog,
  featureFlagEnabled: projectFeatureFlagEnabled,
  discordAvailable: discordConfigured,
  resolveAdmin,
  resolveConnectionsManager,
  resolveAccountHolder,
  sessionVisibleTo,
  resolveReader,
  resolveSecretReader,
  listConnectors,
  // The manual "Sync" button re-pulls catalogs unconditionally (force) — the
  // user is explicitly asking to refresh, e.g. an MCP server gained new tools.
  syncConnectors: (projectId, accountId) => {
    invalidateProjectMirror(projectId);
    return syncProjectConnectors(projectId, accountId, { force: true });
  },
  createConnector: async (projectId, accountId, draft, _actorUserId, writer) =>
    (await createComputerConnector(projectId, accountId, draft)) ??
    upsertConnectorInManifest(projectId, accountId, draft as unknown as ConnectorDraft, { writer }),
  deleteConnector: async (projectId, slug, writer) =>
    (await deleteComputerConnectorProfile(projectId, slug)) ??
    deleteConnectorFromManifest(projectId, slug, writer),
  setConnectorCredential: (projectId, slug, input) =>
    setConnectorCredentialShared(projectId, slug, input),
  setConnectorSecretBinding,
  resolveSecretBindingAdmin,
  deleteConnectorCredential: async (projectId, slug) => {
    const [row] = await db
      .select({ connectorId: connectors.connectorId })
      .from(connectors)
      .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
      .limit(1);
    if (!row) return { ok: false as const, error: 'connector not found', status: 404 };
    // The connector-level strategy gate is gone: the shared credential is a
    // project-wide credential on every connector, and this route already runs
    // behind project.connector.write.
    await deleteCredential(row.connectorId, null);
    return { ok: true as const };
  },
  setCredentialMode: (projectId, accountId, slug, mode, writer) =>
    setConnectorCredentialModeInManifest(projectId, accountId, slug, mode, writer),
  // @deprecated The route above it is an inert no-op; kept wired so the manifest
  // writer stays reachable if an operator ever needs it out of band.
  setAuthorizationStrategy: (projectId, accountId, slug, authorizationStrategy, writer) =>
    setConnectorAuthorizationStrategyInManifest(projectId, accountId, slug, authorizationStrategy, writer),
  setSensitive: async (projectId, accountId, slug, sensitive, writer) =>
    (await setComputerConnectorSensitive(projectId, accountId, slug, sensitive)) ??
    setConnectorSensitiveInManifest(projectId, accountId, slug, sensitive, writer),
  setConnectorName: async (projectId, accountId, slug, name, writer) =>
    (await setComputerConnectorName(projectId, accountId, slug, name)) ??
    setConnectorNameInManifest(projectId, accountId, slug, name, writer),
  getConnectorPolicies,
  getConnectorConfig,
  setConnectorPolicies: async (projectId, accountId, slug, policies, policySet, writer) =>
    policySet
      ? ((await policySetsUnsupportedFor(projectId, slug)) ??
        setConnectorPoliciesInManifest(
          projectId,
          accountId,
          slug,
          policies as Parameters<typeof setConnectorPoliciesInManifest>[3],
          policySet,
          writer,
        ))
      : ((await setComputerConnectorPolicies(projectId, accountId, slug, policies)) ??
        setConnectorPoliciesInManifest(
          projectId,
          accountId,
          slug,
          policies as Parameters<typeof setConnectorPoliciesInManifest>[3],
          null,
          writer,
        )),
  listConnectorPolicySets,
  upsertConnectorPolicySet: async (projectId, accountId, slug, name, description, policies, writer) =>
    (await policySetsUnsupportedFor(projectId, slug)) ??
    upsertConnectorPolicySetInManifest(projectId, accountId, slug, name, description, policies, writer),
  renameConnectorPolicySet: async (projectId, accountId, slug, from, to, writer) =>
    (await policySetsUnsupportedFor(projectId, slug)) ??
    renameConnectorPolicySetInManifest(projectId, accountId, slug, from, to, writer),
  deleteConnectorPolicySet: async (projectId, accountId, slug, name, writer) =>
    (await policySetsUnsupportedFor(projectId, slug)) ??
    deleteConnectorPolicySetInManifest(projectId, accountId, slug, name, writer),
  pipedreamConnect: pipedreamConfigured()
    ? async (projectId, slug, _userId, redirects) => {
        const conn = await loadPipedreamConnector(projectId, slug);
        if (!conn) return null;
        await assertNoProjectDataBoundary(projectId, 'connectors');
        const { connectUrl, token } = await pipedreamConnectUrl(
          projectId,
          slug,
          conn.app,
          null,
          redirects,
        );
        return { token, app: conn.app, connectUrl };
      }
    : undefined,
  pipedreamFinalize: pipedreamConfigured()
    ? async (projectId, slug, _userId) => {
        const conn = await loadPipedreamConnector(projectId, slug);
        if (!conn) return null;
        await assertNoProjectDataBoundary(projectId, 'connectors');
        const r = await finalizePipedreamConnection({
          projectId,
          slug,
          app: conn.app,
          connectorId: conn.connectorId,
          userId: null,
        });
        return { connected: r.connected, accountId: r.accountId };
      }
    : undefined,
  pipedreamWebhook: pipedreamConfigured()
    ? async (extUserId, sig) => {
        const rejected = { ok: false, connected: false } as const;
        if (!verifyWebhookSig(extUserId, sig)) return rejected;
        bindIntegrationPrincipal('pipedream');
        const [projectId, slug, identityId] = extUserId.split(':');
        if (!projectId || !slug) return rejected;
        const conn = await loadPipedreamConnector(projectId, slug);
        if (!conn) return rejected;
        if (identityId) {
          const [connection] = await db
            .select({
              connectionId: connectorConnections.connectionId,
              ownerType: connectorConnections.ownerType,
              ownerId: connectorConnections.ownerId,
            })
            .from(connectorConnections)
            .where(
              and(
                eq(connectorConnections.connectionId, identityId),
                eq(connectorConnections.projectId, projectId),
                eq(connectorConnections.connectorId, conn.connectorId),
              ),
            )
            .limit(1);
          if (
            connection &&
            connectionIsReachable({
              ownerType: connection.ownerType,
              ownerId: connection.ownerId,
              actingUserId: connection.ownerId ?? '',
              actingPrincipalIsServiceAccount: false,
              // Finishing this row's own authorization is not a use of it.
              audience: 'open',
            })
          ) {
            // Propagate `connected` — a finalize that found no account is NOT
            // an accepted webhook. Swallowing it here is what let every failed
            // finalize look like a success at the route.
            const authorized = await finalizePipedreamConnectionAuthorization({
              projectId,
              slug,
              app: conn.app,
              connectorId: conn.connectorId,
              connectionId: connection.connectionId,
              createdBy: null,
            });
            return { ok: true, connected: authorized.connected };
          }
          return rejected;
        }
        const shared = await finalizePipedreamConnection({
          projectId,
          slug,
          app: conn.app,
          connectorId: conn.connectorId,
          userId: null,
        });
        return { ok: true, connected: shared.connected };
      }
    : undefined,
  listPipedreamApps: pipedreamConfigured() ? (input) => pipedreamCatalogPage(input) : undefined,
  listPipedreamSections: pipedreamConfigured()
    ? (input) => pipedreamCatalogSections(input)
    : undefined,
  connectStatus: async () => {
    const composio = await loadComposioAdapter();
    const providers = [
      ...(composio?.composioConfigured?.() ? ['composio'] : []),
      ...(pipedreamConfigured() ? ['pipedream'] : []),
    ];
    return { configured: providers.length > 0, provider: providers[0] ?? null, providers };
  },
  listConnectToolkits: async (projectId, input) => {
    const composio = await loadComposioAdapter();
    if (composio?.composioConfigured?.() && composio.composioCatalogPage) {
      return composio.composioCatalogPage({ projectId, ...input });
    }
    // `/connect/toolkits` is the Composio surface. Never turn an unavailable
    // Composio deployment into an implicit Pipedream request. The legacy
    // Pipedream catalogue has explicit `/pipedream/apps` routes for deliberate
    // rollback use.
    return null;
  },
  listConnectSections: async (_projectId, input) => {
    const composio = await loadComposioAdapter();
    if (composio?.composioConfigured?.() && composio.composioCatalogSections) {
      return composio.composioCatalogSections(input);
    }
    // Same rule as `/connect/toolkits`: no silent Pipedream fallback.
    return null;
  },
  listSessionConnectRequests: async (projectId, sessionId, userId) => {
    const rows = await db
      .select({
        connector: connectors,
        connectionId: connectorConnections.connectionId,
        isDefault: connectorConnections.isDefault,
        metadata: connectorConnections.metadata,
        ownerType: connectorConnections.ownerType,
        ownerId: connectorConnections.ownerId,
        label: connectorConnections.label,
        status: connectorConnections.status,
      })
      .from(connectorConnections)
      .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
      .where(
        and(
          eq(connectorConnections.projectId, projectId),
          sql`(${connectorConnections.metadata}->>'requesting_session_id' = ${sessionId}
            or ${connectorConnections.metadata}->'connect_session_ids' ? ${sessionId})`,
        ),
      );
    const out: SessionConnectRequestRow[] = [];
    for (const row of rows) {
      // Another member's private account is theirs to sign in: it is not
      // listed to anyone else watching the session. A shared account is.
      if (row.ownerType === 'member' && row.ownerId !== userId) continue;
      if (row.ownerType !== 'member' && row.ownerType !== 'project') continue;
      if (row.status === 'revoked') continue;
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      const connected = await connectorConnected(row.connector, null, {
        connectionId: row.connectionId,
        isDefault: row.isDefault,
        metadata,
      });
      out.push({
        slug: row.connector.slug,
        name: row.connector.name?.trim() || row.connector.slug,
        app:
          typeof metadata.toolkit === 'string'
            ? metadata.toolkit
            : ((row.connector.config as Record<string, unknown> | null)?.app as string) ??
              row.connector.slug,
        provider: row.connector.providerType,
        connected,
        connection_id: row.connectionId,
        owner_type: row.ownerType,
        label: row.label,
        connected_as: connectedAsOf(metadata),
      });
    }
    return out;
  },
  listConnectorAccounts: async ({ projectId, slug, userId, sessionId, agentPrincipal }) => {
    const [session] = sessionId
      ? await db
          .select({ visibility: projectSessions.visibility })
          .from(projectSessions)
          .where(eq(projectSessions.sessionId, sessionId))
          .limit(1)
      : [];
    const projectAccountId = await accountKeyOfWorkspace(projectId);
    if (!projectAccountId) return [];
    const entitled = await listEntitledConnectorConnections({
      accountId: projectAccountId,
      projectId,
      alias: canonicalConnectorAlias(slug),
      actingUserId: userId,
      // An agent-principal credential with no session is never `private`.
      visibility: session?.visibility ?? (agentPrincipal ? 'project' : 'private'),
      agentPrincipal: agentPrincipal ?? null,
      includeNotConnected: true,
    });
    if (entitled.length === 0) return [];
    // The listing rule is Settings → Connectors' (`listedConnectorAccounts` in
    // @kortix/sdk): the server's empty shared slot is a placeholder, not an
    // account, and an account whose sign-in did not finish is listed so the
    // person finishes it instead of adding a second one.
    const [connectorRow] = await db
      .select({ providerType: connectors.providerType, config: connectors.config, authSecret: connectors.authSecret })
      .from(connectors)
      .where(eq(connectors.connectorId, entitled[0]!.connectorId))
      .limit(1);
    const credentialed = await connectionIdsWithCredentials(entitled.map((row) => row.connectionId));
    const views = entitled.map((connection) => ({
      connection,
      view: {
        connection_id: connection.connectionId,
        connector_alias: connection.alias,
        owner_type: connection.ownerType,
        owner_id: null,
        label: connection.label,
        status: connection.status,
        is_default: connection.isDefault,
        metadata: connection.metadata,
        // A shared account that runs on the key bound to the connector
        // (`kortix connectors secret`) holds no credential row of its own, yet
        // it is a real account, not the empty placeholder slot.
        authorized:
          connectionSignedIn(connection.metadata, credentialed.has(connection.connectionId)) ||
          (Boolean(connectorRow?.authSecret) && connection.ownerType === 'project' && connection.connected === true),
      } satisfies Connection,
    }));
    const slot = connectorRow
      ? emptyWorkspaceConnectionSlot(
          {
            provider: connectorRow.providerType as AdminConnector['provider'],
            requestAuthType: authOf(connectorRow as ConnectorRow).auth.type as AdminConnector['requestAuthType'],
          },
          views.map((item) => item.view),
        )
      : null;
    return views
      .filter((item) => item.view !== slot)
      // A call runs as the first connected account: those lead, in resolution order.
      .sort((a, b) => Number(b.connection.connected !== false) - Number(a.connection.connected !== false))
      .map(({ connection }) => ({
        connection_id: connection.connectionId,
        label: connection.label,
        owner_type: connection.ownerType,
        is_default: connection.isDefault,
        status: connection.connected === false ? ('sign_in_not_finished' as const) : ('connected' as const),
        connected_as: connectedAsOf(connection.metadata),
        credential_rejected_at: credentialRejectedAt(connection.metadata),
      }));
  },
  mintConnectorConnectLink: async ({ projectId, slug, userId, sessionId }) => {
    const eligibility = await connectLinkEligibility(projectId, canonicalConnectorAlias(slug));
    // No hosted page (raw http/mcp/graphql connector, or no provider app bound)
    // means no link exists to hand over. The denial still names the connector.
    if (!eligibility.ok) return null;
    const composio = await loadComposioAdapter();
    // An `mcp` connector's hosted page is Kortix's own OAuth sign-in: it needs
    // no managed provider, so a self-host with no Composio/Pipedream keys still
    // mints its link (KRTX-4640; the /connect-requests route applies the same
    // exception). Composio/Pipedream links stay gated on their provider.
    if (
      connectLinkNeedsManagedProvider(eligibility.providerType) &&
      !(composio?.composioConfigured?.() ?? false) &&
      !pipedreamConfigured()
    ) return null;
    // The denial's remedy is always "authorize YOURSELF": the human reading it
    // is the one who can, and a shared account is a deliberate admin choice made
    // from settings. A link with no member behind it would resolve to nobody.
    if (!userId) return null;
    const { mintSetupLink } = await import('../setup-links/token');
    const { token } = mintSetupLink(projectId, {
      kind: 'connector',
      slug: canonicalConnectorAlias(slug),
      app: eligibility.app,
      uid: userId,
      sid: sessionId,
      owner: 'me',
    });
    return `${(config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')}/connect/${token}`;
  },
  connectorConnect: async (projectId, slug, userId, redirects, requestingSessionId, owner) => {
    const connectOwner: ConnectorConnectOwner = owner ?? 'me';
    const conn = await loadComposioConnector(projectId, slug);
    if (conn) {
      // Composio runs in the United States (accounts/data-boundary.ts).
      await assertNoProjectDataBoundary(projectId, 'connectors');
      const composio = await loadComposioAdapter();
      if (!composio?.composioConfigured?.()) return null;
      // WHICH connection this authorization lands on is the CALLER's explicit
      // choice, not a property of the connector:
      //
      // `me`      → the caller's own member connection.
      // `project` → the canonical project-default connection sync already
      //             created. Reuse it rather than inserting a second row, which
      //             violates idx_connector_connections_default_project.
      //
      // The `me` branch used to `return null` for any connector whose strategy
      // was not `user`, which is why a private account had no connect flow
      // anywhere in the product: no link could be minted, so the session card
      // had nothing to offer and the user was simply stuck.
      if (connectOwner === 'me' && !userId) return null;
      const connectionId =
        connectOwner === 'me'
          ? await ensureMemberConnection({
              projectId,
              connectorId: conn.connectorId,
              userId,
            })
          : await ensureDefaultConnection({
              projectId,
              connectorId: conn.connectorId,
            });
      const [previousRow] = await db
        .select({ metadata: connectorConnections.metadata })
        .from(connectorConnections)
        .where(eq(connectorConnections.connectionId, connectionId))
        .limit(1);
      const previous = (previousRow?.metadata ?? {}) as Record<string, unknown>;
      // Starting an authorization is not a reconnect: the `start` authority
      // leaves a revoked account revoked until the sign-in completes
      // (connectors/connection-status.ts `ConnectAuthority`).
      // INVARIANT (2026-09-16, account_required rule): never set is_default
      // here — an auto-authorized account is not a deliberately pinned one.
      // `connectorFinalize` below finds this row back by recency
      // (`updatedAt`), not by `is_default`, so dropping this never breaks
      // the handshake.
      // Clear any previous account binding before authorization starts.
      // Pending rows stay active because the DB enum has no needs_auth
      // value. The gateway still fails closed on missing auth metadata.
      await connectConnection(connectionId, {
        metadata: composioMetadataWrite({
          ...rowMetadata(previous),
          provider: 'composio',
          toolkit: conn.app,
          requesting_session_id: requestingSessionId ?? readRequestingSessionId(previous),
        }, false, !requestingSessionId),
        updatedAt: sql`now()`,
      });
      const stableUserId = composioStableUserId(connectionId);
      // An agent's raw link (`kortix connectors connect`) opens no Kortix
      // page, so nothing finished the sign-in when the person came back
      // (2026-11-11 audit: 33% of Composio connects completed). The person now
      // returns to the setup-link page, which finalizes on load, and a
      // bounded server poll finishes it even when they close the tab.
      const agentStarted = Boolean(requestingSessionId) && Boolean(userId);
      const returnRedirects =
        agentStarted && !redirects?.success
          ? {
              ...redirects,
              success: await agentConnectReturnUrl({
                projectId,
                slug: canonicalConnectorAlias(slug),
                app: conn.app,
                userId,
                sessionId: requestingSessionId!,
                owner: connectOwner,
              }),
            }
          : redirects;
      const result = await composio.composioConnectUrl({
        projectId,
        slug,
        app: conn.app,
        connectionId,
        stableUserId,
        redirects: returnRedirects,
      });
      if (agentStarted && result.connectUrl) {
        const { watchConnectorCompletion } = await import('../setup-links/connector-completion-watch');
        watchConnectorCompletion({
          projectId,
          slug,
          app: conn.app,
          sid: requestingSessionId ?? null,
          uid: userId,
          owner: connectOwner,
        });
      }
      await connectConnection(connectionId, {
        metadata: composioMetadataWrite(composioConnectionMetadata({
          toolkit: conn.app,
          stableUserId,
          sessionId: result.sessionId,
          authRequestId: result.authRequestId,
          connectedAccountId: result.connectedAccountId,
          isNoAuth: result.isNoAuth,
          requestingSessionId,
          previous,
          // An already-active account kept its identity. A new authorization
          // has none until finalize probes it.
          connectedAs:
            result.connectedAccountId &&
            result.connectedAccountId === previous.connected_account_id
              ? connectedAsOf(previous)
              : null,
        }), result.connected, !requestingSessionId),
      });
      return {
        provider: 'composio',
        app: conn.app,
        connectUrl: result.connectUrl,
        requestId: result.authRequestId,
        sessionId: result.sessionId,
        connectionId,
        connected: result.connected,
        isNoAuth: result.isNoAuth,
      };
    }
    const mcp = await loadMcpConnector(projectId, slug);
    if (mcp) {
      // A server with nothing to sign in to is usable now: answer that, and
      // never create an account row a refused sign-in would leave behind.
      if (!mcp.needsSignIn) {
        return { provider: 'mcp', app: mcpAppForUrl(mcp.url)?.slug ?? slug, connected: true, isNoAuth: true };
      }
      // A key-based server (`api_key`, `custom`, `basic`, …) takes the key the
      // person saves, never an OAuth token: answer that, and create no account
      // row a sign-in would leave behind empty.
      if (!mcp.signInFits) {
        return {
          provider: 'mcp',
          app: mcpAppForUrl(mcp.url)?.slug ?? slug,
          connected: false,
          needsCredential: true,
          authType: mcp.authType,
        };
      }
      // Kortix runs the sign-in itself: the link is the provider's consent page,
      // and the OAuth callback stores the token on the connection.
      if (!userId) return null;
      const connectionId =
        connectOwner === 'me'
          ? await ensureMemberConnection({ projectId, connectorId: mcp.connectorId, userId })
          : await ensureDefaultConnection({ projectId, connectorId: mcp.connectorId });
      await mergeRequestingSession(connectionId, requestingSessionId);
      const connectUrl = await startConnectionSignIn({
        identity: { accountId: mcp.accountId, projectId, connectorId: mcp.connectorId, connectionId },
        initiatedBy: userId,
        redirects,
      });
      if (!connectUrl) return null;
      return { provider: 'mcp', app: mcpAppForUrl(mcp.url)?.slug ?? slug, connectUrl, connectionId };
    }
    if (!pipedreamConfigured()) return null;
    const pipedream = await loadPipedreamConnector(projectId, slug);
    if (!pipedream) return null;
    // Pipedream runs in the United States (accounts/data-boundary.ts).
    await assertNoProjectDataBoundary(projectId, 'connectors');
    // Legacy Pipedream path: its hosted flow only ever authorized the ONE shared
    // project account (`pipedreamConnectUrl(..., null)` — no external user id).
    // A private account there needs a per-member external id, which this path
    // has never minted, so `me` is refused rather than silently answered with
    // the shared account.
    if (connectOwner === 'me') return null;
    const { connectUrl, token } = await pipedreamConnectUrl(projectId, slug, pipedream.app, null, redirects);
    await mergeRequestingSession(
      await ensureDefaultConnection({ projectId, connectorId: pipedream.connectorId }),
      requestingSessionId,
    );
    return { provider: 'pipedream', token, app: pipedream.app, connectUrl };
  },
  connectorFinalize: async (projectId, slug, _userId, selector, owner) => {
    const finalizeOwner: ConnectorConnectOwner = owner ?? 'me';
    const conn = await loadComposioConnector(projectId, slug);
    if (conn) {
      // Composio runs in the United States (accounts/data-boundary.ts).
      await assertNoProjectDataBoundary(projectId, 'connectors');
      // Finalize the connection the START created, so it honors the owner the
      // link recorded. Hard-requiring a project-owned row here is what made a
      // completed private authorization resolve to nothing.
      if (finalizeOwner === 'me' && !_userId) return null;
      const composio = await loadComposioAdapter();
      if (!composio?.composioConfigured?.()) return null;
      const [connection] = await db
        .select({ connectionId: connectorConnections.connectionId, metadata: connectorConnections.metadata })
        .from(connectorConnections)
        .where(
          and(
            eq(connectorConnections.accountId, conn.accountId),
            eq(connectorConnections.projectId, projectId),
            eq(connectorConnections.connectorId, conn.connectorId),
            finalizeOwner === 'me'
              ? and(
                  eq(connectorConnections.ownerType, 'member'),
                  eq(connectorConnections.ownerId, _userId ?? ''),
                )
              : and(
                  eq(connectorConnections.ownerType, 'project'),
                  isNull(connectorConnections.ownerId),
                ),
            ...(selector?.connectionId
              ? [eq(connectorConnections.connectionId, selector.connectionId)]
              : []),
          ),
        )
        // No explicit connectionId: find the connection the matching `connect`
        // call just started. INVARIANT (2026-09-16, account_required rule):
        // that row is never marked `is_default` (a Composio authorization is
        // never a deliberate pin), so this can no longer key off `is_default` —
        // `connectorConnect`'s two updates both touch `updatedAt`, so the most
        // recently touched row in this owner scope IS the one just started.
        .orderBy(desc(connectorConnections.updatedAt))
        .limit(1);
      if (selector?.connectionId && !connection) throw new HTTPException(404, { message: 'connector connection not found' });
      if (!connection) return { provider: 'composio', connected: false };
      const metadata = (connection.metadata ?? {}) as Record<string, unknown>;
      const sessionId = typeof metadata.session_id === 'string' ? metadata.session_id : '';
      const authRequestId = typeof metadata.auth_request_id === 'string' ? metadata.auth_request_id : undefined;
      const expectedConnectedAccountId = typeof metadata.connected_account_id === 'string' ? metadata.connected_account_id : undefined;
      const requestingSessionId = readRequestingSessionId(metadata);
      if (selector?.requestId && selector.requestId !== authRequestId) {
        throw new HTTPException(409, { message: 'authorization request does not match connection' });
      }
      if (!sessionId) return { provider: 'composio', connected: false, connectionId: connection.connectionId };
      const stableUserId = composioStableUserId(connection.connectionId);
      const result = await composio.finalizeComposioConnection({
        projectId,
        slug,
        app: conn.app,
        connectionId: connection.connectionId,
        stableUserId,
        sessionId,
        authRequestId,
        expectedConnectedAccountId,
      });
      const connectedAccountId = result.connectedAccountId ?? expectedConnectedAccountId;
      const connectedAs = result.connected
        ? await resolveConnectedAs({
            previous: metadata,
            connectedAccountId,
            isNoAuth: result.isNoAuth,
            probe: () =>
              composio.probeComposioIdentity
                ? composio.probeComposioIdentity({
                    app: conn.app,
                    sessionId: result.sessionId,
                    connectedAccountId: connectedAccountId!,
                  })
                : Promise.resolve(null),
          })
        : null;
      // An in-flight completion (connectors/connection-status.ts): a revoke
      // that landed while the person was signing in wins, and the account
      // stays revoked. An incomplete authorization is a retryable needs-auth
      // state: the gateway derives it from metadata and rejects execution
      // until an account id exists or the toolkit is explicitly no-auth.
      const live = await completeConnection(connection.connectionId, null, {
        metadata: composioMetadataWrite(composioConnectionMetadata({
          toolkit: conn.app,
          stableUserId,
          sessionId: result.sessionId,
          authRequestId: result.authRequestId ?? authRequestId,
          connectedAccountId,
          isNoAuth: result.isNoAuth,
          requestingSessionId,
          previous: metadata,
          connectedAs,
        }), result.connected, true),
      });
      if (!live) return { provider: 'composio', connected: false };
      // The agent that minted the link is blocked waiting on this. Tell it the
      // account landed so it resumes instead of posting a second link next run.
      // Fire-and-forget: the credential is already saved, and a notification
      // failure must never turn a successful connect into an error.
      // A generic default label ("Private connection", the connector name)
      // becomes the identity, so the account list shows WHO each row is.
      const label = connectedAs
        ? await relabelToIdentity({ connectionId: connection.connectionId, identity: connectedAs })
        : null;
      if (result.connected && requestingSessionId) {
        void notifyConnectorSession(requestingSessionId, projectId, _userId ?? null, slug, conn.app);
      }
      return {
        provider: 'composio',
        connected: result.connected,
        accountId: result.connectedAccountId,
        connectionId: connection.connectionId,
        isNoAuth: result.isNoAuth,
        connectedAs,
        ...(label ? { label } : {}),
      };
    }
    const mcp = await loadMcpConnector(projectId, slug);
    if (mcp) {
      if (finalizeOwner === 'me' && !_userId) return null;
      // The row `connectorConnect` started on, resolved the same way, never "the
      // most recently touched": a start updates no row unless a session asked.
      const connectionId =
        selector?.connectionId ??
        (finalizeOwner === 'me'
          ? await ensureMemberConnection({ projectId, connectorId: mcp.connectorId, userId: _userId! })
          : await defaultConnectionIdForConnector(mcp.connectorId));
      if (!connectionId) return { provider: 'mcp', connected: false };
      const [connection] = await db
        .select({ connectionId: connectorConnections.connectionId })
        .from(connectorConnections)
        .where(
          and(
            eq(connectorConnections.connectorId, mcp.connectorId),
            eq(connectorConnections.connectionId, connectionId),
            finalizeOwner === 'me'
              ? and(eq(connectorConnections.ownerType, 'member'), eq(connectorConnections.ownerId, _userId ?? ''))
              : and(eq(connectorConnections.ownerType, 'project'), isNull(connectorConnections.ownerId)),
          ),
        )
        .limit(1);
      if (!connection) {
        if (selector?.connectionId) throw new HTTPException(404, { message: 'connector connection not found' });
        return { provider: 'mcp', connected: false };
      }
      const connected = (await oauth2ConnectionStatus(connection.connectionId)).status === 'active';
      if (connected) {
        // Told once: only the call that clears the waiting session notifies it.
        const waiting = await takeRequestingSession(connection.connectionId);
        if (waiting) void notifyConnectorSession(waiting, projectId, _userId ?? null, slug, mcpAppForUrl(mcp.url)?.slug ?? slug);
      }
      return { provider: 'mcp', connected, connectionId: connection.connectionId };
    }
    if (!pipedreamConfigured()) return null;
    const pipedream = await loadPipedreamConnector(projectId, slug);
    if (!pipedream) return null;
    // Pipedream runs in the United States (accounts/data-boundary.ts).
    await assertNoProjectDataBoundary(projectId, 'connectors');
    // Mirrors `connectorConnect`: the legacy Pipedream hosted flow only ever
    // authorized the shared project account.
    if (finalizeOwner === 'me') return null;
    const r = await finalizePipedreamConnection({
      projectId,
      slug,
      app: pipedream.app,
      connectorId: pipedream.connectorId,
      userId: null,
    });
    if (r.connected) {
      // INVARIANT (2026-09-16, account_required rule): the row `connectorConnect`
      // primed via `ensureDefaultConnection` is never marked `is_default`
      // itself — `defaultConnectionIdForConnector` still finds it (pinned, or
      // the connector's sole project row), which is exactly the resolution the
      // legacy Pipedream hosted flow (project-account-only) needs here.
      const defaultConnectionId = await defaultConnectionIdForConnector(pipedream.connectorId);
      const [row] = defaultConnectionId
        ? await db
            .select({ metadata: connectorConnections.metadata })
            .from(connectorConnections)
            .where(eq(connectorConnections.connectionId, defaultConnectionId))
            .limit(1)
        : [];
      const waiting = readRequestingSessionId(row?.metadata);
      if (waiting) void notifyConnectorSession(waiting, projectId, _userId ?? null, slug, pipedream.app);
    }
    return { provider: 'pipedream', connected: r.connected, accountId: r.accountId };
  },
  discoverConnectorAuth: discoverDraftConnectorAuth,
  listDiscoverConnectors: async (input) => ({ ...(await kortixMcpCatalog.list(input)), degraded: catalogDegraded() }),
  catalogDirectIds: () => connectorCatalogDirectIds(),
  catalogDirectMcpUrls: () => connectorCatalogDirectMcpUrls(),
  listDiscoverSections: async (input) => ({ ...(await kortixMcpCatalog.sections(input)), degraded: catalogDegraded() }),
  isAgentCaller: (c) => isProjectSessionPrincipal(c),
  catalogPublishesMcpUrl: (url) => catalogPublishesMcpUrl(url).catch(() => false),
  customConnectorSetupUrl: (projectId, draft) => {
    const query = new URLSearchParams({ tab: 'browse', custom: '1' });
    for (const key of ['provider', 'url', 'transport', 'endpoint', 'spec', 'baseUrl', 'name'] as const) {
      if (typeof draft[key] === 'string' && draft[key]) query.set(key === 'baseUrl' ? 'base_url' : key, draft[key] as string);
    }
    return `${(config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')}/workspaces/${projectId}/admin/connectors?${query}`;
  },
  listConnectorIdentities: async (projectId) =>
    (
      await db
        .select({ slug: connectors.slug, provider: connectors.providerType, config: connectors.config })
        .from(connectors)
        .where(eq(connectors.projectId, projectId))
        // The oldest profile of a way is the one an install answers as `existing`.
        .orderBy(asc(connectors.createdAt), asc(connectors.slug))
    ).map((row) => ({ slug: row.slug, identity: connectorIdentity({ provider: row.provider, ...(row.config as Record<string, string>) }) })),
  discoverConnectorTools: (variant) => catalogTools(variant),
  getDiscoverConnector: (id) => kortixMcpCatalog.detail(id),
  getProjectPolicies: getProjectPoliciesFromManifest,
  getRulesMatrix: rulesMatrixFromManifest,
  getConnectorAgentReach: connectorAgentReach,
  setProjectPolicies: (projectId, accountId, policies, defaultMode, writer) =>
    setProjectPoliciesInManifest(projectId, accountId, policies, defaultMode, writer),
};

/**
 * One connector's shared accounts with their allowlists, and the shared
 * accounts each agent may use in EVERY session of the agent. The second answer
 * is the gateway's own resolution (`listEntitledConnectorConnections`) for an
 * unattended run of that agent: its service account, no person behind it, a
 * shared session. A private account (or a shared one allowlisted to a person)
 * reaches an agent only in that person's private session, so it is counted,
 * never credited to the agent.
 */
async function connectorAgentReach(
  projectId: string,
  slug: string,
  agents: readonly string[],
): Promise<ConnectorAgentReach | null> {
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return null;
  const alias = canonicalConnectorAlias(slug);
  const [connector] = await db
    .select({
      connectorId: connectors.connectorId,
      projectId: connectors.projectId,
      slug: connectors.slug,
      name: connectors.name,
      providerType: connectors.providerType,
      config: connectors.config,
      enabled: connectors.enabled,
      status: connectors.status,
    })
    .from(connectors)
    .where(and(eq(connectors.accountId, accountId), eq(connectors.projectId, projectId), eq(connectors.slug, alias)))
    .limit(1);
  // Declared in kortix.yaml, not synced yet: no account, nobody can call it.
  if (!connector) return { accounts: [], private_accounts: 0, reachable: {} };
  const rows = await db
    .select({
      connectionId: connectorConnections.connectionId,
      label: connectorConnections.label,
      isDefault: connectorConnections.isDefault,
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      status: connectorConnections.status,
      metadata: connectorConnections.metadata,
    })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.connectorId, connector.connectorId), eq(connectorConnections.status, 'active')))
    .orderBy(desc(connectorConnections.isDefault), asc(connectorConnections.label));
  const [identities, grants] = await Promise.all([
    serviceAccountsRepo.listAgentServiceAccounts(accountId),
    iamAuthorize.loadObjectGrants(projectId, 'connection'),
  ]);
  const agentIdOf = new Map<string, string>();
  const agentNameOf = new Map<string, string>();
  for (const identity of identities) {
    if (identity.projectId !== projectId || !identity.agentName) continue;
    agentIdOf.set(identity.agentName, identity.serviceAccountId);
    agentNameOf.set(identity.serviceAccountId, identity.agentName);
  }
  const accounts: ConnectorAccountAudience[] = [];
  for (const row of rows) {
    if (row.ownerType !== 'project') continue;
    const audience = grants.get(row.connectionId) ?? [];
    const everyone = audience.length === 0 || audience.some((grant) => grant.principalType === 'project');
    const agentGrants = audience.filter((grant) => grant.principalType === 'service_account');
    accounts.push({
      connection_id: row.connectionId,
      label: row.label,
      is_default: row.isDefault,
      connected: await connectorConnectionIsConnected({ connector, connection: { ...row, metadata: row.metadata ?? {} } }),
      shared_with_everyone: everyone,
      // A deleted agent's grant names nobody: it stays a grant, under no name.
      allowed_agents: everyone ? [] : agentGrants.flatMap((grant) => agentNameOf.get(grant.principalId) ?? []).sort(),
      allowed_people: everyone ? 0 : audience.length - agentGrants.length,
    });
  }
  const reachable: Record<string, string[]> = {};
  for (const agent of agents) {
    const entitled = await listEntitledConnectorConnections({
      accountId,
      projectId,
      alias,
      connectorRow: connector,
      visibility: 'project',
      agentPrincipal: { onBehalfOfUserId: null, agentId: agentIdOf.get(agent) ?? null },
      includeNotConnected: true,
    });
    reachable[agent] = entitled.filter((row) => row.ownerType === 'project').map((row) => row.connectionId);
  }
  return {
    accounts,
    private_accounts: rows.filter((row) => row.ownerType === 'member').length,
    reachable,
  };
}

/**
 * Where the provider sends the person after an agent-started sign-in: the
 * setup-link page for the same connector and session, which finalizes on load
 * (`?returned=1`) and says who the account is. 7-day token, as every link.
 */
async function agentConnectReturnUrl(input: {
  projectId: string;
  slug: string;
  app: string;
  userId: string;
  sessionId: string;
  owner: ConnectorConnectOwner;
}): Promise<string> {
  const { mintSetupLink } = await import('../setup-links/token');
  const { token } = mintSetupLink(input.projectId, {
    kind: 'connector',
    slug: input.slug,
    app: input.app,
    uid: input.userId,
    sid: input.sessionId,
    owner: input.owner,
  });
  return `${(config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')}/connect/${token}?returned=1`;
}
