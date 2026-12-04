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
 * Only a request the session's own credential opened from the session's own
 * branch while the flag was on (`metadata.auto_merge_origin`, written by the
 * create route): a person who names a session as a request's origin never
 * gets it merged as the agent.
 *
 * Who decides a check: right before each check the run reads the session token
 * by id. The person it acts as at that moment (a turn rebinds it to the person
 * who prompted, `bindSessionTurnIdentity`) and its grant decide that check. A
 * token that is revoked, expired, idle-revoked or gone, or whose sandbox lease
 * is gone, stops the run with no write; so does a token whose account is not
 * the project's or whose session is not the request's origin session.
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
 * A check merges only when the branch tip is exactly the head it was started
 * for: the pushed commit, a head a push noted for the holder, or at create the
 * head the create route resolved. Any other tip holds the request
 * (retryable): the push that wrote that tip has its own run. And that head
 * must be the tip the session's own latest push through Kortix recorded on
 * the session (`lib/session-foreign-push.ts`): a head nobody recorded (a
 * commit pushed straight to the Git provider, a session that pushed before
 * the flag was on) holds the request for a person (`CR_AUTOMERGE_FOREIGN_PUSH`).
 * A move of the branch by anyone else marks the session, and from then on no
 * request from that branch merges by itself.
 *
 * One automatic run per request at a time (a lease in `metadata`; the request
 * serves `auto_merge.status: "checking"` while it is held). A push that
 * arrives during a run leaves its head for the holder, which checks that head
 * next. Checks, adopted heads and retries together: at most `MAX_RUNS` per
 * holder. A holder learns the head noted in the lease when it releases it,
 * and a head the holder did not check gets one more holder.
 *
 * A person outside a session never auto-merges. With the flag off nothing here
 * runs and nothing is recorded.
 */
import type { AgentGrant, changeRequests } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { PROJECT_ACTIONS } from '../iam/actions';
import { agentMayPerform } from '../iam/agent-scope';
import { actorForToken, isAgentPrincipalActor, type Actor } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { logger } from '../lib/logger';
import { validateAccountTokenById } from '../repositories/account-tokens';
import { grantHolds } from './agents/automerge-grant';
import { mergeChangeRequest } from './change-request-merge';
import { GIT_MIRROR_UNAVAILABLE_CODE } from './git/mirror';
import { sessionTokenNoticeFilter } from './lib/change-request-prompt';
import { CR_AUTOMERGE_FOREIGN_PUSH, foreignPushReason, sessionBranchProvenance } from './lib/session-foreign-push';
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
/** The branch moved outside the session's own pushes through Kortix: a person decides. */
export { CR_AUTOMERGE_FOREIGN_PUSH };

/**
 * At most this many automatic merges per project in a rolling 24 hours. A
 * brake on loops with no person in them: a `change_request` trigger that
 * starts an agent which changes a file merges, fires the trigger, changes,
 * merges again. The limit is far above normal use: it stops a loop and no
 * real workload.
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
  GIT_MIRROR_UNAVAILABLE_CODE,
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

/** The session that pushed or opened the request. */
export interface AutoMergeSession {
  sessionId: string;
  /**
   * The token the push or the create request authenticated with: read again
   * right before each check (`readCheckIdentity`).
   */
  tokenId: string;
}

/** Who the session token acts as for one check, read right before it. */
interface CheckIdentity {
  actor: Actor;
  /** The grant the token carries at that moment; null for an ungoverned session. */
  agentGrant: AgentGrant | null;
}

/**
 * Reads the session token by id, right before a check. Null stops the run
 * with no write: the token is revoked, expired, idle-revoked or gone, its
 * sandbox lease is gone, it is not the request's origin session's token, or
 * its account is not the project's. Never throws.
 */
