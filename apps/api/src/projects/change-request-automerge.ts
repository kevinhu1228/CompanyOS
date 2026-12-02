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
 *        person who started it): its grant holds the action AND that person's
 *        role does. The person asked for the change in chat.
 *
 * Only a request the session's own credential opened while the flag was on
 * (`metadata.auto_merge_origin`, written by the create route): a person who
 * names a session as a request's origin never gets it merged as the agent.
 *
 * The merge runs `mergeChangeRequest` (`change-request-merge.ts`), the same
 * service as a person's merge: per-section permissions, the grant ceiling,
 * the secret check (no override), the kortix.yaml validation and the
 * base-moved retry. Merged: `merged_by` is the agent (its service account; the
 * person for My Kortix) and `merge_mode` is `auto`. Held: the request stays
 * open with `metadata.auto_merge` (served as `auto_merge`): a check that needs
 * a person (`retryable: false`), or a transient failure that the next push
 * checks again (`retryable: true`).
 *
 * One automatic run per request at a time (a lease in `metadata`; the request
 * serves `auto_merge.status: "checking"` while it is held). A run checks the
 * commit it was started for, or a newer branch tip that contains it. A push
 * that arrives during a run leaves its head for the holder, which checks that
 * head next. Runs, adopted heads and retries together: at most `MAX_RUNS`.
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
  AUTO_MERGE_ORIGIN_KEY,
  countAutoMergesSince,
  getCrById,
  noteAutoMergePendingHead,
  openChangeRequestsOfSessionBranch,
  recordAutoMergeHeld,
  releaseAutoMergeLease,
  renewAutoMergeLease,
  takeAutoMergeLease,
  takeAutoMergePendingHead,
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
/** The project reached `AUTOMERGE_DAILY_LIMIT` automatic merges in 24 hours. */
export const CR_AUTOMERGE_DAILY_LIMIT = 'CR_AUTOMERGE_DAILY_LIMIT';

/**
 * At most this many automatic merges per project in a rolling 24 hours. A
 * brake on loops with no person in them: a `change_request` trigger that
 * starts an agent which changes a file merges, fires the trigger, changes,
 * merges again. The busiest prod project opened about 24 change requests a
 * day over 30 days (2026-12), so 100 stops a loop and no real workload.
 */
export const AUTOMERGE_DAILY_LIMIT = 100;

/** A run holds its request's lease this long; a run that dies frees it on expiry. */
const LEASE_TTL_MS = 60_000;
/** Checks one lease holder makes: the first, adopted heads and retries together. */
const MAX_RUNS = 3;
/** After a push: the waits before the 2 more attempts of a transient hold. */
const PUSH_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/**
 * Refusals that say nothing about the change itself: the next push checks it
 * again. Their reason is our own sentence, never the refusal's text (a git
 * failure can name the remote URL).
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'CR_GOVERNANCE_UNVERIFIED',
  'CR_HEAD_MOVED',
  'CR_HEAD_NOT_PUSHED',
  'MANIFEST_UNREADABLE',
  'CR_MERGE_FAILED',
  CR_AUTOMERGE_FAILED,
]);


/**
 * The create route waits this long for its inline run, of the 25 s request
 * deadline; past it, it answers with the row as it stands and the run
 * finishes in the background.
 */
const CREATE_BUDGET_MS = 15_000;
let createBudget = CREATE_BUDGET_MS;
export function createAutomergeBudgetMs(): number {
  return createBudget;
}
/** Tests: shorten the create route's wait. */
export function setCreateAutomergeBudgetForTests(ms: number | null): void {
  createBudget = ms ?? CREATE_BUDGET_MS;
}

let sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms);
/** Tests: replace the wait between push attempts. */
export function setAutoMergeSleepForTests(fn: ((ms: number) => Promise<unknown>) | null): void {
  sleep = fn ?? ((ms) => Bun.sleep(ms));
}

let renewLease = renewAutoMergeLease;
/** Tests: replace the lease renewal (to make it fail). */
export function setAutoMergeRenewForTests(fn: typeof renewAutoMergeLease | null): void {
  renewLease = fn ?? renewAutoMergeLease;
}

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
        reason: `Agent "${agentGrant.agent}" is not granted "${AUTOMERGE}" in kortix.yaml.`,
      };
    }
    if (!(await ceiling())) {
      return {
        ok: false,
        code: CR_AUTOMERGE_NOT_PERMITTED,
        agent,
        reason: `The role bound to agent "${agentGrant.agent}" does not hold "${AUTOMERGE}".`,
      };
    }
    return { ok: true, mergedBy: credential.serviceAccountId, agent };
  }
  // My Kortix: the platform's own coordinator. Its token names no service
  // account and acts as the person who started the session. Its grant is
  // checked too: never `authorize` alone.
  if (agentGrant && isMyKortixAgentName(agentGrant.agent) && credential.kind === 'pat') {
    if (!grantHolds(agentGrant, AUTOMERGE) || !(await ceiling())) {
      return {
        ok: false,
        code: CR_AUTOMERGE_NOT_PERMITTED,
        agent,
        reason: `The person who started this session, or its grant, does not hold "${AUTOMERGE}".`,
      };
    }
    return { ok: true, mergedBy: actor.userId, agent };
  }
  return {
    ok: false,
    code: CR_AUTOMERGE_AGENT_UNGOVERNED,
    agent,
    reason: `The agent of this session has no grant in kortix.yaml, so it cannot hold "${AUTOMERGE}".`,
  };
}

