import { expect, test } from 'bun:test';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN, stampBotSender } from '@kortix/shared';
import { type BotHandoffDeps, type HandoffLogMessage, handoffBrief, handoffTail, startBotHandoff, summaryConversation } from './handoff';

let seq = 0;
function message(role: 'user' | 'assistant', text: string, extra: Partial<HandoffLogMessage> = {}): HandoffLogMessage {
  seq += 1;
  return {
    message_id: `m${seq}`,
    thread_id: 't',
    seq,
    role,
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: '2026-12-02T00:00:00.000Z',
    completed_at: '2026-12-02T00:00:00.000Z',
    producer: { harness: 'pi', version: '1' },
    blocks: [{ id: 'b', type: 'text', text }],
    ...extra,
  } as HandoffLogMessage;
}

test('handoffTail keeps the newest 30 user/assistant turns and drops hidden, automation and subagent messages', () => {
  const messages: HandoffLogMessage[] = [];
  for (let i = 1; i <= 40; i++) {
    messages.push(i % 2 ? message('user', stampBotSender(`question ${i}`, { id: 'u1', name: 'Ada' })) : message('assistant', `answer ${i}`));
  }
  messages.push(message('assistant', 'retried', { hidden_reason: 'failed_attempt' }));
  messages.push(message('user', 'cron fired', { origin: 'automation' }));
  messages.push(message('assistant', 'child work', { origin: 'subagent' }));
  messages.push(message('user', 'a platform notice', { origin: 'notification' }));
  messages.push(message('assistant', 'still typing', { status: 'streaming' }));
  const tail = handoffTail(messages);
  const lines = tail.split('\n\n');
  expect(lines).toHaveLength(30);
  expect(lines[0]).toBe('Ada: question 11');
  expect(lines[29]).toBe('Bot: answer 40');
  expect(tail).not.toContain('kortix_sender');
  for (const dropped of ['retried', 'cron fired', 'child work', 'a platform notice', 'still typing']) expect(tail).not.toContain(dropped);
});

test('handoffTail drops whole oldest messages to stay ≤ 12,000 chars', () => {
  const messages = [message('user', 'a'.repeat(5_000)), message('assistant', 'b'.repeat(5_000)), message('user', 'c'.repeat(5_000))];
  const tail = handoffTail(messages);
  expect(tail.length).toBeLessThanOrEqual(12_000);
  // An unstamped user message reads as `Someone`.
  expect(tail).toBe(`Bot: ${'b'.repeat(5_000)}\n\nSomeone: ${'c'.repeat(5_000)}`);
});

test('handoffBrief omits empty sections and wraps in the handoff marker', () => {
  const brief = handoffBrief({ summary: null, tail: 'Ada: hi\n\nBot: hello', openInbox: [], runningWork: [{ title: 'Draft the report' }], reason: 'stale_prompt' });
  expect(brief.startsWith(`${BOT_HANDOFF_OPEN}\n`)).toBe(true);
  expect(brief.endsWith(`\n${BOT_HANDOFF_CLOSE}`)).toBe(true);
  expect(brief).not.toContain('Waiting on people');
  expect(brief).not.toContain('Summary so far');
  expect(brief).toContain('Last messages');
  expect(brief).toContain('Work in progress');
  expect(brief.indexOf('Last messages')).toBeLessThan(brief.indexOf('Work in progress'));
});

