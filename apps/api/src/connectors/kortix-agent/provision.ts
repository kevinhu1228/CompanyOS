/**
 * An account of a Kortix agent-identity connector needs no sign-in: Kortix
 * mints its credential, the account's empty encrypted state (./state.ts), the
 * first time the account is set up or used. Idempotent.
 *
 * Kortix Vault: one vault is one account, and the account's sharing decides
 * who reaches it, like any connector account. Kortix creates the vaults a
 * caller needs: each agent's own (shared with that agent only) and each
 * person's private one (My Kortix uses the person's). People share a vault
 * further with the Share dialog, and Add account makes another.
 */
import { and, eq, ne, sql } from 'drizzle-orm';
import { connectorConnections, connectors } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { isManifestSyntaxError, ManifestImportError } from '@kortix/manifest-schema';
import { db } from '../../shared/db';
import { logger } from '../../lib/logger';
import { assignRole, SYSTEM_ACTOR } from '../../iam/assignments';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { ConfigVolumeUnavailableError, systemConfigWriter } from '../../projects/surface';
import { rulesMatrixFromManifest } from '../manifest-policies';
import { DEFAULT_SLOT_KEY } from '../connection-identity';
import { connectConnection, revokeConnections } from '../connection-status';
import { ensureMemberConnection, resolveConnectionCredentialValue, upsertConnectionCredential } from '../credentials';
import { upsertConnectorInManifest } from '../manifest-crud';
import type { ConnectorPrincipal } from '../router-contract';
import { KORTIX_AGENT_SLUGS, KORTIX_AGENT_TITLES, kortixAgentMcpUrl, kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { encodeAccountState } from './state';

export async function ensureKortixAgentAccount(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  service: KortixAgentService;
}): Promise<string> {
  const existing = await resolveConnectionCredentialValue({ connectorId: input.connectorId, connectionId: input.connectionId });
  if (existing !== null) return existing;
  const value = encodeAccountState({ ...input, data: {} });
  // Lands only on a live account: minting never turns a revoked account back on.
  await upsertConnectionCredential({ ...input, value });
  return value;
}

/**
 * A person added an account to a connector: when it is a Kortix agent-identity
 * connector, mint the account now, so it is ready with no sign-in step. True
 * when it minted (or found) the credential; false for any other connector.
 */
export async function provisionKortixAgentAccountIfOwn(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  providerType: string;
  config: unknown;
}): Promise<boolean> {
  if (input.providerType !== 'mcp') return false;
  const service = kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''));
  if (!service) return false;
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId: input.connectionId, service });
  return true;
}

/**
 * Kortix Vault in the workspace, installed when its flag turns on: written to
 * kortix.yaml like a catalog install, after which sync mints the account and
 * every agent may call it (./host.ts `isPerCallerConnectorSlug`). Does nothing
 * when the workspace already has it under any slug. Never throws: the flag
 * stays on, and a person can still install it from the catalog.
 */
