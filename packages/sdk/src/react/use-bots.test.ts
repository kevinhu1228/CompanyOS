import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-project-memory.test.ts`: `useQuery`/`useMutation`
// return their config so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
let cached: { key: unknown[]; data: unknown }[] = [];
mock.module('@tanstack/react-query', () => ({
  keepPreviousData: (previous: unknown) => previous,
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
    setQueryData: (key: unknown[], data: unknown) => {
      cached.push({ key, data });
    },
  }),
}));

const {
  useAddBotMemoryNote,
  useAddBotChannel,
  useAddBotMember,
  useArchiveBot,
  useBot,
  useBotChannels,
  useBotChat,
  useBotInbox,
  useBotMembers,
  useBotRuns,
  useBots,
  useCreateBot,
  useRemoveBotChannel,
  useRemoveBotMember,
  useResolveBotInboxItem,
  useUnarchiveBot,
  useUpdateBot,
} = await import('./use-bots');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
let response: unknown = {};
beforeEach(() => {
  invalidated = [];
  cached = [];
  calls = [];
  response = {};
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const base = 'http://test.local/workspaces/P1/bots';
const BOT = { bot_id: 'B1', project_id: 'P1', name: 'Ops' };
const startsWith = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => key[i] === segment);

describe('bot query keys', () => {
  test('every bot key sits under the project scope and one bots prefix', () => {
    const prefix = qk.project.bots('P1');
    expect(startsWith(prefix, qk.project.scope('P1'))).toBe(true);
    for (const key of [
      qk.project.botLists('P1'),
      qk.project.botList('P1', true),
      qk.project.bot('P1', 'B1'),
      qk.project.botChat('P1', 'B1'),
      qk.project.botRuns('P1', 'B1'),
      qk.project.botInbox('P1', 'B1'),
      qk.project.botInbox('P1', 'B1', 'open'),
      qk.project.botChannels('P1', 'B1'),
      qk.project.botMembers('P1', 'B1'),
    ]) {
      expect(startsWith(key, prefix)).toBe(true);
    }
  });

  test('a bot entry is a leaf: invalidating it touches neither its inbox, runs, channels nor chat', () => {
    const bot = qk.project.bot('P1', 'B1');
    for (const key of [qk.project.botChat('P1', 'B1'), qk.project.botRuns('P1', 'B1'), qk.project.botInbox('P1', 'B1'), qk.project.botChannels('P1', 'B1')]) {
      expect(startsWith(key, bot)).toBe(false);
    }
    expect(startsWith(qk.project.botInbox('P1', 'B1', 'open'), qk.project.botInbox('P1', 'B1'))).toBe(true);
    expect(qk.project.botList('P1', false)).not.toEqual(qk.project.botList('P1', true) as never);
    expect(startsWith(qk.project.botList('P1', true), qk.project.botLists('P1'))).toBe(true);
  });
});

describe('bot reads', () => {
  test('each read uses its key and route', async () => {
    response = { bots: [], runs: [], items: [], channels: [] };
    const reads = [
      [useBots('P1'), qk.project.botList('P1', false), `GET ${base}`],
      [useBots('P1', { archived: true }), qk.project.botList('P1', true), `GET ${base}?archived=1`],
      [useBot('P1', 'B1'), qk.project.bot('P1', 'B1'), `GET ${base}/B1`],
      [useBotRuns('P1', 'B1'), qk.project.botRuns('P1', 'B1'), `GET ${base}/B1/runs`],
      [useBotInbox('P1', 'B1'), qk.project.botInbox('P1', 'B1'), `GET ${base}/B1/inbox`],
      [useBotInbox('P1', 'B1', { status: 'open' }), qk.project.botInbox('P1', 'B1', 'open'), `GET ${base}/B1/inbox?status=open`],
      [useBotChannels('P1', 'B1'), qk.project.botChannels('P1', 'B1'), `GET ${base}/B1/channels`],
    ] as const;
    for (const [query, key] of reads) {
      expect((query as any).queryKey).toEqual(key);
      expect((query as any).enabled).toBe(true);
      await (query as any).queryFn();
    }
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(reads.map((r) => r[2]));
  });

  test('useBotChat POSTs the chat route on mount and keeps the chat for the session', async () => {
    response = { bot_id: 'B1', user_id: 'u1', session_id: 'S1', generation: 2 };
    const chat = useBotChat('P1', 'B1') as any;
    expect(chat.queryKey).toEqual(qk.project.botChat('P1', 'B1'));
    expect(chat.enabled).toBe(true);
    expect((await chat.queryFn()).session_id).toBe('S1');
    expect(calls).toEqual([{ method: 'POST', url: `${base}/B1/chat`, body: {} }]);
    // A refocus must not swap the session under an open thread; a remount asks again.
    expect(chat.refetchOnWindowFocus).toBe(false);
    expect(chat.staleTime).toBe(0);
  });

  test('a read is disabled without its ids (the host passes null while kortix_bot is off) or when the caller disables it', () => {
    expect((useBots(null) as any).enabled).toBe(false);
    expect((useBots('P1', { enabled: false }) as any).enabled).toBe(false);
    expect((useBot('P1', null) as any).enabled).toBe(false);
    expect((useBotChat(null, 'B1') as any).enabled).toBe(false);
    expect((useBotChat('P1', 'B1', { enabled: false }) as any).enabled).toBe(false);
    expect((useBotRuns('P1', undefined) as any).enabled).toBe(false);
    expect((useBotInbox(undefined, 'B1') as any).enabled).toBe(false);
    expect((useBotChannels('P1', null) as any).enabled).toBe(false);
  });
});

describe('bot mutations', () => {
  test('create POSTs, stores the Bot and refreshes the lists', async () => {
    response = BOT;
    const create = useCreateBot('P1') as any;
    const bot = await create.mutationFn({ name: 'Ops' });
    await create.onSuccess(bot);
    expect(calls).toEqual([{ method: 'POST', url: base, body: { name: 'Ops' } }]);
    expect(cached).toEqual([{ key: [...qk.project.bot('P1', 'B1')], data: BOT }]);
    expect(invalidated).toEqual([[...qk.project.botLists('P1')]]);
  });

  test('update, archive and unarchive store the Bot and refresh the lists and the Bot', async () => {
    response = BOT;
    const runs = [
      [useUpdateBot('P1'), { botId: 'B1', input: { name: 'Ops' } }, { method: 'PATCH', url: `${base}/B1`, body: { name: 'Ops' } }, false],
      [useArchiveBot('P1'), 'B1', { method: 'POST', url: `${base}/B1/archive`, body: {} }, true],
      [useUnarchiveBot('P1'), 'B1', { method: 'POST', url: `${base}/B1/unarchive`, body: {} }, true],
    ] as const;
    for (const [mutation, args, call, chat] of runs) {
      calls = [];
      cached = [];
      invalidated = [];
      const bot = await (mutation as any).mutationFn(args);
      await (mutation as any).onSuccess(bot, args);
      expect(calls).toEqual([call]);
      expect(cached).toEqual([{ key: [...qk.project.bot('P1', 'B1')], data: BOT }]);
      expect(invalidated).toEqual([
        [...qk.project.botLists('P1')],
        [...qk.project.bot('P1', 'B1')],
        ...(chat ? [[...qk.project.botChat('P1', 'B1')]] : []),
      ]);
    }
  });

  test('a visibility change also refreshes the chat (member_count)', async () => {
    response = BOT;
    const update = useUpdateBot('P1') as any;
    const args = { botId: 'B1', input: { visibility: 'workspace' } };
    const bot = await update.mutationFn(args);
    await update.onSuccess(bot, args);
    expect(invalidated).toEqual([[...qk.project.botLists('P1')], [...qk.project.bot('P1', 'B1')], [...qk.project.botChat('P1', 'B1')]]);
  });

  test('resolve POSTs the answer and refreshes the inbox, the Bot and the lists (open counts)', async () => {
    response = { item_id: 'I1', status: 'resolved' };
    const resolve = useResolveBotInboxItem('P1', 'B1') as any;
    await resolve.mutationFn({ itemId: 'I1', answer: 'yes' });
    await resolve.onSuccess();
    expect(calls).toEqual([{ method: 'POST', url: `${base}/B1/inbox/I1/resolve`, body: { answer: 'yes' } }]);
    expect(invalidated).toEqual([[...qk.project.botInbox('P1', 'B1')], [...qk.project.bot('P1', 'B1')], [...qk.project.botLists('P1')]]);
  });

  test('adding and removing a channel refresh the channels', async () => {
    response = { bot_id: 'B1', space_id: 'SP1' };
    const add = useAddBotChannel('P1', 'B1') as any;
    await add.mutationFn('SP1');
    await add.onSuccess();
    const remove = useRemoveBotChannel('P1', 'B1') as any;
    await remove.mutationFn('SP1');
    await remove.onSuccess();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${base}/B1/channels/SP1`, `DELETE ${base}/B1/channels/SP1`]);
    expect(invalidated).toEqual([[...qk.project.botChannels('P1', 'B1')], [...qk.project.botChannels('P1', 'B1')]]);
  });
});