test('startBotHandoff still enqueues the brief when the summary call fails', async () => {
  const enqueued: Array<{ sessionId: string; text: string; noReply?: boolean; idempotencyKey?: string | null }> = [];
  const written: string[] = [];
  let calls = 0;
  const started = await startBotHandoff(
    {
      project: { projectId: 'p1', accountId: 'a1' } as never,
      bot: { botId: 'b1', name: 'Helper', ownerUserId: 'u-owner' } as never,
      fromSessionId: 's-old',
      toSessionId: 's-new',
      reason: 'too_large',
    },
    {
      readLog: async () => [message('user', stampBotSender('ship it?', { id: 'u1', name: 'Ada' })), message('assistant', 'Shipped.')],
      readSummary: async () => null,
      writeSummary: async (_input, text) => {
        written.push(text);
      },
      openInbox: async () => [],
      runningWork: async () => [],
      enqueue: async (input) => {
        enqueued.push(input);
      },
      holdsLiveTurn: async () => false,
      stopSession: async () => ({ status: 200 }),
      resolveModel: async () => 'model-x',
      mintKey: async () => ({ secret: 's', keyId: 'k' }),
      revokeKey: async () => {},
      complete: async () => {
        calls += 1;
        return { content: null, transient: false };
      },
    },
  );
  await started.summary;
  expect(calls).toBe(1);
  expect(written).toHaveLength(0);
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]!.sessionId).toBe('s-new');
  expect(enqueued[0]!.noReply).toBe(true);
  expect(enqueued[0]!.idempotencyKey).toBe('bot-handoff:s-new');
  expect(enqueued[0]!.text).toContain('Last messages');
  expect(enqueued[0]!.text).toContain('Ada: ship it?');
  expect(enqueued[0]!.text).not.toContain('Summary so far');
});

const handoffInput = {
  project: { projectId: 'p1', accountId: 'a1' } as never,
  bot: { botId: 'b1', name: 'Helper', ownerUserId: 'u-owner' } as never,
  fromSessionId: 's-old',
  toSessionId: 's-new',
  reason: 'stale_prompt' as const,
};

function recordingDeps(events: string[], overrides: Partial<BotHandoffDeps> = {}): BotHandoffDeps {
  return {
    readLog: async () => [message('user', stampBotSender('the launch moved to March 10', { id: 'u2', name: 'Ben' })), message('assistant', 'Updated.')],
    readSummary: async () => ({ body: 'Launch is March 3.', mtime: 1 }),
    writeSummary: async (_input, text, previous) => {
      events.push(`write:${text}:${previous?.mtime}`);
    },
    openInbox: async () => [{ title: 'Approve the budget' }],
    runningWork: async () => [],
    enqueue: async (row) => {
      events.push(`enqueue:${row.text}`);
    },
    holdsLiveTurn: async () => false,
    stopSession: async (input) => {
      events.push(`stop:${input.sessionId}:${input.userId}`);
      return { status: 200 };
    },
    resolveModel: async () => 'model-x',
    mintKey: async () => ({ secret: 's', keyId: 'k' }),
    revokeKey: async () => {
      events.push('revoke');
    },
    complete: async () => {
      events.push('complete');
      return { content: 'Launch is March 10.', transient: false };
    },
    ...overrides,
  };
}

test('startBotHandoff queues the brief from the previous summary page before the model call, then rewrites the page', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(handoffInput, recordingDeps(events));
  // The brief is queued when `startBotHandoff` returns; the model call may still run.
  expect(events[0]!.startsWith('enqueue:')).toBe(true);
  expect(events[0]).toContain('## Summary so far\nLaunch is March 3.');
  expect(events[0]).toContain('Ben: the launch moved to March 10');
  expect(events[0]).toContain('## Waiting on people\n- Approve the budget');
  await Promise.all([started.summary, started.stop]);
  expect(events.slice(1).filter((e) => !e.startsWith('stop:'))).toEqual(['complete', 'revoke', 'write:Launch is March 10.:1']);
});

test('startBotHandoff queues the brief and writes nothing when the model call throws (timeout)', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(
    handoffInput,
    recordingDeps(events, {
      complete: async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
    }),
  );
  await started.summary;
  expect(events.filter((e) => e.startsWith('enqueue:'))).toHaveLength(1);
  expect(events).toContain('revoke');
  expect(events.some((e) => e.startsWith('write:'))).toBe(false);
});

test('startBotHandoff still queues the brief when every read fails', async () => {
  const events: string[] = [];
  const fail = async () => {
    throw new Error('down');
  };
  const started = await startBotHandoff(handoffInput, recordingDeps(events, { readLog: fail, readSummary: fail, openInbox: fail, runningWork: fail }));
  await started.summary;
  await started.stop;
  expect(events.filter((e) => !e.startsWith('stop:'))).toHaveLength(1);
  expect(events[0]!.startsWith(`enqueue:${BOT_HANDOFF_OPEN}`)).toBe(true);
});

