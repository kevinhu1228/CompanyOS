/**
 * When a Bot's one chat (flag `kortix_bot`, D1/D3) replaces its current
 * session. Pure, no I/O: `ensureBotChat` (service.ts) gathers the facts.
 */

/** The current session's state. `continues`: it takes the next message as is. */
export type BotChatState = 'continues' | 'gone' | 'failed' | 'stale_prompt' | 'too_large';

export interface BotChatRotationFacts {
  /** `gone`: missing or deleted. `failed`: the session ended failed. */
  session: 'continues' | 'failed' | 'gone';
  /** The session runs on the Bot's current prompt (`kortix.bot.version`). */
  promptCurrent: boolean;
  /** A restore of the session's log fits the box in full (`sessionLogRestoreFits`). */
  restoreFits: boolean;
  /**
   * The session holds a live turn (`sessionHoldsLiveTurn`): a reply is still
   * being written. Optional; absent reads as false.
   */
  busy?: boolean;
}

export type BotChatRotation = { rotate: false } | { rotate: true; reason: Exclude<BotChatState, 'continues'> };

/**
 * Replace the session or keep it. The first reason wins, in this order:
 * `gone`, `failed`, `stale_prompt`, `too_large`. A busy session is kept for
 * `stale_prompt` and `too_large`: the reply being written finishes there, and
 * the next call after the turn ends replaces the session, so the handoff
 * carries that reply. `gone` and `failed` replace at once.
 */
export function decideBotChatRotation(facts: BotChatRotationFacts): BotChatRotation {
  if (facts.session === 'gone') return { rotate: true, reason: 'gone' };
  if (facts.session === 'failed') return { rotate: true, reason: 'failed' };
  if (facts.promptCurrent && facts.restoreFits) return { rotate: false };
  if (facts.busy) return { rotate: false };
  if (!facts.promptCurrent) return { rotate: true, reason: 'stale_prompt' };
  return { rotate: true, reason: 'too_large' };
}

/**
 * Whether `ensureBotChat` hands the chat off, and from which session: only
 * the call that moved the chat (won the compare-and-set on the generation),
 * only on a rotation, and only from a session that existed. The handoff
 * queues the brief and then stops the replaced session's sandbox
 * (`startBotHandoff`). An open that keeps the session, or a busy session the
 * rotation rule deferred, hands off nothing and stops nothing. Pure.
 */
export function botChatHandoff(input: {
  moved: boolean;
  previousSessionId: string | null;
  decision: BotChatRotation;
}): { fromSessionId: string; reason: Exclude<BotChatState, 'continues'> } | null {
  if (!input.moved || !input.previousSessionId || !input.decision.rotate) return null;
  return { fromSessionId: input.previousSessionId, reason: input.decision.reason };
}