async function readCheckIdentity(project: ProjectRow, cr: ChangeRequestRow, session: AutoMergeSession): Promise<CheckIdentity | null> {
  const context = { projectId: project.projectId, cr: cr.number };
  try {
    const token = await validateAccountTokenById(session.tokenId);
    if (!token.isValid) {
      // A dead credential is an expected end (the session stopped, a person
      // revoked it). Anything else is a failure to read it: logged by class,
      // never with the token or its id.
      if (!token.credentialDead) {
        logger.warn('[cr-automerge] could not read the session token; the run stops', {
          ...context,
          failure: token.error === 'Invalid token id' ? 'invalid_token_id' : 'validation_error',
        });
      }
      return null;
    }
    if (!token.userId || token.accountId !== project.accountId || !token.sessionId || token.sessionId !== cr.originSessionId) {
      logger.warn('[cr-automerge] the session token does not act for this request; the run stops', context);
      return null;
    }
    const actor = await actorForToken(token.userId, project.accountId, session.tokenId, {
      sessionId: token.sessionId,
      // This read, not the 15 s token memo: the grant it carries decides.
      known: {
        projectId: token.projectId ?? null,
        agentGrant: token.agentGrant ?? null,
        serviceAccountId: token.serviceAccountId ?? null,
        sessionId: token.sessionId,
        onBehalfOfUserId: token.onBehalfOfUserId ?? null,
        scopes: token.scopes ?? null,
      },
    });
    return { actor, agentGrant: token.agentGrant ?? null };
  } catch (error) {
    logger.warn('[cr-automerge] could not read the session token; the run stops', {
      ...context,
      failure: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

type Gate =
  | { ok: true; mergedBy: string; agent: string | null }
  | { ok: false; code: string; reason: string; agent: string | null };

/** May this session's agent merge its own change request without review? */
async function automergeGate(project: ProjectRow, identity: CheckIdentity): Promise<Gate> {
  const { actor, agentGrant } = identity;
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
  if (code === GIT_MIRROR_UNAVAILABLE_CODE) return 'Git did not answer whether the merge landed.';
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
  /** Who the session token acts as, read right before this check. */
  identity: CheckIdentity;
  /** The lease this run holds: every record it writes requires it. */
  token: string;
  /** The head this check is for: it merges only when the branch tip is exactly this commit. */
  expectedHeadSha: string;
  notifyOriginSession?: () => boolean;
}

type RunResult =
  | { kind: 'done'; row: ChangeRequestRow | null }
  /** `pushOutcomeUnknown`: the merge pushed and git did not answer whether it landed; its move is stored. */
  | { kind: 'held'; row: ChangeRequestRow | null; retryable: boolean; pushOutcomeUnknown: boolean };

/** One check-and-merge of a request this run holds the lease of. Never throws. */
async function runOnce(input: RunInput): Promise<RunResult> {
  const { project, cr, session, identity, expectedHeadSha, token } = input;
  const agentName = identity.agentGrant?.agent ?? null;
  const hold = async (code: string, reason: string, agent: string | null, headSha: string | null): Promise<RunResult> => {
    const retryable = RETRYABLE_CODES.has(code);
    // A pushed commit not on the branch says nothing about the change: a hold
    // that needs a person stays, the branch still holds what it describes.
    const row =
      (await recordAutoMergeHeld(cr.crId, record('held', { code, reason, agent, head_commit_sha: headSha, retryable }), token, {
        keepFinalHold: code === 'CR_HEAD_NOT_PUSHED',
      })) ?? (await getCrById(cr.crId, project.projectId));
    // The merge service answers this code only for a push with an unknown outcome.
    return { kind: 'held', row, retryable, pushOutcomeUnknown: code === GIT_MIRROR_UNAVAILABLE_CODE };
  };
  try {
    const gate = await automergeGate(project, identity);
    if (!gate.ok) return await hold(gate.code, gate.reason, gate.agent, null);
    // The row the caller read may be seconds old: a person may have closed it.
    const fresh = await getCrById(cr.crId, project.projectId);
    if (!fresh || fresh.status !== 'open') return { kind: 'done', row: fresh };
    // The branch moved outside the session's own pushes: it no longer holds
    // only the session's work, so the agent's grant cannot vouch for it. The
    // merge below also refuses any head but the session's recorded tip.
    const provenance = await sessionBranchProvenance(session.sessionId);
    if (provenance.foreign) return await hold(CR_AUTOMERGE_FOREIGN_PUSH, foreignPushReason(cr.headRef), gate.agent, null);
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
      caller: { actor: identity.actor, isSessionPrincipal: true, agentGrant: identity.agentGrant, sessionId: session.sessionId },
      project,
      cr: fresh,
      mode: 'auto',
      mergedBy: gate.mergedBy,
      expectedHeadSha,
      ownPushedTip: provenance.tip,
      notifyOriginSession: input.notifyOriginSession,
      // The merge notices of a session token: its own session, and a session
      // the token may message, as a manual merge by the same token.
      mayNotifySession: sessionTokenNoticeFilter({
        userId: identity.actor.userId,
        accountId: project.accountId,
        projectId: project.projectId,
        sessionId: session.sessionId,
        agentMayPrompt: agentMayPerform(identity.agentGrant, PROJECT_ACTIONS.PROJECT_SESSION_START),
      }),
      // Its answer is never served: the callers serve the row.
      visibleTo: undefined,
      // `checked_at` is stamped here, before the merge runs.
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
 * route) makes one. A merge whose push has an unknown outcome
 * (`git_mirror_unavailable`) is checked again with either, 1 s apart with
 * `'none'`, within `MAX_RUNS`: the check that finds its stored move on the
 * base records the merge. After the last check the request stays open with
 * its moves stored, and the next push or a person's merge records a move that
 * landed. A head handed to a later holder came from a push: that
 * holder gets the push budget. The durable retry and a run lost to a process
 * stop belong to the worker job of plan task P1.5.
 *
 * The release returns the head a push noted in the lease. A head the holder
 * did not check gets one more holder, with a fresh budget. Each extra holder
 * consumes one noted push, so their number is bounded by the number of
 * pushes. Two exits leave a noted head unchecked: a release that fails (the
 * lease expires within `LEASE_TTL_MS`, and a later push runs again), and a
 * session token that no longer acts for the request (nothing more runs for
 * it).
 */
export async function autoMergeChangeRequest(input: {
  project: ProjectRow;
  cr: ChangeRequestRow;
  session: AutoMergeSession;
  /** The head the first check is for: the commit a push wrote, or the head the create route resolved. */
  expectedHeadSha: string;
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
  let headSha = input.expectedHeadSha;
  let row: ChangeRequestRow | null = null;
  for (let holders = 1; ; holders += 1) {
    // Read before the lease: a token that no longer acts for the request
    // takes no lease and writes nothing.
    const identity = await readCheckIdentity(project, cr, session);
    if (!identity) return holders === 1 ? null : row;
    const token = await takeLeaseFor(cr.crId, headSha).catch(() => null);
    if (!token) {
      // Another run holds the request, or it is no longer open. A later
      // holder serves the row as it stands now, with that run's lease.
      return holders === 1 ? null : ((await getCrById(cr.crId, project.projectId).catch(() => null)) ?? row);
    }
    if (holders === 1) input.onLeaseTaken?.();
    const holder = await runHoldingLease(input, { token, headSha, identity, retries: holders === 1 ? input.retries : 'push' });
    const released = await releaseAutoMergeLease(cr.crId, token).catch(() => null);
    // The row as the caller should serve it: without this run's lease.
    row = released?.row ?? holder.row ?? row;
    // Nothing to hand over: the lease is another run's by now (that run has
    // its own head), the release failed, or the request is no longer open.
    if (!released || released.row.status !== 'open') return row;
    // A head a push noted and this holder did not check: the one the release
    // returned, else one the holder adopted before it stopped.
    const next = [released.pendingHead, holder.nextHead].find((head) => head && head !== holder.checkedHead);
    if (!next) return row;
    logger.info('[cr-automerge] a head noted late gets its own run', { projectId: project.projectId, cr: cr.number });
    headSha = next;
  }
}

/**
 * Take the lease for a run that checks `headSha`: the lease token, or null
 * when this call does not run. Another run holds the lease: leave the head
 * for that run, record nothing. When the holder released meanwhile, nobody
 * would check this head: take the lease and run, once.
 */
async function takeLeaseFor(crId: string, headSha: string): Promise<string | null> {
  const token = crypto.randomUUID();
  if (await takeAutoMergeLease(crId, token, LEASE_TTL_MS)) return token;
  if (await noteAutoMergePendingHead(crId, headSha)) return null;
  return (await takeAutoMergeLease(crId, token, LEASE_TTL_MS)) ? token : null;
}

/** What one lease holder leaves when it stops. */
interface HolderRuns {
  /** The row its last check left. */
  row: ChangeRequestRow | null;
  /** The commit its last check was started for. */
  checkedHead: string;
  /** The commit its next check would read: a noted head it adopted, or `checkedHead`. */
  nextHead: string;
}

/**
 * The checks of one lease holder, at most `MAX_RUNS`. The first check runs as
 * `first.identity`; each later one reads the token again right before it.
 * Never throws.
 */
async function runHoldingLease(
  input: Parameters<typeof autoMergeChangeRequest>[0],
  first: { token: string; headSha: string; identity: CheckIdentity; retries: 'none' | 'push' | undefined },
): Promise<HolderRuns> {
  const { project, cr, session } = input;
  const { token } = first;
  const holder: HolderRuns = { row: null, checkedHead: first.headSha, nextHead: first.headSha };
  /** Reads the head a push noted meanwhile. True when it is another commit: the next check reads it. */
  const adoptNotedHead = async (): Promise<boolean> => {
    const noted = await takeAutoMergePendingHead(cr.crId, token);
    if (!noted || noted === holder.nextHead) return false;
    holder.nextHead = noted;
    return true;
  };
  try {
    const delays = first.retries === 'push' ? [...PUSH_RETRY_DELAYS_MS] : [];
    let identity: CheckIdentity | null = first.identity;
    for (let runs = 1; ; runs += 1) {
      const expectedHeadSha = holder.nextHead;
      const result = await runOnce({ project, cr, session, identity, token, expectedHeadSha, notifyOriginSession: input.notifyOriginSession });
      holder.row = result.row;
      holder.checkedHead = expectedHeadSha;
      if (result.kind === 'done' || runs >= MAX_RUNS) return holder;
      // A push arrived during this check: the next check reads what it wrote.
      // Otherwise a transient hold waits, then reads the noted head again. A
      // push with an unknown outcome is checked again with any `retries`: the
      // next check records its stored move when it landed. Without it, the
      // request would stay open with its change on the base until a push.
      const adopted = await adoptNotedHead();
      if (!adopted) {
        const wait = delays.shift() ?? (result.pushOutcomeUnknown ? PUSH_RETRY_DELAYS_MS[0] : undefined);
        if (!result.retryable || wait === undefined) return holder;
        await sleep(wait);
      }
      if (!(await renewLease(cr.crId, token, LEASE_TTL_MS))) return holder;
      if (!adopted) await adoptNotedHead();
      // Who the token acts as now decides the next check. A token that no
      // longer acts for the request: no more checks, nothing written.
      identity = await readCheckIdentity(project, cr, session);
      if (!identity) return holder;
    }
  } catch (error) {
    // A lease or record write failed between checks: the request stays as the
    // last check left it. A head adopted before the failure is in `nextHead`.
    logger.warn('[cr-automerge] run stopped', {
      projectId: project.projectId,
      cr: cr.number,
      error: error instanceof Error ? error.name : typeof error,
    });
    return holder;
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
 *
 * Only the token id comes from the push: the proxy authorizes from a memo up
 * to 30 s old. Each check reads the token again right before it
 * (`readCheckIdentity`).
 */
export async function autoMergeAfterPush(input: {
  project: ProjectRow;
  /** The pushing session, and the id of the token its push authenticated with. */
  sessionId: string;
  tokenId: string | null;
  updates: readonly PushedBranch[];
}): Promise<ChangeRequestRow[]> {
  const { project } = input;
  if (!resolveFeatureFlag(project.metadata, 'change_request_automerge')) return [];
  const branches = input.updates
    .filter((u) => u.ref.startsWith('refs/heads/') && !/^0+$/.test(u.newSha))
    .map((u) => ({ branch: u.ref.slice('refs/heads/'.length), newSha: u.newSha }));
  if (branches.length === 0 || !input.tokenId) return [];
  const session: AutoMergeSession = { sessionId: input.sessionId, tokenId: input.tokenId };
  try {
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
