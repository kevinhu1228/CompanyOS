/**
 * One click on an app in onboarding: add it to the project as a connector,
 * then sign in to it as the project's shared account.
 *
 * The popup opens first, inside the click, before any request: a browser only
 * allows a popup that opens synchronously from a user action. So the connector
 * is created inside the flow's `start`, after the popup is already open.
 */

import {
  listConnections,
  connectorConnect,
  connectorFinalize,
  createConnector,
  getConnectionOAuth2Status,
  type OAuth2ConnectionStatus,
  type ConnectorConnectResult,
  type ConnectorDraftInput,
  type ConnectorFinalizeResult,
} from '@kortix/sdk';

import {
  buildEasyConnectConnectorDraft,
  connectorSyncErrorForSlug,
  proposeConnectorConnectionSlug,
  randomConnectorSlugSuffix,
} from '../../../customize/sections/connector-connection-form';
import { addMcpServer, type AddMcpServerDeps } from '../../../customize/connectors/add-mcp/add-mcp-server';
import { sdkAddMcpServerDeps } from '../../../customize/connectors/add-mcp/add-mcp-server-deps';
import { runConnectLinkFlow, type ConnectLinkFlowOptions } from '../../../internal/hooks/connectors/use-connect-link';
import { toolConnectSteps } from '../../../internal/hooks/connectors/use-tool-connect';

export interface CatalogApp {
  slug: string;
  name: string;
  provider: 'composio' | 'pipedream';
}

export interface ConnectAppDeps {
  create: (projectId: string, draft: ConnectorDraftInput) => Promise<unknown>;
  start: () => Promise<ConnectorConnectResult>;
  finalize: () => Promise<ConnectorFinalizeResult>;
  abandon?: () => Promise<void>;
  runFlow: (
    start: () => Promise<ConnectorConnectResult>,
    finalize: () => Promise<ConnectorFinalizeResult>,
    options?: ConnectLinkFlowOptions,
  ) => Promise<{ connected: true }>;
}

/** The connector slug for an app: the one a first attempt chose, else a new one. */
export function connectionSlugFor(
  app: Pick<CatalogApp, 'name'>,
  previous: string | undefined,
  existingSlugs: readonly string[],
  random: () => string = randomConnectorSlugSuffix,
): string {
  return previous ?? proposeConnectorConnectionSlug(app.name, existingSlugs, random);
}

export function sdkConnectAppDeps(projectId: string, connectorSlug: string): ConnectAppDeps {
  const steps = toolConnectSteps(projectId, connectorSlug, {
    list: listConnections,
    connectProject: connectorConnect,
    finalizeProject: connectorFinalize,
  });
  return {
    create: createConnector,
    start: steps.start,
    finalize: steps.finalize,
    abandon: steps.abandon,
    runFlow: runConnectLinkFlow,
  };
}

/**
 * Resolves once the account is connected. Rejects when the popup closes, the
 * sign-in fails, or the manifest refuses the connector. `onCreated` fires as
 * soon as the connector exists, so a retry reuses it instead of adding a
 * second one.
 */
export async function connectApp(
  input: { projectId: string; app: CatalogApp; connectorSlug: string; created: boolean },
  deps: ConnectAppDeps = sdkConnectAppDeps(input.projectId, input.connectorSlug),
  onCreated?: () => void,
): Promise<void> {
  const { projectId, app, connectorSlug, created } = input;
  await deps.runFlow(async () => {
    if (!created) {
      const draft = buildEasyConnectConnectorDraft(app, { name: app.name, slug: connectorSlug });
      const result = (await deps.create(projectId, draft)) as Parameters<
        typeof connectorSyncErrorForSlug
      >[0];
      const syncError = connectorSyncErrorForSlug(result ?? {}, connectorSlug);
      if (syncError) throw new Error(syncError);
      onCreated?.();
    }
    return deps.start();
  }, deps.finalize, { abandon: deps.abandon });
}

/**
 * How the onboarding apps step connects a catalogue app in place, or `null`
 * when it cannot: a managed app signs in through Composio, a Kortix catalogue
 * app (or any one-click server) signs in to the vendor's own MCP server. The
 * step lists only apps with a route, so no row sends the person to Settings.
 */
export type OnboardingConnectRoute =
  | { kind: 'composio'; slug: string; name: string }
  | { kind: 'mcp'; url: string; name: string };

export function onboardingConnectRoute(connector: {
  kind: string;
  slug: string;
  name: string;
  mcpUrl?: string;
  oneClick?: boolean;
  composio?: { slug: string; name: string };
}): OnboardingConnectRoute | null {
  if (connector.kind === 'composio') {
    return {
      kind: 'composio',
      slug: connector.composio?.slug ?? connector.slug,
      name: connector.composio?.name ?? connector.name,
    };
  }
  if (connector.kind === 'mcp' && connector.mcpUrl && connector.oneClick === true) {
    return { kind: 'mcp', url: connector.mcpUrl, name: connector.name };
  }
  return null;
}

