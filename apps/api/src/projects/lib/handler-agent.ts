/**
 * What a trigger or event handler may reach, asked of whoever builds it and
 * again of its owner at every automatic fire.
 *
 * The agent it starts: `default` resolves exactly as session creation
 * resolves it (KRTX-1720): kortix.yaml's `default_agent` first; the metadata
 * mirror, which can lag a git push, only when the manifest names none. Every
 * path that lets someone start a handler's agent (create, manual run, an emit,
 * an automatic fire) asks about this name, never the `default` sentinel.
 *
 * The App it names (an App target, or the App a `type: app` trigger hears):
 * the App routes' own gate, `project.app.read` plus the App's access policy,
 * and an agent session's App grant. A refusal reads as a missing App, so a
 * teammate's private App is never disclosed.
 */
import { apps, projectSessions } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { appVisibleToUser, isAppAdmin } from '../../apps/access';
import { authorize } from '../../iam';
import { agentMayOpenApp } from '../../iam/agent-scope';
import { getAgentGrant } from '../../middleware/agent-scope';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { isMyKortixAgentName } from '@kortix/shared';
import { db } from '../../shared/db';
import { projectCapabilityAllowed } from './http-project-access';
import type { Actor } from '../../iam/actor';
import { actorForUser } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam';
import { assertActorMayRunAgent } from './agent-access';
import { assertMayRunAgent } from './http-agent-access';
import type { ProjectRow } from './serializers';

/**
 * `fresh`: read kortix.yaml at the branch tip (a person creating or firing a
 * handler, rare and deliberate). Otherwise the mirrored manifest, as every
 * emit and every automatic fire would otherwise pay a git round trip.
 */
export async function resolveHandlerAgent(project: ProjectRow, agent: string, opts: { fresh?: boolean } = {}): Promise<string> {
  if (agent !== 'default') return agent;
  // Loaded here, not at the top: only `default` needs the manifest, and session-create is a large module graph.
  const [{ loadProjectAgents }, { withProjectGitAuth }, { resolveSessionAgentName }] = await Promise.all([
    import('../agents'),
    import('./git'),
    import('./session-create'),
  ]);
  const mirrored = (project.metadata as Record<string, unknown> | null)?.default_agent;
  const manifest = await loadProjectAgents(await withProjectGitAuth(project), opts.fresh ? { forceRefresh: 'tip-proof' } : {}).catch(() => null);
  return resolveSessionAgentName({
    requestedAgent: null,
    manifestDefaultAgent: manifest?.defaultAgent?.trim() || null,
    mirroredDefaultAgent: typeof mirrored === 'string' && mirrored.trim() ? mirrored.trim() : null,
  });
}

/** May the caller start, through a handler, the agent `agent` names? Throws `403 agent_not_accessible`; returns the agent. */
export async function authorizeHandlerAgent(c: Context, loaded: { row: ProjectRow; userId: string }, agent: string, action: string): Promise<string> {
  const name = await resolveHandlerAgent(loaded.row, agent, { fresh: true });
  await assertMayRunAgent(c, loaded.row.accountId, loaded.row.projectId, name, action);
  return name;
}

/**
 * Why a runtime handler's owner may no longer start its agent, or null when
 * they may: an automatic fire re-asks, so a grant withdrawn after the handler
 * was built stops it.
 */
export async function ownerAgentRefusal(project: ProjectRow, ownerUserId: string, agent: string): Promise<string | null> {
  const name = await resolveHandlerAgent(project, agent);
  const actor: Actor = actorForUser(ownerUserId, project.accountId);
  try {
    await assertActorMayRunAgent(actor, null, project.projectId, name, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE);
    return null;
  } catch {
    return `this handler's owner may not run the ${name} agent`;
  }
}

