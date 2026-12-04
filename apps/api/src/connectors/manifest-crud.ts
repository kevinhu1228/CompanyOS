import { assertGitHostingConnectionsUnreferenced } from '../shared/git-hosting-dependency';
import { kortixAgentServiceForUrl, reservedKortixAgentSlugRefusal } from './kortix-agent/host';
import type { UpdateConnectionCredentialInput } from '@kortix/api-contract';
import { connectorConnections, connectors, projectSessionConnectorBindings } from '@kortix/db';
/**
 * Connector CRUD that round-trips `kortix.yaml` — the web UI "Add connector"
 * flow (mirrors triggers). The manifest holds the connector definition.
 * Credential MODE is always `shared` (`per_user` — each member brings their
 * own — was removed 2026-07-05). Connectors are project-wide visible — the only ACCESS
 * gate is the agent-side `agents.<name>.connectors` grant (declared in git, on
 * the agent, not the connector). Credentials live in the split store.
 */
import { sql, and, eq } from 'drizzle-orm';
import {
  type ConnectorAuthorizationStrategy,
  type ConnectorSpec,
  RESERVED_CONNECTOR_SLUGS,
  RESERVED_SLUG_PROVIDERS,
  extractConnectors,
} from '../projects/connectors';
import { withProjectGitAuth } from '../projects/lib/git';
import { servedConfigVolumeHead, type ConfigWriterRef } from '../projects/surface';
import { db, withDbTransaction } from '../shared/db';
import { featureDisabledBody } from '../feature-flags/gate';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { defaultConnectionIdForConnector, upsertCredential, upsertOAuth2Credential } from './credentials';
import { rematerializeCatalogAfterCredentialUpdate, syncProjectConnectors } from './sync';
import {
  type CrudResult,
  type EditableManifest,
  loadRow,
  mutateProjectConnectorManifest,
  mutateManifestWithRetry,
} from './manifest-mutation';
import { agentBlocks, connectorEntries, readRulesManifest, rewriteAgentPolicySet } from './manifest-policies';
export type { CrudResult, EditableManifest } from './manifest-mutation';

export interface ConnectorDraft {
  slug: string;
  name?: string;
  provider:
    | 'composio'
    | 'pipedream'
    | 'mcp'
    | 'openapi'
    | 'postman'
    | 'graphql'
    | 'http'
    | 'channel';
  /** Refuse to update an existing slug. */
  create_only?: boolean;
  platform?: 'slack' | 'email' | 'phone';
  app?: string;
  account?: string;
  url?: string;
  transport?: 'http' | 'sse';
  endpoint?: string;
  baseUrl?: string;
  spec?: string;
  /** Credential storage mode. `shared` is the only mode (`per_user` was
   *  removed 2026-07-05) — accepted for back-compat callers but never emitted
   *  into the manifest, since `shared` is already the implicit default. */
  credential?: 'shared';
  /** Exclusive owner model for connections under this connector. */
  authorization_strategy?: ConnectorAuthorizationStrategy;
  auth?: {
    type?:
      | 'none'
      | 'bearer'
      | 'basic'
      | 'custom'
      | 'api_key'
      | 'oauth1'
      | 'hmac'
      | 'aws_sigv4'
      | 'mtls';
    in?: 'header' | 'query' | 'cookie';
    name?: string;
    prefix?: string;
  };
  /** Static request headers sent on every call — an ordered map of header name
   *  → value (`{ Accept: 'application/json', 'X-Tenant-Id': 'acme' }`).
   *  NOT secrets: they are committed to kortix.yaml in plaintext, exactly like
   *  `baseUrl`. Names must be RFC 7230 tokens and values may not contain CR/LF;
   *  a header that collides with the auth header never overrides it. */
  headers?: Record<string, string>;
}

