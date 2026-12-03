import { describe, expect, test } from 'bun:test';
import { botAccess, botVisible, type BotMemberGrant } from './access';

const NOW = new Date('2026-12-02T00:00:00Z');
const person = (userId: string, groupIds: string[] = [], isAdmin = false) => ({ userId, isAdmin, groupIds });

describe('botAccess', () => {
  test('private bot: owner uses, invited member uses, other member does not', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    const members: readonly BotMemberGrant[] = [{ principalType: 'member', principalId: 'm' }];
    expect(botAccess(bot, person('o'), members).use).toBe(true);
    expect(botAccess(bot, person('m'), members).use).toBe(true);
    expect(botAccess(bot, person('x'), members).use).toBe(false);
  });

  test('group grant gives use; a grant for another group does not', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    const members: readonly BotMemberGrant[] = [{ principalType: 'group', principalId: 'g' }];
    expect(botAccess(bot, person('u', ['g']), members).use).toBe(true);
    expect(botAccess(bot, person('u', ['h']), members).use).toBe(false);
    // A member grant never matches a group id, and a group grant never matches a user id.
    expect(botAccess(bot, person('g'), members).use).toBe(false);
    expect(botAccess(bot, person('u', ['m']), [{ principalType: 'member', principalId: 'm' }]).use).toBe(false);
  });

  test('admin configures but does not use a private bot without a grant', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    const admin = person('a', [], true);
    expect(botAccess(bot, admin, [])).toEqual({ use: false, configure: true, share: true });
    expect(botAccess(bot, admin, [{ principalType: 'member', principalId: 'a' }]).use).toBe(true);
    expect(botVisible(bot, admin, [])).toBe(true);
  });

  test('a session-bound credential keeps use but never configures or shares, even as the owner or an admin', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    expect(botAccess(bot, { ...person('o'), sessionBound: true }, [])).toEqual({ use: true, configure: false, share: false });
    expect(botAccess(bot, { ...person('a', [], true), sessionBound: true }, [])).toEqual({ use: false, configure: false, share: false });
  });

  test('a member uses but never configures or shares', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    expect(botAccess(bot, person('m'), [{ principalType: 'member', principalId: 'm' }])).toEqual({ use: true, configure: false, share: false });
    expect(botAccess(bot, person('o'), [])).toEqual({ use: true, configure: true, share: true });
  });

  test('workspace bot: any member uses; archived: nobody uses, configurer still sees it', () => {
    const live = { ownerUserId: 'o', visibility: 'workspace', archivedAt: null };
    expect(botAccess(live, person('x'), []).use).toBe(true);
    expect(botVisible(live, person('x'), [])).toBe(true);

    const archived = { ownerUserId: 'o', visibility: 'workspace', archivedAt: NOW };
    const members: readonly BotMemberGrant[] = [{ principalType: 'member', principalId: 'm' }];
    expect(botAccess(archived, person('o'), members).use).toBe(false);
    expect(botAccess(archived, person('m'), members).use).toBe(false);
    expect(botAccess(archived, person('x'), members).use).toBe(false);
    expect(botVisible(archived, person('o'), members)).toBe(true);
    expect(botVisible(archived, person('a', [], true), members)).toBe(true);
    expect(botVisible(archived, person('m'), members)).toBe(false);
    expect(botVisible(archived, person('x'), members)).toBe(false);
  });

  test('private bot is invisible to a person with no grant', () => {
    const bot = { ownerUserId: 'o', visibility: 'private', archivedAt: null };
    expect(botVisible(bot, person('x'), [])).toBe(false);
    expect(botVisible(bot, person('m'), [{ principalType: 'member', principalId: 'm' }])).toBe(true);
  });
});