async function liveApp(projectId: string, slug: string) {
  const [row] = await db
    .select({ appId: apps.appId, accountId: apps.accountId, projectId: apps.projectId, accessMode: apps.accessMode, createdBy: apps.createdBy })
    .from(apps)
    .where(and(eq(apps.projectId, projectId), eq(apps.slug, slug), isNull(apps.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * May this person bind a handler that calls the App? Its access policy, except
 * a password App: the handler would call it past its password, so only its
 * owner or an App admin (a project manager) may.
 */
async function personMayCall(app: NonNullable<Awaited<ReturnType<typeof liveApp>>>, userId: string): Promise<boolean> {
  if (app.accessMode === 'password') return app.createdBy === userId || (await isAppAdmin(app, userId));
  return appVisibleToUser(app, userId);
}

const missingApp = (slug: string) => `No App "${slug}" in this project. Create or deploy it first: kortix apps deploy ${slug}`;

/**
 * Why the caller may not bind a handler to App `slug`, or null when they may.
 * A person: `project.app.read` and the App's access policy. An agent session:
 * as the App routes judge it, by its own App grant; My Kortix acts for its
 * person with exactly their rights (AGENT = HUMAN), so it is judged as that
 * person. An agent refused for an App its person may use is told how to
 * grant it; anyone else reads the App as missing.
 */
export async function handlerAppProblem(c: Context, loaded: { row: ProjectRow; userId: string }, slug: string): Promise<string | null> {
  const app = await liveApp(loaded.row.projectId, slug);
  if (!app) return missingApp(slug);
  const grant = getAgentGrant(c);
  const person = getRequestOnBehalfOf(c);
  const personMay = async (userId: string) =>
    (await authorize(actorForUser(userId, loaded.row.accountId), PROJECT_ACTIONS.PROJECT_APP_READ, { type: 'project', id: loaded.row.projectId })).allowed &&
    (await personMayCall(app, userId));
  if (!grant) {
    const allowed =
      (await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_APP_READ)) &&
      (await personMayCall(app, loaded.userId));
    return allowed ? null : missingApp(slug);
  }
  if (isMyKortixAgentName(grant.agent) && person) return (await personMay(person)) ? null : missingApp(slug);
  const allowed =
    (await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_APP_READ)) &&
    // A password App is never an agent's to call: its password stands for people.
    app.accessMode !== 'password' &&
    (app.accessMode === 'project' || app.accessMode === 'public' || agentMayOpenApp(grant, slug));
  if (allowed) return null;
  if (person && (await personMay(person))) {
    return `Agent "${grant.agent}" has no grant for App "${slug}": add the App to agents.${grant.agent}.apps in kortix.yaml, or share the App with the workspace.`;
  }
  return missingApp(slug);
}

/** Why a runtime handler's owner may no longer reach App `slug`, or null when they may. */
export async function ownerAppRefusal(project: ProjectRow, ownerUserId: string, slug: string): Promise<string | null> {
  const app = await liveApp(project.projectId, slug);
  if (!app) return `App "${slug}" is gone`;
  const verdict = await authorize(actorForUser(ownerUserId, project.accountId), PROJECT_ACTIONS.PROJECT_APP_READ, { type: 'project', id: project.projectId });
  return verdict.allowed && (await personMayCall(app, ownerUserId)) ? null : `this handler's owner may not use App "${slug}"`;
}

/**
 * The run authorizer of an event a person wrote (a prompt, a channel message,
 * a goal): they may not start, through a handler, an agent they may not run
 * themselves. Memoized per agent for one event.
 */
type HandlerSpec = { agent: string; sessionMode?: string | null; pinnedSessionId?: string | null; target?: { app?: string | null } | null };

/** The agent a handler starts: a pinned session's own agent, else its declared one (`default` resolved). */
export async function handlerAgentName(project: ProjectRow, spec: HandlerSpec): Promise<string> {
  const pinned = spec.sessionMode === 'pinned' && spec.pinnedSessionId ? await pinnedSessionAgent(project.projectId, spec.pinnedSessionId) : null;
  return pinned ?? resolveHandlerAgent(project, spec.agent);
}

export function personRunAuthorizer(project: ProjectRow, userId: string): (spec: HandlerSpec) => Promise<string | null> {
  const verdicts = new Map<string, Promise<string | null>>();
  const actor = actorForUser(userId, project.accountId);
  return async (spec) => {
    // An App target runs code: the author must be allowed to use that App.
    if (spec.target?.app) {
      const refusal = await ownerAppRefusal(project, userId, spec.target.app);
      return refusal ? `the person who wrote this event may not use App "${spec.target.app}", so it does not run through this handler` : null;
    }
    const name = await handlerAgentName(project, spec);
    let verdict = verdicts.get(name);
    if (!verdict) {
      verdict = assertActorMayRunAgent(actor, null, project.projectId, name, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE)
        .then(() => null)
        .catch(() => `the person who wrote this event may not run the ${name} agent, so it does not start through this handler`);
      verdicts.set(name, verdict);
    }
    return verdict;
  };
}

/** The agent of a pinned session, whatever its state: the agent a pinned fire runs. Null when the session is gone. */
export async function pinnedSessionAgent(projectId: string, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  return row?.agentName ?? null;
}