function draftToEntry(d: ConnectorDraft): Record<string, unknown> {
  const entry: Record<string, unknown> = { slug: d.slug, provider: d.provider };
  if (d.name) entry.name = d.name;
  if (d.authorization_strategy) {
    entry.authorization_strategy = d.authorization_strategy;
  }
  // `shared` is the only mode and the implicit default — never emit `credential`.
  if (d.provider === 'pipedream' || d.provider === 'composio') {
    if (d.app) entry.app = d.app;
    if (d.account) entry.account = d.account;
  } else if (d.provider === 'mcp') {
    if (d.url) entry.url = d.url;
    if (d.transport) entry.transport = d.transport;
  } else if (d.provider === 'graphql') {
    if (d.endpoint) entry.endpoint = d.endpoint;
    if (d.spec) entry.spec = d.spec;
  } else if (d.provider === 'http') {
    if (d.baseUrl) entry.base_url = d.baseUrl;
    if (d.spec) entry.spec = d.spec;
  } else if (d.provider === 'openapi' || d.provider === 'postman') {
    if (d.spec) entry.spec = d.spec;
  } else if (d.provider === 'channel') {
    if (d.platform) entry.platform = d.platform;
  }
  // Omitted means auto-detect; explicit none must remain a durable opt-out.
  if (d.auth && d.auth.type) {
    const auth: Record<string, unknown> = { type: d.auth.type };
    if (d.auth.type === 'custom' || d.auth.type === 'api_key' || d.auth.type === 'hmac') {
      if (d.auth.in && d.auth.in !== 'header') auth.in = d.auth.in;
      if (d.auth.name) auth.name = d.auth.name;
    }
    if (d.auth.prefix) auth.prefix = d.auth.prefix;
    entry.auth = auth;
  }
  // Validated by the parser (extractConnectors) right after this entry is
  // written, so a bad name/value fails the request with the parser's message
  // instead of committing an unusable manifest. Omit when empty so the
  // manifest stays minimal (same rule as `sensitive`).
  if (d.headers && Object.keys(d.headers).length > 0) entry.headers = { ...d.headers };
  return entry;
}

/** Build the manifest entry for an upsert without dropping fields owned by
 * other connector-connection controls. */
export function mergeConnectorDraftEntry(
  draft: ConnectorDraft,
  previous?: Record<string, unknown>,
): Record<string, unknown> {
  const entry = draftToEntry(draft);
  if (!previous) return entry;
  if (previous.policies !== undefined) entry.policies = previous.policies;
  if (previous.policy_sets !== undefined) entry.policy_sets = previous.policy_sets;
  if (draft.headers === undefined && previous.headers !== undefined) {
    entry.headers = previous.headers;
  }
  if (draft.authorization_strategy === undefined && previous.authorization_strategy !== undefined) {
    entry.authorization_strategy = previous.authorization_strategy;
  }
  if (previous.enabled !== undefined) entry.enabled = previous.enabled;
  // Owned by the sensitive toggle: an edit (or a Pipedream move) keeps the read approval gate.
  if (previous.sensitive !== undefined) entry.sensitive = previous.sensitive;
  if (entry.name === undefined && previous.name !== undefined) entry.name = previous.name;
  return entry;
}

