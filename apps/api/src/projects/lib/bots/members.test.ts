import { describe, expect, test } from 'bun:test';
import { botChatCreateVisibility, botChatSharingIntent, botChatSharingSessions, sharingMatches } from './members';

const OWNER = 'owner-1';
const SAM = 'sam-1';

describe('botChatSharingIntent', () => {
  test('one person: private; another member or a group: restricted with the owner; workspace: project', () => {
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'private' }, [])).toEqual({ mode: 'private', ownerId: OWNER });
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'private' }, [{ principalType: 'member', principalId: SAM }])).toEqual({
      mode: 'members',
      memberIds: [OWNER, SAM],
      groupIds: [],
    });
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'private' }, [{ principalType: 'group', principalId: 'g1' }])).toEqual({
      mode: 'members',
      memberIds: [OWNER],
      groupIds: ['g1'],
    });
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'workspace' }, [])).toEqual({ mode: 'project' });
  });

  test('a new chat session is born with the final visibility: never private once a second person is in', () => {
    expect(botChatCreateVisibility({ mode: 'private', ownerId: OWNER })).toBe('private');
    expect(botChatCreateVisibility({ mode: 'members', memberIds: [OWNER, SAM], groupIds: [] })).toBe('restricted');
    expect(botChatCreateVisibility({ mode: 'project' })).toBe('project');
  });
});

describe('botChatSharingSessions', () => {
  test('chat sessions, the current one, and every child chain that reaches them; never a channel run or its child', () => {
    const runs = [
      { sessionId: 'chat-1', trigger: 'chat', parentSessionId: null },
      { sessionId: 'child-a', trigger: 'child', parentSessionId: 'chat-2' },
      { sessionId: 'grandchild', trigger: 'child', parentSessionId: 'child-a' },
      { sessionId: 'channel-run', trigger: 'channel', parentSessionId: null },
      { sessionId: 'channel-child', trigger: 'child', parentSessionId: 'channel-run' },
    ];
    expect(botChatSharingSessions(runs, 'chat-2').sort()).toEqual(['chat-1', 'chat-2', 'child-a', 'grandchild']);
  });
});

describe('sharingMatches', () => {
  const intent = { mode: 'members' as const, memberIds: [OWNER, SAM], groupIds: [] };
  test('same visibility and the same grants in any order match; a missing grant or another visibility does not', () => {
    const grants = [
      { principalType: 'member', principalId: SAM },
      { principalType: 'member', principalId: OWNER },
    ];
    expect(sharingMatches({ visibility: 'restricted', grants }, intent)).toBe(true);
    expect(sharingMatches({ visibility: 'restricted', grants: grants.slice(0, 1) }, intent)).toBe(false);
    expect(sharingMatches({ visibility: 'private', grants: [] }, intent)).toBe(false);
    expect(sharingMatches({ visibility: 'private', grants: [] }, { mode: 'private', ownerId: OWNER })).toBe(true);
  });
});
