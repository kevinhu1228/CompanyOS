/**
 * Keep a session's sandbox on its agent environment's current `network`.
 *
 * A session's policy is applied at create, before the box's first packet
 * (session-sandbox.ts). It changes when kortix.yaml changes: a base move
 * (`notifyBaseBranchMoved`) applies the new policy to every running session
 * on that branch at once, and a resume applies it to a box that was stopped
 * when it changed. The policy last applied is recorded on the sandbox row
 * (`metadata.network_policy`), so a session whose policy did not change costs
 * no provider call.
 *
 * Never throws: every caller is past the point where a session was reported
 * ready, and a failed apply leaves the policy that was in force (it never
 * loosens anything) and is retried by the next trigger.
 */
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { projectsView } from '../../workspaces/rows';
import { tryGetProvider } from '../../platform/providers';
import type { BlockedConnection } from '../../platform/providers/contract';
import {
  recordedResidentialProxy,
  recordedSessionNetwork,
  recordSessionNetworkPolicy,
  resolveSessionNetwork,
  type SessionNetworkOption,
} from '../../platform/services/session-network';
import { agentSpecFromLoadedAgents, type LoadedAgents, loadProjectAgents, networkFromLoadedAgents } from '../agents';

export type SessionNetworkApplyOutcome = 'applied' | 'stored' | 'unchanged' | 'not-running' | 'no-sandbox' | 'unsupported' | 'failed';

/** Apply the session agent's current environment network to its box, when it differs from what the box enforces. */
export async function applySessionNetworkPolicy(
  sessionId: string,
  context: string,
  preloaded?: LoadedAgents,
): Promise<SessionNetworkApplyOutcome> {
  try {
    const [row] = await db
      .select({
        agentName: projectSessions.agentName,
        sandboxId: sessionSandboxes.sandboxId,
        externalId: sessionSandboxes.externalId,
        provider: sessionSandboxes.provider,
        metadata: sessionSandboxes.metadata,
        projectId: projectsView.projectId,
        repoUrl: projectsView.repoUrl,
        defaultBranch: projectsView.defaultBranch,
        manifestPath: projectsView.manifestPath,
        projectMetadata: projectsView.metadata,
      })
      .from(projectSessions)
      .innerJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, projectSessions.sessionId))
      .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
      .where(eq(projectSessions.sessionId, sessionId))
      .limit(1);
    if (!row?.externalId) return 'no-sandbox';
    // My Kortix runs on its own sandbox with open internet.
    if (isMyKortixAgentName(row.agentName)) return 'unchanged';
    const loaded =
      preloaded ??
      (await loadProjectAgents(
        { projectId: row.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.projectMetadata },
        { rethrowReadErrors: true },
      ));
    // An agent the manifest no longer declares keeps the policy its box has: removing an agent
    // must not open its running sandboxes (an environment change needs project.sandbox.write).
    if (!agentSpecFromLoadedAgents(row.agentName, loaded)) return 'unchanged';
    const network = networkFromLoadedAgents(row.agentName, loaded);
    let desired: SessionNetworkOption | null;
    try {
      desired = (await resolveSessionNetwork(network, row.provider)) ?? null;
    } catch (err) {
      // A restricted environment on a provider that cannot enforce it: it applies at the next
      // start, which refuses to boot (session-network.ts). Never reported as enforced.
      logger.warn('[session-network] the provider cannot enforce this environment network', { sessionId, provider: row.provider, context, error: errorMessage(err) });
      return 'unsupported';
    }
    const current = recordedSessionNetwork(row.metadata);
    if (JSON.stringify(current ?? null) === JSON.stringify(desired) && current !== undefined) return 'unchanged';
    if (current === undefined && desired === null) return 'unchanged'; // a box created before this policy existed: open, as it is
    const provider = tryGetProvider(row.provider);
    if (!provider?.updateNetwork) return 'unsupported';
    // A residential IP stays as it was at create: it changes with the next session.
    const residentialProxy = recordedResidentialProxy(row.metadata);
    const outcome = await provider.updateNetwork(row.externalId, { ...(desired ? { network: desired } : {}), ...(residentialProxy ? { residentialProxy } : {}) });
    if (outcome !== 'not-running') await recordSessionNetworkPolicy(row.sandboxId, desired);
    logger.info('[session-network] policy updated', { sessionId, context, outcome, mode: desired ? (desired.allowOut.length ? 'allow' : 'deny') : 'open' });
    return outcome;
  } catch (err) {
    logger.warn('[session-network] apply failed', { sessionId, context, error: errorMessage(err) });
    return 'failed';
  }
}