export interface ConnectMcpAppDeps {
  /** Adds the connector and its shared account (`addMcpServer`'s deps). */
  mcp: AddMcpServerDeps;
  /** The account's OAuth state: `active` once the sign-in stored a token. */
  oauthStatus: (projectId: string, connectionId: string) => Promise<OAuth2ConnectionStatus>;
  runFlow: ConnectAppDeps['runFlow'];
}

export function sdkConnectMcpAppDeps(): ConnectMcpAppDeps {
  return {
    mcp: sdkAddMcpServerDeps(null),
    oauthStatus: getConnectionOAuth2Status,
    runFlow: runConnectLinkFlow,
  };
}

/** Thrown when the server has no one-click sign-in: its credential is entered in Settings. */
export class McpSignInUnavailableError extends Error {
  constructor(reason: string | null) {
    super(reason ?? 'This app has no one-click sign-in.');
    this.name = 'McpSignInUnavailableError';
  }
}

/** Thrown when the provider sent the person back without a token (denied, or the exchange failed). */
export class McpSignInFailedError extends Error {
  constructor(code: string | null | undefined) {
    super(code ? `Sign-in failed (${code}).` : 'Sign-in failed.');
    this.name = 'McpSignInFailedError';
  }
}

/** Where the provider returns the popup: the bare result frame, never a Settings page. */
export function connectReturnUrl(origin: string): string {
  return `${origin}/connect/done`;
}

/**
 * One click on a Kortix catalogue app in onboarding: add the vendor's MCP
 * server as a project connector (`addMcpServer`, audience `project`), then
 * sign its shared account in, in a popup. Same popup contract as `connectApp`:
 * the window opens inside the click, the connector is created inside `start`,
 * and the flow resolves once a new token is stored. `onCreated` fires once
 * the connector exists, so a retry passes `existingSlug` and signs in the
 * same connector. The provider returns the popup to `/connect/done`.
 */
export async function connectMcpApp(
  input: {
    projectId: string;
    app: { name: string; url: string };
    /** The connector to sign in. Absent: add one under `connectorSlug`. */
    existingSlug?: string;
    connectorSlug: string;
    takenSlugs: readonly string[];
    returnUrl: string;
  },
  deps: ConnectMcpAppDeps = sdkConnectMcpAppDeps(),
  onCreated?: (slug: string) => void,
): Promise<void> {
  const { projectId, app, existingSlug, connectorSlug, takenSlugs, returnUrl } = input;
  // The account `start` signs in, and the token it held before: done means a
  // new token, not one left from an earlier attempt.
  const account: { id: string | null; tokenBefore: string | null; pending: boolean } = {
    id: null,
    tokenBefore: null,
    pending: false,
  };
  const tokenOf = (status: OAuth2ConnectionStatus | null) =>
    status?.status === 'active' ? (status.expires_at ?? 'active') : null;
  await deps.runFlow(
    async () => {
      let signInUrl: string | null;
      let reason: string | null = null;
      if (existingSlug) {
        const connectionId = (await deps.mcp.projectAccount(projectId, existingSlug, app.name)).connection_id;
        account.id = connectionId;
        account.tokenBefore = tokenOf(await deps.oauthStatus(projectId, connectionId).catch(() => null));
        try {
          signInUrl = await deps.mcp.startSignIn(projectId, connectionId, returnUrl);
        } catch (error) {
          signInUrl = null;
          reason = error instanceof Error ? error.message : String(error);
        }
      } else {
        const added = await addMcpServer(
          projectId,
          {
            url: app.url,
            appName: app.name,
            slug: connectorSlug,
            signIn: true,
            audience: 'project',
            takenSlugs,
            returnUrl: () => returnUrl,
          },
          deps.mcp,
        );
        account.id = added.connectionId;
        onCreated?.(added.slug);
        signInUrl = added.signInUrl;
        reason = added.signInError ?? added.syncError;
      }
      if (!signInUrl) throw new McpSignInUnavailableError(reason);
      return { connectionId: account.id, connectUrl: signInUrl };
    },
    async () => {
      const connectionId = account.id;
      if (!connectionId) return { connected: false };
      const status = await deps.oauthStatus(projectId, connectionId);
      if (status.status === 'pending') account.pending = true;
      // The provider sent the popup back without a token: stop waiting.
      if (status.status === 'error' && account.pending) throw new McpSignInFailedError(status.error_code);
      const token = tokenOf(status);
      return { connected: token !== null && token !== account.tokenBefore, connectionId };
    },
  );
}