function record(status: AutoMergeRecord['status'], fields: Omit<AutoMergeRecord, 'status' | 'checked_at'>): AutoMergeRecord {
  return { status, ...fields, checked_at: new Date().toISOString() };
}

/**
 * The cause of a hold, one sentence. `retryable` says whether it runs again;
 * each client frames it. A transient hold never quotes the refusal (a git
 * failure can name the remote URL).
 */
function holdReason(code: string, body: Record<string, unknown>, cr: ChangeRequestRow, expectedHeadSha: string | null): string {
  if (code === 'CR_HEAD_NOT_PUSHED' && expectedHeadSha) {
    return `The pushed commit ${expectedHeadSha.slice(0, 12)} is not on branch "${cr.headRef}".`;
  }
  if (code === 'CR_MERGE_FAILED') return 'The merge failed in git.';
  if (code === 'CR_HEAD_MOVED') return `Branch "${cr.headRef}" moved while it was checked.`;
  if (code === 'CR_GOVERNANCE_UNVERIFIED' || code === 'MANIFEST_UNREADABLE') return `The change on branch "${cr.headRef}" could not be read.`;
  if (RETRYABLE_CODES.has(code)) return 'Auto-merge stopped on an unexpected error.';
  const error = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : 'The merge was refused.';
  return error;
}

interface RunInput {
  project: ProjectRow;
  cr: ChangeRequestRow;
  session: AutoMergeSession;
  /** The lease this run holds: every record it writes requires it. */
  token: string;
  expectedHeadSha: string | null;
  notifyOriginSession?: () => boolean;
}

type RunResult =
  | { kind: 'done'; row: ChangeRequestRow | null }
  | { kind: 'held'; row: ChangeRequestRow | null; retryable: boolean };

/** One check-and-merge of a request this run holds the lease of. Never throws. */
async function runOnce(input: RunInput): Promise<RunResult> {
  const { project, cr, session, expectedHeadSha, token } = input;
  const agentName = session.agentGrant?.agent ?? null;
  const hold = async (code: string, reason: string, agent: string | null, headSha: string | null): Promise<RunResult> => {
    const retryable = RETRYABLE_CODES.has(code);
    // A pushed commit not on the branch says nothing about the change: a hold
    // that needs a person stays, the branch still holds what it describes.
    const row =
      (await recordAutoMergeHeld(cr.crId, record('held', { code, reason, agent, head_commit_sha: headSha, retryable }), token, {
        keepFinalHold: code === 'CR_HEAD_NOT_PUSHED',
      })) ?? (await getCrById(cr.crId, project.projectId));
    return { kind: 'held', row, retryable };
  };
  try {
    const gate = await automergeGate(project, session);
    if (!gate.ok) return await hold(gate.code, gate.reason, gate.agent, null);
    // The row the caller read may be seconds old: a person may have closed it.
    const fresh = await getCrById(cr.crId, project.projectId);
    if (!fresh || fresh.status !== 'open') return { kind: 'done', row: fresh };
    // Counted only past the gate, so a project without the action pays nothing.
    if ((await countAutoMergesSince(project.projectId, new Date(Date.now() - 24 * 60 * 60 * 1000))) >= AUTOMERGE_DAILY_LIMIT) {
      return await hold(
        CR_AUTOMERGE_DAILY_LIMIT,
        `This workspace reached ${AUTOMERGE_DAILY_LIMIT} automatic merges in 24 hours.`,
        gate.agent,
        null,
      );
    }
    const merged = await mergeChangeRequest({
      caller: { actor: session.actor, authType: session.authType, isSessionPrincipal: true, agentGrant: session.agentGrant },
      project,
      cr: fresh,
      mode: 'auto',
      mergedBy: gate.mergedBy,
      expectedHeadSha,
      notifyOriginSession: input.notifyOriginSession,
      metadataPatch: {
        auto_merge: record('merged', { code: null, reason: null, agent: gate.agent, head_commit_sha: null, retryable: false }),
      },
    });
    if (merged.ok) {
      logger.info('[cr-automerge] merged', { projectId: project.projectId, cr: cr.number, agent: gate.agent });
      return { kind: 'done', row: merged.row };
    }
    // Another merge landed this request meanwhile: that outcome stands.
    if (merged.code === 'CR_ALREADY_MERGED') return { kind: 'done', row: await getCrById(cr.crId, project.projectId) };
    logger.info('[cr-automerge] held', { projectId: project.projectId, cr: cr.number, code: merged.code });
    return await hold(merged.code, holdReason(merged.code, merged.body, cr, expectedHeadSha), gate.agent, merged.headSha ?? null);
  } catch (error) {
    logger.warn('[cr-automerge] could not run; the request stays open', {
      projectId: project.projectId,
      cr: cr.number,
      error: error instanceof Error ? error.name : typeof error,
    });
    return hold(CR_AUTOMERGE_FAILED, holdReason(CR_AUTOMERGE_FAILED, {}, cr, expectedHeadSha), agentName, null).catch(() => ({
      kind: 'done' as const,
      row: null,
    }));
  }
}

