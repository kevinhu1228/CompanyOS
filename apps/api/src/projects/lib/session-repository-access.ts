/**
 * A session's repository access follows its agent's CURRENT grant.
 *
 * `project_sessions.metadata.repository_access` says whether a session may use
 * the repository: the Git proxy, the repository routes (`kortix cr`, files,
 * commits), the full config release and the project image. Session create
 * decides it (`repositoryAccessFor`): the agent's grant must allow
 * `project.gitops.read`, and the person who launched the session must hold
 * `project.file.read`. A service account is governed by its own grant alone.
 *
 * Until 2026-11-30 nothing decided it again. A long-lived session (a pinned
 * trigger session, a session that runs for days) kept the value of its create
 * day: a kortix.yaml merge that granted the agent the repository never reached
 * it, so it could not push its commits or open a change request, and no
 * restart helped. The reverse held too: a revoked grant left the session's
 * box served the full config release until it was replaced.
 *
 * Now the same rule runs again, against the default branch's kortix.yaml of
 * the moment, at these points:
 *
 *   - a repository gate that refuses (`sessionRepositoryAccessNow`): a session
 *     whose stored value is `false` is asked again before the refusal, so a
 *     merged grant works on the session's next push or `kortix cr`;
 *   - the daemon's config-release request (box boot, reload, convergence after
 *     a base move): both directions, so the release it is served matches;
 *   - a new box for an existing session (wake onto a new box, restart onto a
 *     new box): both directions, before the box env and image are chosen.
 *
 * It never widens on doubt: a manifest that cannot be read keeps the stored
 * value, and every repository route and the Git proxy still authorize the
 * session's actor (its owner's role ∩ its agent's grant) on every call.
 */
import { projectSessions } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { isServiceAccountActive } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
// Types only: the agents module loads the manifest stack, and the session
// lifecycle modules that import this one must not pull it in at load time.
import type { LoadedAgents } from '../agents';
import { launcherMayReadRepository } from './launcher-repository-access';
import { loadGitProjectRow } from './project-git-row';
import { repositoryAccessFromSessionMetadata } from './session-sandbox-metadata';

/** `DEFAULT_AGENT_SENTINEL` (projects/agents/grants.ts): a session row with no agent name. */
const DEFAULT_AGENT = 'default';

/** Who launched the session, for the launcher half of the rule. */
export type RepositoryLauncher = { kind: 'service_account' } | { kind: 'person'; userId: string | null };

/**
 * THE rule, at create and at every refresh: the agent's grant allows
 * `project.gitops.read`, and the launcher is a service account or a person who
 * may read the files.
 */
export async function repositoryAccessFor(
  input: {
    agentName: string;
    loadedAgents: LoadedAgents;
    launcher: RepositoryLauncher;
    accountId: string;
    projectId: string;
  },
  deps: { launcherMayRead: typeof launcherMayReadRepository } = { launcherMayRead: launcherMayReadRepository },
): Promise<boolean> {
  const { agentGrantAllowsRepository } = await import('../agents');
  if (!agentGrantAllowsRepository(input.agentName, input.loadedAgents)) return false;
  if (input.launcher.kind === 'service_account') return true;
  if (!input.launcher.userId) return false;
  return deps.launcherMayRead(input.launcher.userId, input.accountId, input.projectId);
}

export interface SessionRepositoryAccessRow {
  sessionId: string;
  projectId: string;
  accountId: string;
  agentName: string | null;
  createdBy: string | null;
  metadata: unknown;
}

export interface RefreshRepositoryAccessDeps {
  loadAgents: (projectId: string) => Promise<LoadedAgents | null>;
  isServiceAccount: (accountId: string, userId: string) => Promise<boolean>;
  launcherMayRead: typeof launcherMayReadRepository;
  /** Store the decided value; `projectId` is the session's project. */
  persist: (sessionId: string, access: boolean, projectId: string) => Promise<void>;
}

async function loadAgentsForProject(projectId: string): Promise<LoadedAgents | null> {
  const project = await loadGitProjectRow(projectId);
  if (!project?.defaultBranch) return null;
  const { loadProjectAgents } = await import('../agents');
  // The read session create makes: the default branch, no `ls-remote` when the
  // tip was proven inside the refresh interval, and a read error rethrown.
  return loadProjectAgents(
    {
      projectId,
      repoUrl: project.repoUrl ?? '',
      defaultBranch: project.defaultBranch,
      manifestPath: project.manifestPath ?? 'kortix.yaml',
      gitAuthToken: null,
      metadata: project.metadata,
    },
    { forceRefresh: 'tip-proof', rethrowReadErrors: true },
  );
}