async function connectorIdFor(projectId: string, slug: string): Promise<string | null> {
  const [row] = await db
    .select({ connectorId: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
    .limit(1);
  return row?.connectorId ?? null;
}

/** Extra steps of one connector write (a connector move uses both). */
export interface ConnectorWriteOptions {
  /** Edits other parts of the same kortix.yaml commit (a move rewrites its triggers). An error string refuses the write. */
  alsoMutate?: (manifest: EditableManifest) => string | null;
  /** Runs after the commit and before the sync (a move swaps credentials there). */
  beforeSync?: () => Promise<void>;
  /** Who writes: a manifest read from the config volume is saved there as this writer. */
  writer?: ConfigWriterRef;
}

/** Create/update a connector in kortix.yaml, then materialize it. */
export async function upsertConnectorInManifest(
  projectId: string,
  accountId: string,
  draft: ConnectorDraft,
  options: ConnectorWriteOptions = {},
): Promise<CrudResult> {
  // Slack is a first-class channel connector — reserve its namespace so a new
  // Pipedream/OpenAPI app can't take the `slack` name (and shadow the built-in
  // Slack CLI). Connect Slack in the Channels tab; it appears as a connector
  // automatically. Only block NEW slugs — editing an existing entry is fine.
  if (draft.slug.startsWith('git-hosting-')) return { ok: false, error: 'Reserved platform Git hosting connector', status: 400 };
  const vaultRefusal = reservedKortixAgentSlugRefusal(draft.slug, draft.provider, draft.url);
  if (vaultRefusal) return { ok: false, error: vaultRefusal, status: 400 };
  const reservedProvider = RESERVED_SLUG_PROVIDERS[draft.slug];
  if (
    RESERVED_CONNECTOR_SLUGS.has(draft.slug) &&
    (await connectorIdFor(projectId, draft.slug)) === null &&
    reservedProvider !== draft.provider
  ) {
    return {
      ok: false,
      error:
        draft.slug === 'slack' || draft.slug === 'kortix_slack'
          ? `"${draft.slug}" is the built-in Slack channel — run \`kortix channels connect\` for a one-click install link instead of adding a connector. Once installed it appears here as \`kortix_slack\` automatically.`
          : `"${draft.slug}" is reserved for a built-in channel connection. Pick a different slug.`,
      status: 400,
    };
  }

  const row = await loadRow(projectId);
  if (!row) return { ok: false, error: 'project not found', status: 404 };
  if (
    draft.provider === 'channel' &&
    draft.platform === 'email' &&
    !resolveFeatureFlag(row.metadata, 'email_channel')
  ) {
    const disabled = featureDisabledBody('email_channel');
    return { ok: false, error: disabled.error, status: 403, body: disabled };
  }
  if (draft.provider === 'channel' && draft.platform === 'phone' && !resolveFeatureFlag(row.metadata, 'phone_channel')) {
    const disabled = featureDisabledBody('phone_channel');
    return { ok: false, error: disabled.error, status: 403, body: disabled };
  }

  // Served from its config volume: the store is decided first, and no git credential is resolved (as `commitProjectName`).
  let gitProject: Parameters<typeof upsertConnectorInManifestWithRetry>[0] = row;
  if (!(await servedConfigVolumeHead(row))) {
    try {
      gitProject = await withProjectGitAuth(row);
    } catch (e) {
      return { ok: false, error: (e as Error).message || 'failed to read manifest', status: 400 };
    }
  }

  const result = await upsertConnectorInManifestWithRetry(gitProject, draft, options.alsoMutate, options.writer);
  if (!result.ok) return result;
  await options.beforeSync?.();

  const sync = await syncProjectConnectors(projectId, accountId, { onlySlugs: new Set([draft.slug]) });
  return { ok: true, sync };
}

async function upsertConnectorInManifestWithRetry(
  project: Parameters<typeof mutateManifestWithRetry>[0],
  draft: ConnectorDraft,
  alsoMutate?: ConnectorWriteOptions['alsoMutate'],
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  return mutateManifestWithRetry(
    project,
    `the connector ${draft.slug} was being updated`,
    (manifest) => {
      const current = Array.isArray(manifest.raw.connectors)
        ? (manifest.raw.connectors as Record<string, unknown>[])
        : [];
      const idx = current.findIndex((candidate) => candidate?.slug === draft.slug);
      if (idx >= 0 && draft.create_only === true) {
        return {
          ok: false,
          error: `Connector slug "${draft.slug}" already exists`,
          status: 409,
        };
      }
      const entry = mergeConnectorDraftEntry(draft, idx >= 0 ? current[idx] : undefined);
      if (idx >= 0) current[idx] = entry;
      else current.push(entry);
      manifest.raw.connectors = current;

      const error = extractConnectors(manifest).errors.find(
        (candidate) => candidate.slug === draft.slug,
      );
      if (error) return { ok: false, error: error.error, status: 400 };
      const refused = alsoMutate?.(manifest);
      if (refused) return { ok: false, error: refused, status: 409 };
      return {
        ok: true,
        commitMessage: `chore: ${idx >= 0 ? 'update' : 'add'} connector ${draft.slug}`,
      };
    },
    writer,
  );
}

export async function deleteConnectorFromManifest(
  projectId: string,
  slug: string,
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  // Only platform Git hosting connections back a repository; the check and the delete share one transaction.
  if (!slug.startsWith('git-hosting-')) return deleteConnectorFromManifestUnchecked(projectId, slug, writer);
  return withDbTransaction(async () => {
    const ids = db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)));
    await assertGitHostingConnectionsUnreferenced(sql`${connectorConnections.connectorId} IN (${ids})`);
    return deleteConnectorFromManifestUnchecked(projectId, slug, writer);
  });
}

