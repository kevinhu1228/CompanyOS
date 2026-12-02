/**
 * Auto-merge: a change request an agent session opened merges by itself, right
 * after it opens and after each push to its branch, when
 *
 *   1. the project flag `change_request_automerge` is on, and
 *   2. the agent that opened it holds `project.config.automerge`:
 *      - a governed agent (an agent principal with a kortix.yaml grant): the
 *        grant names the action (an entry, a group wildcard, or `*` / `all`)
 *        AND its IAM ceiling holds it. Checked explicitly, never through
 *        `authorize` alone: a launcher's super-admin standing must not reach
 *        the agent;
 *      - a My Kortix session (grant `all`, no service account, acts as the
 *        person who started it): that person's role holds the action. The
 *        person asked for the change in chat.
 *
 * The merge runs `mergeChangeRequest` (`change-request-merge.ts`), the same
 * service as a person's merge: per-section permissions, the grant ceiling,
 * the secret check (no override), the kortix.yaml validation and the
 * base-moved retry. Merged: `merged_by` is the agent (its service account; the
 * person for My Kortix) and `merge_mode` is `auto`. A check that needs a
 * person keeps the request open and records why (`metadata.auto_merge`,
 * served as `auto_merge`).
 *
 * A person outside a session never auto-merges. With the flag off nothing here
 * runs and nothing is recorded.
 */
import type { AgentGrant, changeRequests } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForToken, isAgentPrincipalActor, type Actor } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { logger } from '../lib/logger';
import { grantHolds } from './agents/automerge-grant';
import { mergeChangeRequest } from './change-request-merge';
import {
  getCrById,
  openChangeRequestsOfSessionBranch,
  recordAutoMergeHeld,
  type AutoMergeRecord,
} from './change-requests';
import type { ProjectRow } from './lib/serializers';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

const AUTOMERGE = PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE;

/** The agent's grant or ceiling lacks `project.config.automerge`. */
export const CR_AUTOMERGE_NOT_PERMITTED = 'CR_AUTOMERGE_NOT_PERMITTED';
/** The session's agent has no kortix.yaml grant: it is not governed, so it never merges by itself. */
export const CR_AUTOMERGE_AGENT_UNGOVERNED = 'CR_AUTOMERGE_AGENT_UNGOVERNED';
/** Auto-merge could not run to a verdict (an unexpected error). */
export const CR_AUTOMERGE_FAILED = 'CR_AUTOMERGE_FAILED';

const PERSON_MERGES = 'It stays open for a person to review and merge.';

/** The session that pushed or opened the request, as the request authenticated it. */
export interface AutoMergeSession {
  actor: Actor;
  /** The grant the session's token carries; null for an ungoverned session. */
  agentGrant: AgentGrant | null;
  sessionId: string;
  authType?: string;
}

type Gate =
  | { ok: true; mergedBy: string; agent: string | null }
  | { ok: false; code: string; reason: string; agent: string | null };

/** May this session's agent merge its own change request without review? */
async function automergeGate(project: ProjectRow, session: AutoMergeSession): Promise<Gate> {
  const { actor, agentGrant } = session;
  const agent = agentGrant?.agent ?? null;
  const ceiling = async () => (await authorize(actor, AUTOMERGE, { type: 'project', id: project.projectId })).allowed;
  const credential = actor.credential;
  if (isAgentPrincipalActor(actor) && credential.kind === 'agent_session' && agentGrant) {
    if (!grantHolds(agentGrant, AUTOMERGE)) {
      return {
        ok: false,
        code: CR_AUTOMERGE_NOT_PERMITTED,
        agent,
        reason:
          `Agent "${agentGrant.agent}" is not granted "${AUTOMERGE}" in kortix.yaml, so its change request does not merge by itself. ` +
          `${PERSON_MERGES} To let it merge by itself, add "${AUTOMERGE}" to the agent's kortix_permissions.`,
      };
    }
    if (!(await ceiling())) {
      return {
        ok: false,
        code: CR_AUTOMERGE_NOT_PERMITTED,
        agent,
        reason:
          `The role bound to agent "${agentGrant.agent}" does not hold "${AUTOMERGE}", so its change request does not merge by itself. ` +
          `${PERSON_MERGES} A workspace admin can add it to the agent's role in Settings.`,
      };
    }
    return { ok: true, mergedBy: credential.serviceAccountId, agent };
  }
  // My Kortix: the platform's own coordinator. Its token names no service
  // account and acts as the person who started the session.
  if (agentGrant && isMyKortixAgentName(agentGrant.agent) && credential.kind === 'pat') {
    if (!(await ceiling())) {
      return {
        ok: false,
        code: CR_AUTOMERGE_NOT_PERMITTED,
        agent,
        reason:
          `The person who started this session does not hold "${AUTOMERGE}", so the change request does not merge by itself. ${PERSON_MERGES}`,
      };
    }
    return { ok: true, mergedBy: actor.userId, agent };
  }
  return {
    ok: false,
    code: CR_AUTOMERGE_AGENT_UNGOVERNED,
    agent,
    reason: `The agent of this session has no grant in kortix.yaml, so its change request does not merge by itself. ${PERSON_MERGES}`,
  };
}