/** One statement: a concurrent metadata write keeps every other key. */
async function persistRepositoryAccess(sessionId: string, access: boolean, projectId: string): Promise<void> {
  const patch = { repository_access: access, workspace_mode: access ? 'branch' : 'runtime' };
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(projectSessions.sessionId, sessionId));
  followRepositoryAccessLater(sessionId, projectId);
}

// replica-local: the mount follows this process started; tests await them (repositoryAccessFollowsSettled).
const following = new Set<Promise<void>>();

/**
 * The project folder mount follows repository access (drives/project-folder.ts),
 * after the answer: the caller never waits for a box. Loaded here: the drive
 * service must not load with the session lifecycle modules.
 */
function followRepositoryAccessLater(sessionId: string, projectId: string): void {
  const follow = import('../../drives/service')
    .then(({ followRepositoryAccess }) => followRepositoryAccess(sessionId, projectId))
    .catch((error: unknown) => {
      logger.warn('[session-repository-access] the project folder mount did not follow the change; the session\'s next mount pass brings it in line', {
        session_id: sessionId,
        error: errorMessage(error),
      });
    })
    .finally(() => following.delete(follow));
  following.add(follow);
}

/** Resolves when every project folder follow this process started has finished. */
export async function repositoryAccessFollowsSettled(): Promise<void> {
  await Promise.all([...following]);
}

const defaultDeps: RefreshRepositoryAccessDeps = {
  loadAgents: loadAgentsForProject,
  isServiceAccount: isServiceAccountActive,
  launcherMayRead: launcherMayReadRepository,
  persist: persistRepositoryAccess,
};

/**
 * Decide the session's repository access from the current kortix.yaml and
 * store it when it changed. Returns the value the caller must use now.
 *
 * `only: 'grant'` asks only to turn access on (a refusing gate); a stored
 * `true` is then returned as is.
 */
export async function refreshSessionRepositoryAccess(
  session: SessionRepositoryAccessRow,
  opts: { only?: 'grant' } = {},
  deps: RefreshRepositoryAccessDeps = defaultDeps,
): Promise<boolean> {
  const stored = repositoryAccessFromSessionMetadata(session.metadata);
  if (stored && opts.only === 'grant') return true;
  let decided: boolean;
  try {
    const loadedAgents = await deps.loadAgents(session.projectId);
    // No default branch: no kortix.yaml to decide from. Keep what create decided.
    if (!loadedAgents) return stored;
    // Trigger runs are re-owned to the agent's service account
    // (trigger-session-access.ts); that account is governed by its grant.
    const launcher: RepositoryLauncher =
      session.createdBy && (await deps.isServiceAccount(session.accountId, session.createdBy))
        ? { kind: 'service_account' }
        : { kind: 'person', userId: session.createdBy };
    decided = await repositoryAccessFor(
      {
        agentName: session.agentName ?? DEFAULT_AGENT,
        loadedAgents,
        launcher,
        accountId: session.accountId,
        projectId: session.projectId,
      },
      { launcherMayRead: deps.launcherMayRead },
    );
  } catch (error) {
    // Never decide on a failed read: the stored value stands.
    logger.warn('[session-repository-access] could not decide repository access; the stored value stands', {
      session_id: session.sessionId,
      project_id: session.projectId,
      error: errorMessage(error),
    });
    return stored;
  }
  if (decided === stored) return stored;
  await deps.persist(session.sessionId, decided, session.projectId);
  logger.info('[session-repository-access] repository access follows the current agent grant', {
    session_id: session.sessionId,
    project_id: session.projectId,
    agent: session.agentName,
    from: stored,
    to: decided,
  });
  return decided;
}

/**
 * May this session use the repository right now? The stored value, and for a
 * stored `false` the rule asked again: a grant merged since the session started
 * takes effect at the gate that would otherwise refuse.
 */
export async function sessionRepositoryAccessNow(
  input: { sessionId: string; accountId: string; projectId: string },
  deps?: RefreshRepositoryAccessDeps,
): Promise<boolean> {
  const [session] = await db
    .select({
      agentName: projectSessions.agentName,
      createdBy: projectSessions.createdBy,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, input.sessionId),
        eq(projectSessions.accountId, input.accountId),
        eq(projectSessions.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (!session) return false;
  return refreshSessionRepositoryAccess({ ...input, ...session }, { only: 'grant' }, deps);
}