/**
 * Run auto-merge for one change request this session opened. Returns the row
 * as it stands after the run (merged, or open with `metadata.auto_merge`), or
 * null when auto-merge does not apply (the flag is off, the request is not
 * this session's own) or another run holds the request. Never throws.
 *
 * `retries: 'push'` (after a push, in the background) makes up to 2 more
 * attempts of a transient hold, 1 s and 3 s apart; `'none'` (the create
 * route) makes one. The durable retry and a run lost to a process stop belong
 * to the worker job of plan task P1.5.
 */
export async function autoMergeChangeRequest(input: {
  project: ProjectRow;
  cr: ChangeRequestRow;
  session: AutoMergeSession;
  /** After a push: the commit the push wrote. The checks must read it, or a newer tip that contains it. */
  expectedHeadSha?: string | null;
  retries?: 'none' | 'push';
  /** Read when a merge lands: false skips the origin session's merge notice. */
  notifyOriginSession?: () => boolean;
  /** Called once this run holds the lease: the request now serves `checking`. */
  onLeaseTaken?: () => void;
}): Promise<ChangeRequestRow | null> {
  const { project, cr, session } = input;
  if (!resolveFeatureFlag(project.metadata, 'change_request_automerge')) return null;
  if (!cr.originSessionId || cr.originSessionId !== session.sessionId) return null;
  if ((cr.metadata as Record<string, unknown> | null)?.[AUTO_MERGE_ORIGIN_KEY] !== session.sessionId) return null;
  const token = crypto.randomUUID();
  try {
    if (!(await takeAutoMergeLease(cr.crId, token, LEASE_TTL_MS))) {
      // Another run holds it: leave this head for that run, record nothing.
      // When the holder released meanwhile, nobody would check this head:
      // take the lease and run, once.
      if (!input.expectedHeadSha) return null;
      if (await noteAutoMergePendingHead(cr.crId, input.expectedHeadSha)) return null;
      if (!(await takeAutoMergeLease(cr.crId, token, LEASE_TTL_MS))) return null;
    }
  } catch {
    return null;
  }
  input.onLeaseTaken?.();
  const last = await runHoldingLease(input, token);
  // The row as the caller should serve it: without this run's lease.
  const released = await releaseAutoMergeLease(cr.crId, token).catch(() => null);
  return released ?? last;
}

/** The runs of one lease holder; the row the last run left. Never throws. */
async function runHoldingLease(
  input: Parameters<typeof autoMergeChangeRequest>[0],
  token: string,
): Promise<ChangeRequestRow | null> {
  const { project, cr, session } = input;
  let last: ChangeRequestRow | null = null;
  try {
    const delays = input.retries === 'push' ? [...PUSH_RETRY_DELAYS_MS] : [];
    let expectedHeadSha = input.expectedHeadSha ?? null;
    for (let runs = 1; ; runs += 1) {
      const result = await runOnce({ project, cr, session, token, expectedHeadSha, notifyOriginSession: input.notifyOriginSession });
      last = result.row;
      if (result.kind === 'done' || runs >= MAX_RUNS) return last;
      // A push arrived during this run: check what it wrote next.
      let pending = await takeAutoMergePendingHead(cr.crId, token);
      if (!(pending && pending !== expectedHeadSha)) {
        if (!result.retryable || delays.length === 0) return last;
        await sleep(delays.shift()!);
        if (!(await renewLease(cr.crId, token, LEASE_TTL_MS))) return last;
        pending = await takeAutoMergePendingHead(cr.crId, token);
      } else if (!(await renewLease(cr.crId, token, LEASE_TTL_MS))) {
        return last;
      }
      if (pending && pending !== expectedHeadSha) expectedHeadSha = pending;
    }
  } catch (error) {
    // A lease or record write failed between runs: the request stays as the
    // last run left it, and the next push checks it again.
    logger.warn('[cr-automerge] run stopped', {
      projectId: project.projectId,
      cr: cr.number,
      error: error instanceof Error ? error.name : typeof error,
    });
    return last;
  }
}

/** One branch ref a push wrote: `refs/heads/<branch>` and its new tip. */
export interface PushedBranch {
  ref: string;
  newSha: string;
}

/**
 * After a push through the git proxy has answered in full: run auto-merge for
 * every open change request the pushing session opened from a branch it
 * pushed. Fire-and-forget from the proxy; never throws.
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
        const row = await autoMergeChangeRequest({ project, cr, session, expectedHeadSha: newSha, retries: 'push' });
        if (row) out.push(row);
      }
    }
    return out;
  } catch (error) {
    logger.warn('[cr-automerge] after-push run failed', {
      projectId: project.projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return [];
  }
}