describe('bot apps and memory', () => {
  test('update sends the full blocked_connectors list', async () => {
    response = BOT;
    const update = useUpdateBot('P1') as any;
    await update.mutationFn({ botId: 'B1', input: { blocked_connectors: ['gmail'] } });
    expect(calls).toEqual([{ method: 'PATCH', url: `${base}/B1`, body: { blocked_connectors: ['gmail'] } }]);
  });

  test('"Remember this" appends to the layer key the Bot names for the scope, then refreshes memory', async () => {
    response = { page_id: 'PG1' };
    const bot = { memory_layer_keys: { bot: 'bot:B1', mine: 'bot:B1:me' } };
    const remember = useAddBotMemoryNote('P1', bot) as any;
    await remember.mutationFn({ scope: 'bot', text: 'Reports go to ops.' });
    await remember.mutationFn({ scope: 'mine', text: 'Short answers.', source_session_id: 'S1' });
    await remember.onSuccess();
    expect(calls).toEqual([
      { method: 'POST', url: 'http://test.local/workspaces/P1/memory/layers/bot:B1/notes', body: { text: 'Reports go to ops.' } },
      { method: 'POST', url: 'http://test.local/workspaces/P1/memory/layers/bot:B1:me/notes', body: { text: 'Short answers.', source_session_id: 'S1' } },
    ]);
    expect(invalidated).toContainEqual([...qk.project.memory('P1')]);
  });

  test('"Remember this" without a Bot rejects and sends nothing', async () => {
    const remember = useAddBotMemoryNote('P1', null) as any;
    await expect(remember.mutationFn({ scope: 'bot', text: 'x' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('bot members', () => {
  test('useBotMembers reads the members list under its own key and waits for both ids', async () => {
    response = { members: [{ principal_type: 'member', principal_id: 'U2' }] };
    const query = useBotMembers('P1', 'B1') as any;
    expect(query.queryKey).toEqual([...qk.project.botMembers('P1', 'B1')]);
    expect(query.enabled).toBe(true);
    expect((await query.queryFn()).map((m: { principal_id: string }) => m.principal_id)).toEqual(['U2']);
    expect(calls).toEqual([{ method: 'GET', url: `${base}/B1/members`, body: undefined }]);
    expect((useBotMembers('P1', null) as any).enabled).toBe(false);
  });

  test('adding and removing a member refresh the Bot, its members and its chat', async () => {
    response = { principal_type: 'group', principal_id: 'G1' };
    const add = useAddBotMember('P1', 'B1') as any;
    await add.mutationFn({ principalType: 'group', principalId: 'G1' });
    await add.onSuccess();
    const remove = useRemoveBotMember('P1', 'B1') as any;
    await remove.mutationFn({ principalType: 'member', principalId: 'U2' });
    await remove.onSuccess();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${base}/B1/members/group/G1`, `DELETE ${base}/B1/members/member/U2`]);
    const each = [[...qk.project.bot('P1', 'B1')], [...qk.project.botMembers('P1', 'B1')], [...qk.project.botChat('P1', 'B1')]];
    expect(invalidated).toEqual([...each, ...each]);
  });
});

describe('useBotRuns polls while background work runs', () => {
  const run = (trigger: string, status: string) => ({ run_id: `${trigger}-${status}`, trigger, status });
  const interval = (data: unknown) => {
    const config = useBotRuns('p1', 'b1') as unknown as { refetchInterval: (query: unknown) => unknown };
    return config.refetchInterval({ state: { data, error: null, status: 'success', fetchFailureCount: 0 } });
  };

  test('a running child (a task the Bot started) re-reads every 5 s, so its card updates live', () => {
    expect(interval([run('chat', 'running'), run('child', 'running')])).toBe(5_000);
  });

  test('only the chat run running, or nothing running: no live poll', () => {
    expect(interval([run('chat', 'running'), run('child', 'done')])).not.toBe(5_000);
    expect(interval([])).not.toBe(5_000);
  });
});