/** One fan-out per project per window; a move inside it schedules one trailing fan-out. */
export const NETWORK_APPLY_WINDOW_MS = 10_000;
export const NETWORK_APPLY_CONCURRENCY = 8;
export const MAX_SESSIONS_PER_NETWORK_APPLY = 500;
// replica-local: each API process debounces the base moves it sees; a duplicate fan-out is idempotent.
const pendingProjects = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * The default branch of `projectId` moved: apply the new environment networks to every
 * session of the project with a running box, whatever branch the session is based on
 * (agents are read from the default branch). Stopped boxes catch up on resume.
 */
export function scheduleProjectNetworkApply(projectId: string, branch: string, context: string): void {
  if (pendingProjects.has(projectId)) return;
  pendingProjects.set(
    projectId,
    setTimeout(() => {
      pendingProjects.delete(projectId);
      void applyProjectNetworkPolicies(projectId, branch, context);
    }, NETWORK_APPLY_WINDOW_MS),
  );
}

async function applyProjectNetworkPolicies(projectId: string, branch: string, context: string): Promise<void> {
  try {
    const [project] = await db
      .select({ projectId: projectsView.projectId, repoUrl: projectsView.repoUrl, defaultBranch: projectsView.defaultBranch, manifestPath: projectsView.manifestPath, metadata: projectsView.metadata })
      .from(projectsView)
      .where(eq(projectsView.projectId, projectId))
      .limit(1);
    if (!project || project.defaultBranch !== branch) return;
    // Running boxes take it now. Stopped ones are stored for their next start where the
    // provider holds a policy for a stopped box; elsewhere the resume applies it.
    const sessions = await db
      .select({ sessionId: projectSessions.sessionId })
      .from(projectSessions)
      .innerJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, projectSessions.sessionId))
      .where(and(eq(projectSessions.projectId, projectId), inArray(sessionSandboxes.status, ['active', 'stopped'])))
      .orderBy(desc(sessionSandboxes.updatedAt))
      .limit(MAX_SESSIONS_PER_NETWORK_APPLY);
    if (sessions.length === 0) return;
    const loaded = await loadProjectAgents({ ...project, gitAuthToken: null }, { rethrowReadErrors: true });
    const queue = sessions.map((s) => s.sessionId);
    const counts: Record<string, number> = {};
    await Promise.all(
      Array.from({ length: Math.min(NETWORK_APPLY_CONCURRENCY, queue.length) }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const outcome = await applySessionNetworkPolicy(next, context, loaded);
          counts[outcome] = (counts[outcome] ?? 0) + 1;
        }
      }),
    );
    if (Object.keys(counts).some((key) => key !== 'unchanged')) logger.info('[session-network] base move applied', { projectId, context, ...counts });
  } catch (err) {
    logger.warn('[session-network] base-move fan-out failed', { projectId, context, error: errorMessage(err) });
  }
}

/** What a session's sandbox may reach, and what it was refused (`GET …/sessions/:id/network`). */
export interface SessionNetworkView {
  /** The `environments` entry the session's agent runs in, or null (the Kortix image, open internet). */
  environment: string | null;
  mode: 'open' | 'allow' | 'deny';
  /** As written in kortix.yaml. Kortix's own hosts are reachable in addition to these. */
  allow: string[] | null;
  deny: string[] | null;
  /** The policy the box enforces now, as recorded at create or the last update; null is open internet. */
  enforced: SessionNetworkOption | null;
  /** Refused destinations, newest first; null when the provider does not report them or the box has none yet. */
  blocked: BlockedConnection[] | null;
}

/** The session's network view, for the session's readers. Throws on a session without a sandbox row. */
export async function readSessionNetwork(sessionId: string): Promise<SessionNetworkView | null> {
  const [row] = await db
    .select({
      agentName: projectSessions.agentName,
      externalId: sessionSandboxes.externalId,
      provider: sessionSandboxes.provider,
      metadata: sessionSandboxes.metadata,
      projectId: projectsView.projectId,
      repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch,
      manifestPath: projectsView.manifestPath,
      projectMetadata: projectsView.metadata,
    })
    .from(projectSessions)
    .leftJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, projectSessions.sessionId))
    .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!row) return null;
  const loaded = isMyKortixAgentName(row.agentName)
    ? null
    : await loadProjectAgents({ projectId: row.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.projectMetadata });
  const network = loaded ? networkFromLoadedAgents(row.agentName, loaded) : null;
  const spec = loaded?.specs.find((s) => s.name === (row.agentName === 'default' && loaded.defaultAgent ? loaded.defaultAgent : row.agentName));
  const provider = row.externalId && row.provider ? tryGetProvider(row.provider) : null;
  const blocked = provider?.getBlockedConnections && row.externalId ? await provider.getBlockedConnections(row.externalId).catch(() => null) : null;
  return {
    environment: spec?.environment ?? null,
    mode: network?.allow !== undefined ? 'allow' : network?.deny !== undefined ? 'deny' : 'open',
    allow: network?.allow ?? null,
    deny: network?.deny ?? null,
    enforced: recordedSessionNetwork(row.metadata) ?? null,
    blocked,
  };
}