async function deleteConnectorFromManifestUnchecked(projectId: string, slug: string, writer: ConfigWriterRef | undefined): Promise<CrudResult> {
  const row = await loadRow(projectId);
  if (!row) return { ok: false, error: 'project not found', status: 404 };

  const result = await mutateManifestWithRetry(
    row,
    `the connector ${slug} was being deleted`,
    (manifest) => {
      const current = Array.isArray(manifest.raw.connectors)
        ? (manifest.raw.connectors as Record<string, unknown>[])
        : [];
      const next = current.filter((candidate) => candidate?.slug !== slug);
      if (next.length === current.length) return { ok: true, commitMessage: null };
      manifest.raw.connectors = next;
      // An agent's set on a connector that no longer exists goes in the same commit.
      for (const block of agentBlocks(manifest)) {
        rewriteAgentPolicySet(block, slug, () => null);
      }
      return { ok: true, commitMessage: `chore: delete connector ${slug}` };
    },
    writer,
  );
  if (!result.ok) return result;
  await db.transaction(async (tx) => {
    // Bindings intentionally restrict connector deletion so a session cannot
    // silently retain a dangling selection. Removing the connector is an
    // explicit project mutation, so remove its durable session selections in
    // the same database transaction before the connector cascade runs.
    await tx
      .delete(projectSessionConnectorBindings)
      .where(
        and(
          eq(projectSessionConnectorBindings.projectId, projectId),
          eq(projectSessionConnectorBindings.connectorAlias, slug),
        ),
      );
    await tx
      .delete(connectors)
      .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)));
  });
  return { ok: true };
}

