/**
 * Who a change request action may send a message into. Request-changes sends
 * its note to the request's origin session, and a merge (manual or automatic)
 * sends the `system:cr-merged` notice to the origin of every request it lands.
 * Both ask this one question of the caller.
 *
 * Its own module, not a route file: both change request route files call it,
 * and a route module never imports another route module.
 */
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { agentMayPerform, getAgentGrant } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { mayPromptSessions } from '../../notifications/access';
import { sessionTokenMayMessage } from './session-visibility';

type Loaded = { userId: string; row: { accountId: string; projectId: string } };

/** The request facts the prompt test reads, taken once: the test may run after the answer. */
interface PromptCaller {
  agentMayPrompt: boolean;
  bound: string | null;
}

function promptCaller(c: Context): PromptCaller {
  return {
    agentMayPrompt: agentMayPerform(getAgentGrant(c), PROJECT_ACTIONS.PROJECT_SESSION_START),
    bound: callerKortixSessionId(c),
  };
}

async function callerMayPrompt(caller: PromptCaller, loaded: Loaded, sessionId: string): Promise<boolean> {
  if (caller.bound !== null) {
    return sessionTokenMayMessage({
      userId: loaded.userId,
      accountId: loaded.row.accountId,
      projectId: loaded.row.projectId,
      sessionId,
      agentMayPrompt: caller.agentMayPrompt,
      boundCredentialSessionId: caller.bound,
    });
  }
  return caller.agentMayPrompt && (await mayPromptSessions(loaded.userId, loaded.row.accountId, [sessionId])).has(sessionId);
}

/**
 * May the caller send `sessionId` a prompt? The person the caller acts for may
 * prompt it (`mayPromptSessions`), and an agent's grant includes
 * project.session.start. A caller with a session binding is judged as the
 * token too (`sessionTokenMayMessage`, the rule a token's session reads use):
 * the note arrives as its person's own prompt, so a token sends it only to a
 * session it may read, never to another end user's backend session.
 */
export async function mayPromptSession(c: Context, loaded: Loaded, sessionId: string): Promise<boolean> {
  return callerMayPrompt(promptCaller(c), loaded, sessionId);
}

/**
 * The sessions a merge by a session-bound token may send its notice to: the
 * token's own session, and a session the token may message
 * (`sessionTokenMayMessage`, the rule request-changes uses). Plain facts, no
 * request: the merge route builds it from the request, and auto-merge
 * (`change-request-automerge.ts`) from the session token it read.
 */
export function sessionTokenNoticeFilter(token: {
  userId: string;
  accountId: string;
  projectId: string;
  /** The session the token is bound to. */
  sessionId: string;
  /** The token's agent grant includes project.session.start. */
  agentMayPrompt: boolean;
}): (sessionId: string) => Promise<boolean> {
  const caller: PromptCaller = { agentMayPrompt: token.agentMayPrompt, bound: token.sessionId };
  const facts = { userId: token.userId, row: { accountId: token.accountId, projectId: token.projectId } };
  return async (sessionId) => sessionId === token.sessionId || (await callerMayPrompt(caller, facts, sessionId));
}

/**
 * The sessions a manual merge may send its notice to, for this caller. A
 * caller with no session binding (a person, a plain PAT): no filter; the
 * creator test in `emitChangeRequestsMerged` still applies, and the notice
 * carries no text a caller can edit. A session-bound caller:
 * `sessionTokenNoticeFilter`, so a token never steers a session it may not
 * message.
 */
export function mergeNoticeFilterFor(c: Context, loaded: Loaded): ((sessionId: string) => Promise<boolean>) | undefined {
  const caller = promptCaller(c);
  if (caller.bound === null) return undefined;
  return sessionTokenNoticeFilter({
    userId: loaded.userId,
    accountId: loaded.row.accountId,
    projectId: loaded.row.projectId,
    sessionId: caller.bound,
    agentMayPrompt: caller.agentMayPrompt,
  });
}