test('summaryConversation carries an earlier brief\'s last messages only when no summary page exists', () => {
  const brief = handoffBrief({ summary: null, tail: 'Ada: the launch is March 3\n\nBot: Noted.', openInbox: [], runningWork: [], reason: 'too_large' });
  const messages = [message('user', brief, { origin: 'prompt' }), message('user', stampBotSender('and the name is Northwind', { id: 'u1', name: 'Ada' }))];
  expect(summaryConversation(messages, false)).toBe('Ada: the launch is March 3\n\nBot: Noted.\n\nAda: and the name is Northwind');
  expect(summaryConversation(messages, true)).toBe('Ada: and the name is Northwind');
});

test('startBotHandoff stops the replaced session after the brief is queued, as the Bot owner', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(handoffInput, recordingDeps(events));
  expect(await started.stop).toBe('stopped');
  const enqueueAt = events.findIndex((e) => e.startsWith('enqueue:'));
  const stopAt = events.indexOf('stop:s-old:u-owner');
  expect(enqueueAt).toBe(0);
  expect(stopAt).toBeGreaterThan(enqueueAt);
  expect(events.filter((e) => e.startsWith('stop:'))).toEqual(['stop:s-old:u-owner']);
});

test('startBotHandoff keeps the replaced session running while it holds a live turn', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(handoffInput, recordingDeps(events, { holdsLiveTurn: async () => true }));
  expect(await started.stop).toBe('busy');
  expect(events.some((e) => e.startsWith('stop:'))).toBe(false);
});

test('startBotHandoff keeps the replaced session running when its turn state cannot be read', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(
    handoffInput,
    recordingDeps(events, {
      holdsLiveTurn: async () => {
        throw new Error('db down');
      },
    }),
  );
  expect(await started.stop).toBe('busy');
  expect(events.some((e) => e.startsWith('stop:'))).toBe(false);
});

test('startBotHandoff stops nothing for a session that is gone', async () => {
  const events: string[] = [];
  let asked = 0;
  const started = await startBotHandoff(
    { ...handoffInput, reason: 'gone' },
    recordingDeps(events, {
      holdsLiveTurn: async () => {
        asked += 1;
        return false;
      },
    }),
  );
  expect(await started.stop).toBe('skipped');
  expect(asked).toBe(0);
  expect(events.some((e) => e.startsWith('stop:'))).toBe(false);
});

test('startBotHandoff never rejects when the stop fails', async () => {
  const events: string[] = [];
  const started = await startBotHandoff(
    handoffInput,
    recordingDeps(events, {
      stopSession: async () => {
        throw new Error('provider down');
      },
    }),
  );
  expect(await started.stop).toBe('failed');
  expect(events.filter((e) => e.startsWith('enqueue:'))).toHaveLength(1);
});

test('handoffTail carries the earlier brief\'s last messages when the chat moved twice in a row', () => {
  // Session 2 held only one person message before it was replaced: the lines of session 1
  // live only in session 2's own brief, and a tail of session 2 alone lost them.
  const brief = handoffBrief({ summary: 'A coffee page.', tail: 'Ada: make the page\n\nBot: Done.', openInbox: [], runningWork: [], reason: 'stale_prompt' });
  const messages = [message('user', brief, { origin: 'prompt' }), message('user', stampBotSender('which brand did we use?', { id: 'u1', name: 'Ada' }))];
  expect(handoffTail(messages)).toBe('Ada: make the page\n\nBot: Done.\n\nAda: which brand did we use?');
});

test('a file the Bot showed is a conversation line with its title and path', () => {
  const shown = message('assistant', '', {
    blocks: [
      { id: 'c', type: 'tool_call', name: 'show', call_id: 'c1', status: 'complete', input: { type: 'file', title: 'Daily Grind landing page', path: '/drives/bot/Files/coffee.html' } },
      { id: 't', type: 'text', text: 'Ready.' },
    ],
  } as Partial<HandoffLogMessage>);
  expect(handoffTail([shown])).toBe('Bot: Ready.\n[shared file: Daily Grind landing page — /drives/bot/Files/coffee.html]');
});