function record(status: AutoMergeRecord['status'], fields: Omit<AutoMergeRecord, 'status' | 'checked_at'>): AutoMergeRecord {
  return { status, ...fields, checked_at: new Date().toISOString() };
}

/** The refusal body as one sentence a person can act on. */
function refusalReason(body: Record<string, unknown>): string {
  const error = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : 'The merge was refused.';
  return `${error} ${PERSON_MERGES}`;
}

/**
 * Run auto-merge for one change request this session opened. Returns the row
 * as it stands after the run (merged, or open with `metadata.auto_merge`), or
 * null when auto-merge does not apply: the flag is off, or the request is not
 * this session's. Never throws: an error records a held request and logs.
 */
export async function autoMergeChangeRequest(input: {
  project: ProjectRow;
  cr: ChangeRequestRow;
  session: AutoMergeSession;
  /** The head commit the caller saw, recorded on a held request. */
  headSha?: string | null;
}): Promise<ChangeRequestRow | null> {
  const { project, cr, session } = input;
  if (!resolveFeatureFlag(project.metadata, 'change_request_automerge')) return null;
  if (!cr.originSessionId || cr.originSessionId !== session.sessionId) return null;
  const headSha = input.headSha ?? cr.headCommitSha ?? null;
  const agentName = session.agentGrant?.agent ?? null;
  const hold = async (code: string, reason: string, agent: string | null) =>
    (await recordAutoMergeHeld(cr.crId, record('held', { code, reason, agent, head_commit_sha: headSha }))) ??
    (await getCrById(cr.crId, project.projectId));
  try {
    const gate = await automergeGate(project, session);
    if (!gate.ok) return await hold(gate.code, gate.reason, gate.agent);
    // The row the caller read may be seconds old: a person may have closed it.
    const fresh = await getCrById(cr.crId, project.projectId);
    if (!fresh || fresh.status !== 'open') return fresh;
    const merged = await mergeChangeRequest({
      caller: { actor: session.actor, authType: session.authType, isSessionPrincipal: true, agentGrant: session.agentGrant },
      project,
      cr: fresh,
      mode: 'auto',
      mergedBy: gate.mergedBy,
      metadataPatch: {
        auto_merge: record('merged', { code: null, reason: null, agent: gate.agent, head_commit_sha: null }),
      },
    });
    if (merged.ok) {
      logger.info('[cr-automerge] merged', { projectId: project.projectId, cr: cr.number, agent: gate.agent });
      return merged.row;
    }
    logger.info('[cr-automerge] held', { projectId: project.projectId, cr: cr.number, code: merged.code });
    return await hold(merged.code, refusalReason(merged.body), gate.agent);
  } catch (error) {
    logger.warn('[cr-automerge] could not run; the request stays open', {
      projectId: project.projectId,
      cr: cr.number,
      error: error instanceof Error ? error.name : typeof error,
    });
    return hold(
      CR_AUTOMERGE_FAILED,
      `Auto-merge could not check change request #${cr.number}. ${PERSON_MERGES} The next push to its branch checks it again.`,
      agentName,
    ).catch(() => null);
  }
}

/** One branch ref a push wrote: `refs/heads/<branch>` and its new tip. */
export interface PushedBranch {
  ref: string;
  newSha: string;
}

/**
 * After a push through the git proxy: run auto-merge for every open change
 * request the pushing session opened from a branch it pushed. Fire-and-forget
 * from the proxy; never throws.
 */
export async function autoMergeAfterPush(input: {
  project: ProjectRow;
  /** The pushing session: its id, its user, and the token it authenticated with. */
  sessionId: string;
  userId: string | null;
  tokenId: string | null;
  agentGrant: AgentGrant | null;
  updates: readonly PushedBranch[];
}): Promise<ChangeRequestRow[]> {
  const { project } = input;
  if (!resolveFeatureFlag(project.metadata, 'change_request_automerge')) return [];
  const branches = input.updates
    .filter((u) => u.ref.startsWith('refs/heads/') && !/^0+$/.test(u.newSha))
    .map((u) => ({ branch: u.ref.slice('refs/heads/'.length), newSha: u.newSha }));
  if (branches.length === 0 || !input.userId || !input.tokenId) return [];
  try {
    const actor = await actorForToken(input.userId, project.accountId, input.tokenId, { sessionId: input.sessionId });
    const session: AutoMergeSession = { actor, agentGrant: input.agentGrant, sessionId: input.sessionId };
    const out: ChangeRequestRow[] = [];
    for (const { branch, newSha } of branches) {
      for (const cr of await openChangeRequestsOfSessionBranch(project.projectId, branch, input.sessionId)) {
        const row = await autoMergeChangeRequest({ project, cr, session, headSha: newSha });
        if (row) out.push(row);
      }
    }
    return out;
  } catch (error) {
    logger.warn('[cr-automerge] after-push run failed', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
