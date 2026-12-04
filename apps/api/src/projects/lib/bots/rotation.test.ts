import { expect, test } from 'bun:test';
import { botChatHandoff, decideBotChatRotation } from './rotation';

test('keeps a continuing current session', () => expect(decideBotChatRotation({ session: 'continues', promptCurrent: true, restoreFits: true })).toEqual({ rotate: false }));
test('gone wins over every other reason', () => expect(decideBotChatRotation({ session: 'gone', promptCurrent: false, restoreFits: false })).toEqual({ rotate: true, reason: 'gone' }));
test('failed', () => expect(decideBotChatRotation({ session: 'failed', promptCurrent: true, restoreFits: true })).toEqual({ rotate: true, reason: 'failed' }));
test('old prompt', () => expect(decideBotChatRotation({ session: 'continues', promptCurrent: false, restoreFits: true })).toEqual({ rotate: true, reason: 'stale_prompt' }));
test('log too large for a full restore', () => expect(decideBotChatRotation({ session: 'continues', promptCurrent: true, restoreFits: false })).toEqual({ rotate: true, reason: 'too_large' }));
test('a busy session is kept for an old prompt or a large log, and replaced at once when gone or failed', () => {
  expect(decideBotChatRotation({ session: 'continues', promptCurrent: false, restoreFits: true, busy: true })).toEqual({ rotate: false });
  expect(decideBotChatRotation({ session: 'continues', promptCurrent: true, restoreFits: false, busy: true })).toEqual({ rotate: false });
  expect(decideBotChatRotation({ session: 'failed', promptCurrent: false, restoreFits: false, busy: true })).toEqual({ rotate: true, reason: 'failed' });
  expect(decideBotChatRotation({ session: 'gone', promptCurrent: true, restoreFits: true, busy: true })).toEqual({ rotate: true, reason: 'gone' });
  expect(decideBotChatRotation({ session: 'continues', promptCurrent: false, restoreFits: false, busy: false })).toEqual({ rotate: true, reason: 'stale_prompt' });
});

// The handoff (and the stop of the replaced session's sandbox, `startBotHandoff`) runs only for this plan.
const facts = (over: Partial<Parameters<typeof decideBotChatRotation>[0]> = {}) => ({ session: 'continues' as const, promptCurrent: true, restoreFits: true, ...over });

test('a rotation hands off from the old session, which is then stopped', () => {
  expect(botChatHandoff({ moved: true, previousSessionId: 's-old', decision: decideBotChatRotation(facts({ promptCurrent: false })) })).toEqual({ fromSessionId: 's-old', reason: 'stale_prompt' });
  expect(botChatHandoff({ moved: true, previousSessionId: 's-old', decision: decideBotChatRotation(facts({ restoreFits: false })) })).toEqual({ fromSessionId: 's-old', reason: 'too_large' });
});

test('an open with no rotation hands off nothing and stops nothing', () => {
  expect(botChatHandoff({ moved: true, previousSessionId: 's-old', decision: decideBotChatRotation(facts()) })).toBeNull();
});

test('a busy session deferred by the rotation rule hands off nothing and stops nothing', () => {
  expect(botChatHandoff({ moved: true, previousSessionId: 's-old', decision: decideBotChatRotation(facts({ promptCurrent: false, busy: true })) })).toBeNull();
  expect(botChatHandoff({ moved: true, previousSessionId: 's-old', decision: decideBotChatRotation(facts({ restoreFits: false, busy: true })) })).toBeNull();
});

test('a call that lost the generation race, or a first chat with no previous session, hands off nothing', () => {
  const rotate = decideBotChatRotation(facts({ promptCurrent: false }));
  expect(botChatHandoff({ moved: false, previousSessionId: 's-old', decision: rotate })).toBeNull();
  expect(botChatHandoff({ moved: true, previousSessionId: null, decision: rotate })).toBeNull();
});