/** Set a project-owned connection credential. */
export async function setConnectorCredentialShared(
  projectId: string,
  slug: string,
  input: UpdateConnectionCredentialInput,
): Promise<CrudResult & { account?: string | null; oauth2ExpiresAt?: number }> {
  const [connector] = await db
    .select({
      connectorId: connectors.connectorId,
      accountId: connectors.accountId,
      providerType: connectors.providerType,
      authSecret: connectors.authSecret,
      config: connectors.config,
    })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
    .limit(1);
  if (!connector) return { ok: false, error: 'connector not found', status: 404 };
  // Kortix mints each account of its agent-identity servers; its credential IS
  // the account's encrypted key ring, so a stored value would replace it.
  if (connector.providerType === 'mcp' && kortixAgentServiceForUrl(String((connector.config as { url?: unknown } | null)?.url ?? ''))) {
    return { ok: false, error: 'Kortix creates this connector\'s credentials: it takes none', status: 409 };
  }
  // No more "this connector's strategy must be project" gate — see
  // connection-access.ts. A shared (project-owned) and a private (member-owned)
  // account can coexist on the same connector now, so storing a shared
  // credential is never refused for the connector's other accounts' shape.
  if (connector.authSecret) {
    return {
      ok: false,
      error: 'Clear the workspace secret binding before storing a connector credential',
      status: 409,
    };
  }
  let oauth2ExpiresAt: number | undefined;
  if ('oauth2' in input) {
    ({ expiresAt: oauth2ExpiresAt } = await upsertOAuth2Credential({
      projectId,
      connectorId: connector.connectorId,
      userId: null,
      oauth2: input.oauth2,
    }));
  } else {
    await upsertCredential({
      projectId,
      connectorId: connector.connectorId,
      userId: null,
      value: input.value,
      kind: input.kind,
    });
  }
  const sync = await rematerializeCatalogAfterCredentialUpdate({
    projectId,
    accountId: connector.accountId,
    provider: connector.providerType,
    ownerType: 'project',
    isDefault: true,
  });
  const connectionId = await defaultConnectionIdForConnector(connector.connectorId);
  const [account] = connectionId
    ? await db
        .select({ label: connectorConnections.label })
        .from(connectorConnections)
        .where(eq(connectorConnections.connectionId, connectionId))
        .limit(1)
    : [];
  return {
    ok: true,
    ...(sync ? { sync } : {}),
    account: account?.label ?? null,
    ...(oauth2ExpiresAt !== undefined ? { oauth2ExpiresAt } : {}),
  };
}

async function mutateConnectorEntry(
  projectId: string, accountId: string, operation: string, slug: string, commitMessage: string,
  mutate: (entry: Record<string, unknown>) => void,
  writer: ConfigWriterRef | undefined,
): Promise<CrudResult> {
  return mutateProjectConnectorManifest(
    projectId, accountId, operation,
    (manifest) => {
      const current = connectorEntries(manifest);
      const entry = current.find((candidate) => candidate?.slug === slug);
      if (!entry) return { ok: false, error: 'connector not found', status: 404 };
      mutate(entry);
      manifest.raw.connectors = current;
      const error = extractConnectors(manifest).errors.find(
        (candidate) => candidate.slug === slug,
      );
      if (error) return { ok: false, error: error.error, status: 400 };
      return { ok: true, commitMessage };
    },
    slug,
    writer,
  );
}

/**
 * `shared` is now the only credential mode (`per_user` removed 2026-07-05).
 * This entry
 * point is kept, restricted to a `shared`-only no-op: it strips a lingering
 * legacy `credential: per_user` key from kortix.yaml (if present) and
 * re-syncs, but never writes a mode back. Callers asking for anything other
 * than `shared` are rejected by the router before this is called.
 */
export async function setConnectorCredentialModeInManifest(
  projectId: string,
  accountId: string,
  slug: string,
  mode: 'shared',
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  return mutateConnectorEntry(projectId, accountId,
    `the connector ${slug} credential mode was being updated`,
    slug, `chore: set ${slug} credential mode → ${mode}`,
    (entry) => {
      delete entry.credential;
    },
    writer,
  );
}

/** Set the exclusive connection owner model for one connector. */
export async function setConnectorAuthorizationStrategyInManifest(
  projectId: string,
  accountId: string,
  slug: string,
  authorizationStrategy: ConnectorAuthorizationStrategy,
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  return mutateConnectorEntry(projectId, accountId,
    `the connector ${slug} connection strategy was being updated`,
    slug, `chore: set ${slug} connection strategy to ${authorizationStrategy}`,
    (entry) => {
      entry.authorization_strategy = authorizationStrategy;
    },
    writer,
  );
}

/**
 * Toggle a connector's `sensitive` flag in kortix.yaml, commit, re-sync. A
 * sensitive connector gates its reads too (every action defaults to
 * require_approval unless an explicit policy opens it) — for email/files/
 * secrets-bearing connectors where reading is itself an exfiltration surface.
 */