export async function installKortixVault(projectId: string, accountId: string): Promise<void> {
  try {
    if (await vaultConnectorOf(projectId)) return provisionAgentVaults(projectId, accountId);
    const result = await upsertConnectorInManifest(projectId, accountId, {
      slug: KORTIX_AGENT_SLUGS.vault.replace(/_/g, '-'),
      name: 'Kortix Vault',
      provider: 'mcp',
      url: kortixAgentMcpUrl('vault'),
      create_only: true,
    }, { writer: systemConfigWriter(accountId) });
    if (!result.ok) logger.warn('[kortix-vault] install on flag failed', { projectId, error: result.error });
    await provisionAgentVaults(projectId, accountId);
  } catch (error) {
    logger.warn('[kortix-vault] install on flag failed', { projectId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The workspace's Kortix Vault connector, under any slug; null when it has none. */
async function vaultConnectorOf(projectId: string): Promise<{ connectorId: string } | null> {
  const rows = await db
    .select({ connectorId: connectors.connectorId, providerType: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.projectId, projectId));
  return rows.find((r) => isVaultConnector(r)) ?? null;
}

const isVaultConnector = (row: { providerType: string; config: unknown }) =>
  row.providerType === 'mcp' && kortixAgentServiceForUrl(String((row.config as { url?: unknown } | null)?.url ?? '')) === 'vault';

/** The `metadata` key that ties an agent's vault account to the agent's service account. */
const VAULT_AGENT_KEY = 'vault_agent_service_account';

/**
 * The vault account of one agent: a project account labelled with the agent's
 * name and shared with that agent only. Created inactive (`error`, which no
 * call reaches) and switched on only after its grant lands, so it is never
 * open to everyone in between; a crash in between leaves a row the next call
 * finishes. Idempotent.
 */
export async function ensureAgentVault(input: {
  accountId: string;
  projectId: string;
  connectorId: string;
  agentName: string;
  serviceAccountId: string;
}): Promise<string | null> {
  const tagged = and(
    eq(connectorConnections.connectorId, input.connectorId),
    eq(connectorConnections.ownerType, 'project'),
    sql`${connectorConnections.metadata}->>${VAULT_AGENT_KEY} = ${input.serviceAccountId}`,
  );
  let [row] = await db
    .select({ connectionId: connectorConnections.connectionId, status: connectorConnections.status })
    .from(connectorConnections)
    .where(tagged)
    .limit(1);
  if (row?.status === 'active') return row.connectionId;
  if (row?.status === 'revoked') return null; // a person removed it: never brought back
  if (!row) {
    row = await db.transaction(async (tx) => {
      // One creator per agent: concurrent first calls wait here, then see the row.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`kortix-vault:${input.connectorId}:${input.serviceAccountId}`}))`);
      const [again] = await tx.select({ connectionId: connectorConnections.connectionId, status: connectorConnections.status }).from(connectorConnections).where(tagged).limit(1);
      if (again) return again;
      const taken = await tx
        .select({ label: connectorConnections.label })
        .from(connectorConnections)
        .where(and(eq(connectorConnections.connectorId, input.connectorId), eq(connectorConnections.ownerType, 'project')));
      const labels = new Set(taken.map((t) => t.label.toLowerCase()));
      let label = input.agentName;
      for (let n = 2; labels.has(label.toLowerCase()); n++) label = `${input.agentName} ${n}`;
      const [created] = await tx
        .insert(connectorConnections)
        .values({
          accountId: input.accountId,
          projectId: input.projectId,
          connectorId: input.connectorId,
          ownerType: 'project',
          ownerId: null,
          label,
          status: 'error',
          isDefault: false,
          metadata: { [VAULT_AGENT_KEY]: input.serviceAccountId, vault_agent: input.agentName },
        })
        .returning({ connectionId: connectorConnections.connectionId, status: connectorConnections.status });
      return created!;
    });
  }
  await assignRole(SYSTEM_ACTOR, input.accountId, {
    principal: { type: 'service_account', id: input.serviceAccountId },
    roleKey: 'agent-user',
    scope: { type: 'project', id: input.projectId },
    object: { type: 'connection', id: row.connectionId },
  });
  // `start`: a vault a person revoked meanwhile stays revoked.
  await connectConnection(row.connectionId, {}, db, 'start');
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId: row.connectionId, service: 'vault' });
  return row.connectionId;
}

/**
 * Kortix Agentic Payments in the workspace, installed when its flag turns on:
 * the connector only. A wallet is an account a person adds (private to them
 * until they share it with the agents that may pay with it), so no card ever
 * reaches an agent nobody chose. Does nothing when the workspace already has
 * it under any slug. Never throws: the flag stays on, and a person can still
 * install it from the catalog.
 */
export async function installKortixPayments(projectId: string, accountId: string): Promise<void> {
  try {
    const rows = await db
      .select({ providerType: connectors.providerType, config: connectors.config })
      .from(connectors)
      .where(eq(connectors.projectId, projectId));
    if (rows.some((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === 'payments')) return;
    const result = await upsertConnectorInManifest(projectId, accountId, {
      slug: KORTIX_AGENT_SLUGS.payments.replace(/_/g, '-'),
      name: KORTIX_AGENT_TITLES.payments,
      provider: 'mcp',
      url: kortixAgentMcpUrl('payments'),
      create_only: true,
    }, { writer: systemConfigWriter(accountId) });
    if (!result.ok) logger.warn('[kortix-payments] install on flag failed', { projectId, error: result.error });
  } catch (error) {
    logger.warn('[kortix-payments] install on flag failed', { projectId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The label of a person's private vault account. */
const PERSON_VAULT_LABEL = 'Personal vault';

/**
 * A person's private vault account (My Kortix uses it too), created only when
 * the person owns none: a second one would make every call of theirs name an
 * account. Idempotent.
 */
export async function ensurePersonVault(input: { projectId: string; connectorId: string; userId: string }): Promise<string> {
  const [own] = await db
    .select({ connectionId: connectorConnections.connectionId })
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.connectorId, input.connectorId),
        eq(connectorConnections.ownerType, 'member'),
        eq(connectorConnections.ownerId, input.userId),
        ne(connectorConnections.status, 'revoked'),
      ),
    )
    .limit(1);
  if (own) return own.connectionId;
  const connectionId = await ensureMemberConnection({ projectId: input.projectId, connectorId: input.connectorId, userId: input.userId, label: PERSON_VAULT_LABEL });
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId, service: 'vault' });
  return connectionId;
}

/**
 * Before a Kortix Vault call resolves its account: the caller's own vault
 * exists, and is returned as the call's default account. An agent
 * (agent-principal token, not My Kortix) gets its own; a person, and My Kortix
 * acting for one, gets the person's private one. A call that names an account
 * still runs in that one. The account the install created for everyone
 * (before vaults were accounts) is retired here. Never throws: null leaves
 * the standard account choice.
 */
export async function ensureCallerVault(
  principal: Pick<ConnectorPrincipal, 'accountId' | 'userId' | 'sessionId' | 'agentGrant' | 'agentPrincipal'>,
  row: { connectorId: string; projectId: string; providerType: string; config: unknown },
): Promise<string | null> {
  if (!isVaultConnector(row)) return null;
  try {
    await retireSharedVault(row.connectorId);
    const agent = principal.agentGrant?.agent;
    const serviceAccountId = principal.agentPrincipal?.agentId;
    if (agent && serviceAccountId && !isMyKortixAgentName(agent)) {
      return await ensureAgentVault({ accountId: principal.accountId, projectId: row.projectId, connectorId: row.connectorId, agentName: agent, serviceAccountId });
    }
    const person = principal.agentPrincipal?.onBehalfOfUserId ?? principal.userId;
    return person ? await ensurePersonVault({ projectId: row.projectId, connectorId: row.connectorId, userId: person }) : null;
  } catch (error) {
    logger.warn('[kortix-vault] could not create the caller\'s vault', { connectorId: row.connectorId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Every declared agent of the workspace gets its vault account (My Kortix uses each person's). */
export async function provisionAgentVaults(projectId: string, accountId: string): Promise<void> {
  const connector = await vaultConnectorOf(projectId);
  if (!connector) return;
  await retireSharedVault(connector.connectorId);
  // The agents kortix.yaml declares; each gets its identity now if it never ran yet.
  // A config volume outage, or a kortix.yaml that does not parse (its YAML or its
  // `imports`), provisions nothing and says so: git reads such a kortix.yaml as no
  // agent (`readRulesManifest`), and the config volume answers the same. An
  // agent's first call still gets its vault (`ensureCallerVault`). Every other
  // error propagates, as before the config volume.
  let matrix: Awaited<ReturnType<typeof rulesMatrixFromManifest>>;
  try {
    matrix = await rulesMatrixFromManifest(projectId);
  } catch (error) {
    const unreadable = error instanceof ConfigVolumeUnavailableError || isManifestSyntaxError(error) || error instanceof ManifestImportError;
    if (!unreadable) throw error;
    logger.warn('[kortix-vault] agent vaults not provisioned: kortix.yaml could not be read', { projectId, reason: (error as Error).name });
    return;
  }
  const agents = (matrix?.agents ?? []).map((row) => row.agent).filter((name) => !isMyKortixAgentName(name));
  for (const agentName of agents) {
    try {
      const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName });
      await ensureAgentVault({ accountId, projectId, connectorId: connector.connectorId, agentName, serviceAccountId });
    } catch (error) {
      logger.warn('[kortix-vault] could not create an agent vault', { projectId, agent: agentName, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** The one account the install used to create for everyone: revoked, so each agent resolves to its own vault. */
async function retireSharedVault(connectorId: string): Promise<void> {
  await revokeConnections(
    and(
      eq(connectorConnections.connectorId, connectorId),
      eq(connectorConnections.ownerType, 'project'),
      ne(connectorConnections.status, 'revoked'),
      sql`${connectorConnections.metadata}->>${DEFAULT_SLOT_KEY} = 'project'`,
    ),
    { metadata: { revokedReason: 'kortix_vault_one_vault_per_account' } },
  );
}
