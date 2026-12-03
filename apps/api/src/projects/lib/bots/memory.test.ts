import { describe, expect, test } from 'bun:test';
import type { BotMemberGrant } from './access';
import { withoutBotContextKeys } from './keys';
import { botTurnPlan } from './memory';

const BOT = '33333333-3333-4333-8333-333333333333';
const bot = (over: Partial<{ visibility: string; archivedAt: Date | null }> = {}) => ({
  botId: BOT,
  name: 'Ops',
  ownerUserId: 'owner',
  visibility: 'private',
  archivedAt: null,
  ...over,
});
const member = (principalId: string): BotMemberGrant => ({ principalType: 'member', principalId });

describe('the Bot memory a Bot turn lists', () => {
  test('the shared layer always; the personal layer of a one-person Bot to its owner', () => {
    expect(botTurnPlan(bot(), [], 'owner')).toEqual([
      { key: `bot:${BOT}`, scope: 'channel', name: 'Ops', root: `/Bots/${BOT}/Memory`, personalOf: null },
      { key: `bot:${BOT}:me`, scope: 'dm', name: 'Ops', root: null, personalOf: 'owner' },
    ]);
  });

  test('a grant naming only the owner still leaves one person', () => {
    expect(botTurnPlan(bot(), [member('owner')], 'owner').map((layer) => layer.scope)).toEqual(['channel', 'dm']);
  });

  test('more than one person: never a personal layer (a member grant, a group grant, or workspace visibility)', () => {
    expect(botTurnPlan(bot(), [member('sam')], 'owner').map((layer) => layer.scope)).toEqual(['channel']);
    expect(botTurnPlan(bot(), [{ principalType: 'group', principalId: 'g' }], 'owner').map((layer) => layer.scope)).toEqual(['channel']);
    expect(botTurnPlan(bot({ visibility: 'workspace' }), [], 'owner').map((layer) => layer.scope)).toEqual(['channel']);
  });

  test('a prompt by someone else (an admin) lists no personal layer; no prompter (the usage view) lists the owner’s', () => {
    expect(botTurnPlan(bot(), [], 'admin').map((layer) => layer.scope)).toEqual(['channel']);
    expect(botTurnPlan(bot(), [], null).map((layer) => layer.scope)).toEqual(['channel', 'dm']);
  });
});

describe('a caller never names a session’s Bot', () => {
  test('every kortix.bot.* key a caller wrote is dropped; other keys, reserved ones included, stay', () => {
    const context = { 'kortix.bot.id': 'b', 'kortix.bot.skills': 'all', 'kortix.bot.memory': '/Bots/b/Memory', 'kortix.subagent.depth': 1, ticket: 'T-1' };
    expect(withoutBotContextKeys(context)).toEqual({ 'kortix.subagent.depth': 1, ticket: 'T-1' });
  });

  test('a context with no Bot key is returned as is; none stays none', () => {
    const context = { ticket: 'T-1' };
    expect(withoutBotContextKeys(context)).toBe(context);
    expect(withoutBotContextKeys(undefined)).toBeUndefined();
  });
});
