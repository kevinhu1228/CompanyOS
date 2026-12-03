/**
 * EU data boundary: one switch per account (`accounts.data_boundary = 'eu'`).
 *
 * While it is on, every feature that would send the account's data to a
 * service outside the EU is refused with 403 `data_boundary` (the body of
 * {@link dataBoundaryRefusal}). Nothing is downgraded silently: the caller
 * learns which feature was refused and why.
 *
 * Refused while on:
 * - Dictation: it runs on a Kortix-managed speech service in the United
 *   States (projects/dictation/transcribe.ts), and the customer cannot
 *   choose where it runs.
 * - Sandboxes outside the Platinum home region (EU), and any sandbox provider
 *   other than Platinum (platform/services/session-sandbox.ts).
 * - Composio and Pipedream connectors, chat channels (Slack, Teams, Telegram,
 *   Discord, the email inbox), web search and page fetch, push notifications.
 *
 * AI models are not refused (decision 2026-12-03): every model and provider
 * works, and where its data goes depends on the provider and its setup. The
 * status reads `depends` for them with {@link DATA_BOUNDARY_MODELS_NOTICE},
 * which the web provider dialog and the CLI show at setup. The gateway keeps
 * one rule: a Bedrock key in an `eu-*` region never falls back to a
 * `global.` profile (packages/llm-gateway dispatch.ts bedrockProfilePrefixes),
 * and a new session prefers an EU Bedrock model when the workspace has one
 * (llm-gateway/resolution/default-model.ts).
 *
 * Two parts cannot be enforced per account; the status names them as open
 * until they move (`dataBoundaryStatus`):
 * - Kortix hosting (API servers, database, file storage): EU once the
 *   operator sets KORTIX_HOSTING_IN_EU.
 * - Workspace config (agents, skills, kortix.yaml): on GitHub until Config
 *   Volume replaces the repository.
 *
 * Turning the switch on is refused while the account still uses a non-EU
 * part that a refusal at use time would not stop: Files in a non-EU region,
 * session sandboxes or /workspace volumes outside the EU (they hold workspace
 * data, and the session's next box starts there), connected chat channels
 * (their inbound messages arrive by webhook), and Composio or Pipedream
 * connections (their events arrive on their own).
 */