export async function setConnectorSensitiveInManifest(
  projectId: string,
  accountId: string,
  slug: string,
  sensitive: boolean,
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  return mutateConnectorEntry(projectId, accountId,
    `the connector ${slug} sensitivity was being updated`,
    slug, `chore: mark ${slug} ${sensitive ? 'sensitive' : 'not sensitive'}`,
    (entry) => {
      if (sensitive) entry.sensitive = true;
      else delete entry.sensitive;
    },
    writer,
  );
}

/** Rename a connector — patches the kortix.yaml entry's `name` (display label) + re-syncs. */
export async function setConnectorNameInManifest(
  projectId: string,
  accountId: string,
  slug: string,
  name: string,
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: 'name is required', status: 400 };
  if (trimmed.length > 255) return { ok: false, error: 'name is too long (max 255)', status: 400 };
  return mutateConnectorEntry(projectId, accountId,
    `the connector ${slug} name was being updated`,
    slug, `chore: rename connector ${slug} → ${trimmed}`,
    (entry) => {
      entry.name = trimmed;
    },
    writer,
  );
}

// ─── Connector definition (the [[connectors]] entry itself) ─────────────────

/** The editable connection config — same fields the "Add connector" form sets. */
export interface ConnectorConfigView {
  slug: string;
  name: string;
  provider: ConnectorSpec['provider'];
  platform: ConnectorSpec['platform'];
  credentialMode: 'shared';
  authorizationStrategy: ConnectorAuthorizationStrategy;
  app: string | null;
  account: string | null;
  url: string | null;
  transport: 'http' | 'sse' | null;
  endpoint: string | null;
  baseUrl: string | null;
  spec: string | null;
  auth: {
    type:
      | 'none'
      | 'bearer'
      | 'basic'
      | 'custom'
      | 'api_key'
      | 'oauth1'
      | 'hmac'
      | 'aws_sigv4'
      | 'mtls';
    in: 'header' | 'query' | 'cookie';
    name: string | null;
    prefix: string | null;
  };
  /** Static request headers (ordered map of name → value); `{}` when none. */
  headers: Record<string, string>;
}

/**
 * Read a single connector's definition from kortix.yaml (source of truth) in the
 * same shape the dashboard edits. Parsed via extractConnectors so it round-trips
 * exactly with the upsert path. Returns null if the connector doesn't exist.
 */
export async function getConnectorConfigFromManifest(
  projectId: string,
  slug: string,
): Promise<ConnectorConfigView | null> {
  const row = await loadRow(projectId);
  if (!row) return null;
  const manifest = await readRulesManifest(row);
  if (!manifest) return null;
  const spec = extractConnectors(manifest).specs.find((s) => s.slug === slug);
  if (!spec) return null;
  return {
    slug: spec.slug,
    name: spec.name,
    provider: spec.provider,
    platform: spec.platform,
    credentialMode: spec.credentialMode,
    authorizationStrategy: spec.authorizationStrategy,
    app: spec.app,
    account: spec.account,
    url: spec.url,
    transport: spec.transport,
    endpoint: spec.endpoint,
    baseUrl: spec.baseUrl,
    spec: spec.spec,
    auth: {
      type: spec.auth.type,
      in: spec.auth.in,
      name: spec.auth.name,
      prefix: spec.auth.prefix,
    },
    headers: { ...spec.headers },
  };
}

// ─── Per-connector policies (each connector's `policies:` list) ─────────────

export { getConnectorPoliciesFromManifest, setConnectorPoliciesInManifest, agentsUsingPolicySet, listConnectorPolicySetsFromManifest, upsertConnectorPolicySetInManifest, renameConnectorPolicySetInManifest, deleteConnectorPolicySetInManifest, getProjectPoliciesFromManifest, setProjectPoliciesInManifest, rulesMatrixFromManifest } from './manifest-policies';
export type { ProjectPoliciesView } from './manifest-policies';
