import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import { createKortix } from '../../client/kortix';
import {
  addBotChannel,
  archiveBot,
  createBot,
  getBot,
  listBotChannels,
  addBotMember,
  listBotInbox,
  listBotMembers,
  listBotRuns,
  listBots,
  openBotChat,
  removeBotChannel,
  removeBotMember,
  resolveBotInboxItem,
  unarchiveBot,
  updateBot,
  type Bot,
  type BotChannel,
  type BotChat,
  type BotInboxItem,
  type BotMember,
  type BotRun,
} from './bots';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

type Call = { key: string; body: unknown };

function serve(routes: Record<string, { status: number; body: unknown }>, calls: Call[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}${url.search}`;
    const raw = init.body != null ? await new Response(init.body as BodyInit).text() : '';
    calls.push({ key, body: raw ? JSON.parse(raw) : null });
    const route = routes[key] ?? { status: 404, body: { error: 'bot_not_found', message: 'Not found.' } };
    if (route.body === null) return new Response(null, { status: route.status });
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const BOT: Bot = {
  bot_id: 'b1',
  project_id: 'p1',
  name: 'Ops',
  description: '',
  instructions: 'Keep the release notes current.',
  agent_name: null,
  owner_user_id: 'u1',
  visibility: 'workspace',
  status: 'idle',
  memory_paths: { bot: '/Company/Bots/ops/Memory', mine: '/Users/u1/Bots/ops/Memory' },
  memory_layer_keys: { bot: 'bot:b1', mine: 'bot:b1:me' },
  blocked_connectors: [],
  open_inbox_count: 0,
  access: { use: true, configure: true, share: true },
  created_at: '2026-11-28T00:00:00Z',
  updated_at: '2026-11-28T00:00:00Z',
  archived_at: null,
};
const CHAT: BotChat = { bot_id: 'b1', session_id: 's1', generation: 2, previous_session_ids: ['s0'], member_count: 2 };
const MEMBER: BotMember = { principal_type: 'member', principal_id: 'u2', added_by_user_id: 'u1', created_at: BOT.created_at };
const RUN: BotRun = {
  run_id: 'r1', bot_id: 'b1', session_id: 's2', parent_session_id: 's1', trigger: 'child', requested_by_user_id: 'u1',
  space_id: null, title: 'Draft notes', status: 'running', created_at: BOT.created_at, finished_at: null,
};
const ITEM: BotInboxItem = {
  item_id: 'i1', bot_id: 'b1', kind: 'decision', title: 'Ship today?', body: '', options: ['yes', 'no'], recommended: 'yes',
  link: null, session_id: 's1', for_user_id: 'u1', space_id: null, status: 'open', answer: null, answered_by_user_id: null,
  created_at: BOT.created_at, resolved_at: null,
};
const CHANNEL: BotChannel = { bot_id: 'b1', space_id: 'sp1', added_by_user_id: 'u1', created_at: BOT.created_at };

describe('bots client', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    for (const key of Object.keys(routes)) delete routes[key];
    serve(routes, calls);
  });

  test('list reads the bots and sends archived=1 only when asked', async () => {
    routes['GET /workspaces/p1/bots'] = { status: 200, body: { bots: [BOT] } };
    routes['GET /workspaces/p1/bots?archived=1'] = { status: 200, body: { bots: [BOT, { ...BOT, bot_id: 'b2', status: 'archived' }] } };
    expect((await listBots('p1')).map((b) => b.bot_id)).toEqual(['b1']);
    expect((await listBots('p1', { archived: false })).map((b) => b.bot_id)).toEqual(['b1']);
    expect((await listBots('p1', { archived: true })).map((b) => b.status)).toEqual(['idle', 'archived']);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bots', 'GET /workspaces/p1/bots', 'GET /workspaces/p1/bots?archived=1']);
  });

  test('create, get, update, archive and unarchive send their method, route and body and return the Bot', async () => {
    routes['POST /workspaces/p1/bots'] = { status: 201, body: BOT };
    routes['GET /workspaces/p1/bots/b1'] = { status: 200, body: BOT };
    routes['PATCH /workspaces/p1/bots/b1'] = { status: 200, body: { ...BOT, name: 'Ops bot' } };
    routes['POST /workspaces/p1/bots/b1/archive'] = { status: 200, body: { ...BOT, status: 'archived', archived_at: BOT.updated_at } };
    routes['POST /workspaces/p1/bots/b1/unarchive'] = { status: 200, body: BOT };
    expect((await createBot('p1', { name: 'Ops', visibility: 'workspace' })).bot_id).toBe('b1');
    expect((await getBot('p1', 'b1')).instructions).toBe(BOT.instructions);
    expect((await updateBot('p1', 'b1', { name: 'Ops bot', agent_name: null })).name).toBe('Ops bot');
    expect((await archiveBot('p1', 'b1')).status).toBe('archived');
    expect((await unarchiveBot('p1', 'b1')).archived_at).toBeNull();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots', { name: 'Ops', visibility: 'workspace' }],
      ['GET /workspaces/p1/bots/b1', null],
      ['PATCH /workspaces/p1/bots/b1', { name: 'Ops bot', agent_name: null }],
      ['POST /workspaces/p1/bots/b1/archive', {}],
      ['POST /workspaces/p1/bots/b1/unarchive', {}],
    ]);
  });

  test('chat POSTs the chat route and returns the session to open', async () => {
    routes['POST /workspaces/p1/bots/b1/chat'] = { status: 200, body: CHAT };
    const chat = await openBotChat('p1', 'b1');
    expect([chat.session_id, chat.generation, chat.previous_session_ids, chat.member_count]).toEqual(['s1', 2, ['s0'], 2]);
    expect(calls).toEqual([{ key: 'POST /workspaces/p1/bots/b1/chat', body: {} }]);
  });

  test('runs, inbox and channels unwrap their lists; the inbox sends its status filter', async () => {
    routes['GET /workspaces/p1/bots/b1/runs'] = { status: 200, body: { runs: [RUN] } };
    routes['GET /workspaces/p1/bots/b1/inbox'] = { status: 200, body: { items: [ITEM] } };
    routes['GET /workspaces/p1/bots/b1/inbox?status=open'] = { status: 200, body: { items: [ITEM] } };
    routes['GET /workspaces/p1/bots/b1/channels'] = { status: 200, body: { channels: [CHANNEL] } };
    expect((await listBotRuns('p1', 'b1'))[0]!.trigger).toBe('child');
    expect((await listBotInbox('p1', 'b1'))[0]!.item_id).toBe('i1');
    expect((await listBotInbox('p1', 'b1', { status: 'open' }))[0]!.options).toEqual(['yes', 'no']);
    expect((await listBotChannels('p1', 'b1'))[0]!.space_id).toBe('sp1');
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/p1/bots/b1/runs',
      'GET /workspaces/p1/bots/b1/inbox',
      'GET /workspaces/p1/bots/b1/inbox?status=open',
      'GET /workspaces/p1/bots/b1/channels',
    ]);
  });

  test('resolve POSTs the answer; a report resolves with an empty body', async () => {
    routes['POST /workspaces/p1/bots/b1/inbox/i1/resolve'] = { status: 200, body: { ...ITEM, status: 'resolved', answer: 'yes' } };
    expect((await resolveBotInboxItem('p1', 'b1', 'i1', { answer: 'yes' })).status).toBe('resolved');
    await resolveBotInboxItem('p1', 'b1', 'i1');
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots/b1/inbox/i1/resolve', { answer: 'yes' }],
      ['POST /workspaces/p1/bots/b1/inbox/i1/resolve', {}],
    ]);
  });

  test('a channel is added with PUT and removed with DELETE (204)', async () => {
    routes['PUT /workspaces/p1/bots/b1/channels/sp1'] = { status: 200, body: CHANNEL };
    routes['DELETE /workspaces/p1/bots/b1/channels/sp1'] = { status: 204, body: null };
    expect((await addBotChannel('p1', 'b1', 'sp1')).added_by_user_id).toBe('u1');
    expect(await removeBotChannel('p1', 'b1', 'sp1')).toBeUndefined();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['PUT /workspaces/p1/bots/b1/channels/sp1', {}],
      ['DELETE /workspaces/p1/bots/b1/channels/sp1', null],
    ]);
  });

  test('members are listed, added with PUT and removed with DELETE (204) at /members/:type/:id', async () => {
    routes['GET /workspaces/p1/bots/b1/members'] = { status: 200, body: { members: [MEMBER] } };
    routes['PUT /workspaces/p1/bots/b1/members/member/u2'] = { status: 200, body: MEMBER };
    routes['PUT /workspaces/p1/bots/b1/members/group/g1'] = { status: 200, body: { ...MEMBER, principal_type: 'group', principal_id: 'g1' } };
    routes['DELETE /workspaces/p1/bots/b1/members/member/u2'] = { status: 204, body: null };
    expect((await listBotMembers('p1', 'b1')).map((m) => m.principal_id)).toEqual(['u2']);
    expect((await addBotMember('p1', 'b1', 'member', 'u2')).added_by_user_id).toBe('u1');
    expect((await addBotMember('p1', 'b1', 'group', 'g1')).principal_type).toBe('group');
    expect(await removeBotMember('p1', 'b1', 'member', 'u2')).toBeUndefined();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['GET /workspaces/p1/bots/b1/members', null],
      ['PUT /workspaces/p1/bots/b1/members/member/u2', {}],
      ['PUT /workspaces/p1/bots/b1/members/group/g1', {}],
      ['DELETE /workspaces/p1/bots/b1/members/member/u2', null],
    ]);
  });

  test('a member refusal rejects with the ApiError: 400 bot_invalid, 403 bot_forbidden', async () => {
    routes['PUT /workspaces/p1/bots/b1/members/member/x'] = { status: 400, body: { error: 'No such person in this workspace.', code: 'bot_invalid' } };
    routes['DELETE /workspaces/p1/bots/b1/members/member/u2'] = { status: 403, body: { error: 'Needs share.', code: 'bot_forbidden' } };
    const added = await addBotMember('p1', 'b1', 'member', 'x').catch((e: unknown) => e);
    expect(added).toBeInstanceOf(ApiError);
    expect((added as ApiError).status).toBe(400);
    const removed = await removeBotMember('p1', 'b1', 'member', 'u2').catch((e: unknown) => e);
    expect((removed as ApiError).status).toBe(403);
    await expect(addBotMember('p1', 'b1', 'member', '..')).rejects.toThrow(/principal id/);
  });

  test('ids are path-encoded, and a "." or ".." id is refused before any request', async () => {
    routes['GET /workspaces/p1/bots/a%2Fb'] = { status: 200, body: BOT };
    await getBot('p1', 'a/b');
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bots/a%2Fb']);
    await expect(getBot('p1', '..')).rejects.toThrow(/bot id/);
    await expect(getBot('', 'b1')).rejects.toThrow(/workspace id/);
    expect(calls).toHaveLength(1);
  });

  test('an API refusal rejects with the ApiError and its code', async () => {
    routes['PATCH /workspaces/p1/bots/b1'] = { status: 403, body: { error: 'bot_forbidden', message: 'Needs configure.' } };
    const error = await updateBot('p1', 'b1', { visibility: 'private' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
  });
});

describe('project(id).bots', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    serve(routes, calls);
  });

  test('every member binds the project id and calls its route', async () => {
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    routes['GET /workspaces/P1/bots'] = { status: 200, body: { bots: [] } };
    routes['POST /workspaces/P1/bots'] = { status: 201, body: BOT };
    routes['GET /workspaces/P1/bots/b1'] = { status: 200, body: BOT };
    routes['PATCH /workspaces/P1/bots/b1'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/archive'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/unarchive'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/chat'] = { status: 200, body: CHAT };
    routes['GET /workspaces/P1/bots/b1/runs'] = { status: 200, body: { runs: [] } };
    routes['GET /workspaces/P1/bots/b1/inbox?status=resolved'] = { status: 200, body: { items: [] } };
    routes['POST /workspaces/P1/bots/b1/inbox/i1/resolve'] = { status: 200, body: ITEM };
    routes['GET /workspaces/P1/bots/b1/channels'] = { status: 200, body: { channels: [] } };
    routes['PUT /workspaces/P1/bots/b1/channels/sp1'] = { status: 200, body: CHANNEL };
    routes['DELETE /workspaces/P1/bots/b1/channels/sp1'] = { status: 204, body: null };
    routes['GET /workspaces/P1/bots/b1/members'] = { status: 200, body: { members: [] } };
    routes['PUT /workspaces/P1/bots/b1/members/group/g1'] = { status: 200, body: MEMBER };
    routes['DELETE /workspaces/P1/bots/b1/members/group/g1'] = { status: 204, body: null };
    const bots = kortix.project('P1').bots;
    await bots.list();
    await bots.create({ name: 'Ops' });
    await bots.get('b1');
    await bots.update('b1', { description: 'x' });
    await bots.archive('b1');
    await bots.unarchive('b1');
    expect((await bots.chat('b1')).session_id).toBe('s1');
    await bots.runs('b1');
    await bots.inbox.list('b1', { status: 'resolved' });
    await bots.inbox.resolve('b1', 'i1', { answer: 'no' });
    await bots.channels.list('b1');
    await bots.channels.add('b1', 'sp1');
    await bots.channels.remove('b1', 'sp1');
    await bots.members.list('b1');
    await bots.members.add('b1', 'group', 'g1');
    await bots.members.remove('b1', 'group', 'g1');
    expect(kortix.workspace('P1').bots.list).toBeFunction();
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/P1/bots',
      'POST /workspaces/P1/bots',
      'GET /workspaces/P1/bots/b1',
      'PATCH /workspaces/P1/bots/b1',
      'POST /workspaces/P1/bots/b1/archive',
      'POST /workspaces/P1/bots/b1/unarchive',
      'POST /workspaces/P1/bots/b1/chat',
      'GET /workspaces/P1/bots/b1/runs',
      'GET /workspaces/P1/bots/b1/inbox?status=resolved',
      'POST /workspaces/P1/bots/b1/inbox/i1/resolve',
      'GET /workspaces/P1/bots/b1/channels',
      'PUT /workspaces/P1/bots/b1/channels/sp1',
      'DELETE /workspaces/P1/bots/b1/channels/sp1',
      'GET /workspaces/P1/bots/b1/members',
      'PUT /workspaces/P1/bots/b1/members/group/g1',
      'DELETE /workspaces/P1/bots/b1/members/group/g1',
    ]);
  });
});