import { chatInstalls, connectorConnections, connectors, drives, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';

import { config } from '../config';
import { db } from '../shared/db';
import { accountsView, projectsView, updateAccountRows } from '../workspaces/rows';
import { accountDataBoundary, type DataBoundary } from './data-boundary-core';

// The rule itself (types, refusal body, error, reads, asserts) lives in
// data-boundary-core.ts, which imports nothing heavy: the LLM gateway and every
// gate import it. This file adds the status and the switch.
export * from './data-boundary-core';

// ─── status ────────────────────────────────────────────────────────────────

/**
 * What the boundary means for AI models while it is on. Every model and
 * provider stays usable; the web provider dialog and `kortix providers` show
 * this sentence (the `models` part's detail) when a provider is set up.
 */
export const DATA_BOUNDARY_MODELS_NOTICE =
  'Every model and provider still works. Where their data goes depends on the provider and how you set it up. ' +
  'Kortix models and Claude and ChatGPT logins run in the United States. ' +
  'Amazon Bedrock keeps data in the EU with an eu-* region and a bare or eu. model id.';

export type DataBoundaryPartState = 'in_eu' | 'blocked' | 'open' | 'depends';

export interface DataBoundaryPart {
  id: 'hosting' | 'workspace_config' | 'sandboxes' | 'models' | 'dictation' | 'connectors' | 'channels' | 'web_search' | 'push_notifications';
  name: string;
  /**
   * in_eu: runs in the EU. blocked: refused while on. open: still outside the
   * EU, not yet enforceable. depends: allowed while on; where the data goes
   * depends on how the customer sets it up (AI models).
   */
  state: DataBoundaryPartState;
  detail: string;
}

export interface DataBoundaryBlocker {
  id: 'files_region' | 'channel' | 'connector' | 'sandbox';
  message: string;
  /** How many items the blocker covers: the sessions of the `sandbox` blocker. */
  count?: number;
}

/** A session whose sandbox or /workspace volume keeps the workspace's data outside the EU. */
export interface ForeignSessionSandbox {
  sessionId: string;
  projectId: string;
  provider: string;
  region: string | null;
}

/**
 * Stored keys, never renamed: `RETIRED_EXTERNAL_ID_KEY`
 * (platform/services/retired-sandbox-row.ts) and `WORKSPACE_VOLUME_SESSION_KEY`
 * (platform/services/workspace-volume.ts). Named here so this module does not
 * load their import graphs.
 */
const RETIRED_EXTERNAL_ID_KEY = 'ephemeralRetiredExternalId';
const SUPPORT_EMAIL = 'support@kortix.com';
const WORKSPACE_VOLUME_KEY = 'workspace_volume';

/** True for a sandbox row outside the EU: the database guard's predicate (migration 20261202205151102). */
export function sandboxOutsideEu(row: { provider: string; metadata: unknown }): boolean {
  if (row.provider !== 'platinum') return true;
  const region = ((row.metadata ?? {}) as Record<string, unknown>).platinumRegion;
  return !(typeof region === 'string' ? region : 'eu').startsWith('eu');
}

/** True for a /workspace volume outside the EU (`location` null = the Platinum home region, EU). */
export function workspaceVolumeOutsideEu(location: string | null): boolean {
  return !(location ?? 'eu').startsWith('eu');
}

/**
 * Every session of the account that keeps workspace data outside the EU:
 *
 * - Its sandbox sits outside the EU. The sandbox keeps the workspace on its
 *   disk until the session is deleted, and every restart, resume or wake
 *   starts that same box. The predicate is the database guard's (migration
 *   20261202205151102). A retired row (`isRetiredSandboxRow`) holds no box:
 *   the next open boots a fresh one where the workspace's policy says.
 * - Or its /workspace volume (`metadata.workspace_volume`,
 *   platform/services/workspace-volume.ts) sits outside the EU, and the
 *   session is not deleted. Every box of the session starts in the volume's
 *   region, also after an idle box was retired. While the switch is on, the
 *   database refuses such a session row, new or brought back from deleted
 *   (migration 20261203190232184).
 */
export async function foreignSessionSandboxes(accountId: string): Promise<ForeignSessionSandbox[]> {
  const volumeRegion = sql<string | null>`${projectSessions.metadata}->${WORKSPACE_VOLUME_KEY}->>'location'`;
  const [boxes, volumes] = await Promise.all([
    db
      .select({
        sessionId: sessionSandboxes.sessionId,
        projectId: sessionSandboxes.projectId,
        provider: sessionSandboxes.provider,
        region: sql<string | null>`${sessionSandboxes.metadata}->>'platinumRegion'`,
      })
      .from(sessionSandboxes)
      .where(
        and(
          eq(sessionSandboxes.accountId, accountId),
          ne(sessionSandboxes.status, 'archived'),
          sql`(${sessionSandboxes.provider} <> 'platinum' or coalesce(${sessionSandboxes.metadata}->>'platinumRegion', 'eu') not like 'eu%')`,
          sql`not (${sessionSandboxes.status} = 'stopped' and ${sessionSandboxes.externalId} is null and ${sessionSandboxes.metadata} ? ${RETIRED_EXTERNAL_ID_KEY})`,
        ),
      ),
    db
      .select({ sessionId: projectSessions.sessionId, projectId: projectSessions.projectId, region: volumeRegion })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.accountId, accountId),
          sql`not (${projectSessions.metadata} ? 'deletedAt')`,
          sql`coalesce(${volumeRegion}, 'eu') not like 'eu%'`,
        ),
      ),
  ]);
  const sessions = new Map(boxes.map((box) => [box.sessionId, box]));
  for (const volume of volumes) {
    if (!sessions.has(volume.sessionId)) sessions.set(volume.sessionId, { ...volume, provider: 'platinum' });
  }
  return [...sessions.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/**
 * A connector's name as people know it: the catalog name of a Kortix app
 * ("Google Drive"), else a slug written as words ("google_drive" → "Google
 * Drive"), else the name as stored.
 */
async function connectorDisplayName(name: string): Promise<string> {
  const { MCP_APPS } = await import('../connectors/mcp-apps');
  const app = MCP_APPS.find((candidate) => candidate.slug === name);
  if (app) return app.name;
  if (!/^[a-z0-9]+([_-][a-z0-9]+)*$/.test(name)) return name;
  return name
    .split(/[_-]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export interface DataBoundaryStatus {
  boundary: DataBoundary | null;
  /** True when the boundary is on and no part is still open. A `depends` part is the customer's setup, not open. */
  complete: boolean;
  parts: DataBoundaryPart[];
  /** What must go before the switch can turn on. Empty = it can. */
  blockers: DataBoundaryBlocker[];
}

function isGithubRepo(repoUrl: string | null): boolean {
  if (!repoUrl) return false;
  try {
    const host = new URL(repoUrl).hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.github.com');
  } catch {
    return /(^|[@/.])github\.com[:/]/i.test(repoUrl);
  }
}

async function accountProjects(accountId: string): Promise<Array<{ projectId: string; name: string; repoUrl: string | null }>> {
  return db
    .select({ projectId: projectsView.projectId, name: projectsView.name, repoUrl: projectsView.repoUrl })
    .from(projectsView)
    .where(eq(projectsView.accountId, accountId));
}

const CHANNEL_NAMES: Record<string, string> = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  telegram: 'Telegram',
  discord: 'Discord',
  email: 'Email inbox',
};

/**
 * What must go before the switch can turn on: parts that stay outside the EU
 * without passing a refusal at use time.
 */
export async function dataBoundaryBlockers(accountId: string): Promise<DataBoundaryBlocker[]> {
  const blockers: DataBoundaryBlocker[] = [];
  // Every drive of the account: project Files and personal drives alike.
  const foreignDrives = await db
    .select({ name: drives.name, region: drives.platinumVolumeRegion })
    .from(drives)
    .where(and(eq(drives.accountId, accountId), isNotNull(drives.platinumVolumeRegion)));
  for (const drive of foreignDrives) {
    blockers.push({
      id: 'files_region',
      // No product surface moves a drive to another region: support does
      // (scripts/move-drives-region.ts). The web card adds "Contact us".
      message: `The drive "${drive.name}" is stored in ${drive.region}, outside the EU. Contact us at ${SUPPORT_EMAIL} and we move it to the EU for you.`,
    });
  }

  // Named by count and place only: a session's id helps no one, and its
  // title can summarize a private conversation the caller may not read.
  const foreignSandboxes = await foreignSessionSandboxes(accountId);
  if (foreignSandboxes.length) {
    const places = new Map<string, number>();
    for (const box of foreignSandboxes) {
      const place = box.provider === 'platinum' ? `Platinum ${box.region}` : box.provider === 'daytona' ? 'Daytona' : box.provider;
      places.set(place, (places.get(place) ?? 0) + 1);
    }
    const where = [...places].map(([place, count]) => `${place}: ${count}`).join(', ');
    const one = foreignSandboxes.length === 1;
    blockers.push({
      id: 'sandbox',
      message:
        `${one ? '1 session keeps its sandbox' : `${foreignSandboxes.length} sessions keep their sandbox`} outside the EU (${where}). ` +
        `Delete ${one ? 'it' : 'them'} first: you can restore ${one ? 'it' : 'each one'} from Recently deleted for 30 days.`,
      count: foreignSandboxes.length,
    });
  }

  // Composio and Pipedream deliver connector events (triggers) on their own,
  // so a refusal at call time does not stop them: the connection must go.
  const thirdPartyConnections = await db
    .select({ name: connectors.name, provider: connectors.providerType })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(
      and(
        eq(connectors.accountId, accountId),
        inArray(connectors.providerType, ['composio', 'pipedream']),
        ne(connectorConnections.status, 'revoked'),
      ),
    );
  for (const connection of new Map(thirdPartyConnections.map((c) => [c.name, c])).values()) {
    blockers.push({
      id: 'connector',
      message: `The connector "${await connectorDisplayName(connection.name)}" is connected through ${connection.provider === 'composio' ? 'Composio' : 'Pipedream'}, which runs outside the EU. Disconnect it first.`,
    });
  }

  const projects = await accountProjects(accountId);
  if (!projects.length) return blockers;
  // Loaded here, not at the top: the channel modules pull a large import graph
  // into every importer of this file (and into partial mocks in unit tests).
  const [{ loadSlackInstall }, { loadTeamsInstall }, { loadTelegramInstall }, { loadDiscordInstall }, { listEmailInboxAccounts }] =
    await Promise.all([
      import('../channels/slack/installs'),
      import('../channels/teams/installs'),
      import('../channels/telegram/installs'),
      import('../channels/discord/installs'),
      import('../channels/email/installs'),
    ]);
  // Every platform writes its chat_installs row before anything else, and the
  // database write guard refuses that row while the switch is on. Reading
  // the rows too is what makes the turn-on exact: an install still writing
  // its secrets already has its row (enableAccountDataBoundary).
  const installRows = await db
    .select({ projectId: chatInstalls.projectId, platform: chatInstalls.platform })
    .from(chatInstalls)
    .where(inArray(chatInstalls.projectId, projects.map((project) => project.projectId)));
  for (const project of projects) {
    const [slack, teams, telegram, discord, inboxes] = await Promise.all([
      loadSlackInstall(project.projectId),
      loadTeamsInstall(project.projectId),
      loadTelegramInstall(project.projectId),
      loadDiscordInstall(project.projectId),
      listEmailInboxAccounts(project.projectId),
    ]);
    const connected = [
      slack ? 'Slack' : null,
      teams ? 'Microsoft Teams' : null,
      telegram ? 'Telegram' : null,
      discord ? 'Discord' : null,
      inboxes.length ? 'Email inbox' : null,
    ].filter((name): name is string => name !== null);
    for (const row of installRows) {
      if (row.projectId !== project.projectId) continue;
      const name = CHANNEL_NAMES[row.platform] ?? row.platform;
      if (!connected.includes(name)) connected.push(name);
    }
    for (const channel of connected) {
      blockers.push({
        id: 'channel',
        message: `"${project.name}" has the ${channel} channel connected, which sends messages outside the EU. Disconnect it first.`,
      });
    }
  }
  return blockers;
}

export async function dataBoundaryStatus(accountId: string): Promise<DataBoundaryStatus> {
  const boundary = await accountDataBoundary(accountId);
  const projects = await accountProjects(accountId);
  const configOnGithub = projects.some((p) => isGithubRepo(p.repoUrl));
  const off = boundary === null;
  // Off: a blockable part is described as what the switch would do.
  const blockedState: DataBoundaryPartState = off ? 'open' : 'blocked';
  const parts: DataBoundaryPart[] = [
    {
      id: 'hosting',
      name: 'Kortix servers, database and file storage',
      state: config.KORTIX_HOSTING_IN_EU ? 'in_eu' : 'open',
      detail: config.KORTIX_HOSTING_IN_EU
        ? 'Hosted in the EU.'
        : 'Hosted outside the EU on this deployment. They move to the EU with the region move.',
    },
    {
      id: 'workspace_config',
      name: 'Workspace config (agents, skills, kortix.yaml)',
      state: configOnGithub ? 'open' : 'in_eu',
      detail: configOnGithub
        ? 'Stored in a GitHub repository (United States). It moves to EU storage with Config Volume.'
        : 'Stored in the EU.',
    },
    {
      id: 'sandboxes',
      name: 'Sandboxes and Files',
      state: off ? 'open' : 'in_eu',
      detail: off
        ? 'Sandboxes may run in the US region or on a US provider.'
        : 'Every sandbox runs on Platinum in the EU. Other regions and providers are refused.',
    },
    {
      id: 'models',
      name: 'AI models',
      state: off ? 'open' : 'depends',
      detail: off ? 'Kortix models and subscription logins use providers in the United States.' : DATA_BOUNDARY_MODELS_NOTICE,
    },
    {
      id: 'dictation',
      name: 'Dictation',
      state: blockedState,
      detail: off ? 'Runs on a speech service in the United States.' : 'Off: its speech service runs in the United States.',
    },
    {
      id: 'connectors',
      name: 'Composio and Pipedream connectors',
      state: blockedState,
      detail: off ? 'Run in the United States.' : 'Refused. Native Google connectors still work: they call Google directly.',
    },
    {
      id: 'channels',
      name: 'Chat channels (Slack, Teams, Telegram, Discord, email)',
      state: blockedState,
      detail: off ? 'Run in the United States.' : 'Refused.',
    },
    {
      id: 'web_search',
      name: 'Web search and page fetch',
      state: blockedState,
      detail: off ? 'Run in the United States.' : 'Refused.',
    },
    {
      id: 'push_notifications',
      name: 'Push notifications',
      state: blockedState,
      detail: off ? 'Sent through services in the United States.' : 'Not sent. Email and in-app notifications still arrive.',
    },
  ];
  return {
    boundary,
    complete: !off && parts.every((p) => p.state !== 'open'),
    parts,
    blockers: off ? await dataBoundaryBlockers(accountId) : [],
  };
}

/**
 * Turns the switch on unless a blocker exists, as one decision. The account
 * row stays locked FOR UPDATE from the blocker read to the write. Every write
 * that creates a blocker takes FOR KEY SHARE on the same row first (the
 * database write guard, migration 20261202205151102), so it commits before
 * this read and blocks the switch, or it waits and is refused.
 */
export async function enableAccountDataBoundary(
  accountId: string,
): Promise<{ before: DataBoundary | null; blockers: DataBoundaryBlocker[] }> {
  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ data_boundary: string | null }>(
      sql`select data_boundary from kortix.accounts where account_id = ${accountId} for update`,
    );
    const before: DataBoundary | null = locked[0]?.data_boundary === 'eu' ? 'eu' : null;
    if (before) return { before, blockers: [] };
    // Read on other connections while this transaction holds the lock: they
    // see every committed row, and a guarded write in flight waits for the lock.
    const blockers = await dataBoundaryBlockers(accountId);
    if (blockers.length) return { before, blockers };
    await updateAccountRows(eq(accountsView.accountId, accountId), { dataBoundary: 'eu', updatedAt: new Date() }, tx);
    return { before, blockers: [] };
  });
}

/** Sets the switch. Returns the boundary before the change. Turning it on goes through {@link enableAccountDataBoundary}. */
export async function setAccountDataBoundary(accountId: string, boundary: DataBoundary | null): Promise<DataBoundary | null> {
  const before = await accountDataBoundary(accountId);
  if (before !== boundary) {
    await updateAccountRows(eq(accountsView.accountId, accountId), { dataBoundary: boundary, updatedAt: new Date() });
  }
  return before;
}
