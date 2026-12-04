import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogBlock, type SessionLogMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN, stampBotSender } from '@kortix/shared';

import { bubbleCorners, conversationItems, conversationRows, GROUP_GAP_MS, lastPersonText, messageTime, parseReply, personText, REPLY_EXCERPT_MAX, replyExcerpt, showSender, sideOf, taskReports, taskTitle, withReply, withTasks, type ConversationItem } from './bot-conversation-items';

function message(
  id: string,
  role: SessionLogMessage['role'],
  blocks: SessionLogBlock[],
  extra: Partial<SessionLogMessage> = {},
): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: SESSION_LOG_MINOR,
    message_id: id,
    thread_id: 'synthetic',
    seq: 1,
    role,
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:00:30Z',
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
    ...extra,
  };
}

const text = (id: string, value: string, synthetic = false): SessionLogBlock => ({
  type: 'text',
  id,
  text: value,
  ...(synthetic ? { synthetic } : {}),
});

function call(id: string, name: string, status: 'complete' | 'error' = 'complete'): SessionLogBlock {
  return {
    type: 'tool_call',
    id,
    call_id: id,
    name,
    kind: 'other',
    input: {},
    status,
    result: {
      content: [{ type: 'text', text: 'synthetic output' }],
      is_error: status === 'error',
    },
    started_at: '2026-01-01T00:00:01Z',
    ended_at: '2026-01-01T00:00:02Z',
  };
}

const SUBAGENT_NOTICE = [
  'A background subagent you started has finished. This message is from the platform, not from the user.',
  'task_id: child-1',
  'status: completed',
  '',
  '<kortix_system type="session-report" source="subagent">',
  '<session-report>',
  '<session-id>child-1</session-id>',
  '<status>COMPLETE</status>',
  '<project></project>',
  '<prompt>Synthetic task</prompt>',
  '<result>',
  '<task_result>',
  'Synthetic report',
  '</task_result>',
  '</result>',
  '</session-report>',
  '</kortix_system>',
  '',
  'The person has not seen this report: relay what matters.',
].join('\n');

describe('conversationItems', () => {
  test('hides tool calls, reasoning and steps, and keeps the text', () => {
    const items = conversationItems([
      message('q', 'user', [text('t', 'Check the synthetic build')]),
      message(
        'a',
        'assistant',
        [
          { type: 'reasoning', id: 'r', text: 'Synthetic private reasoning' },
          call('c1', 'bash'),
          text('t1', 'The build is green.'),
          call('c2', 'edit'),
        ],
        { reply_to: 'q' },
      ),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['person', 'bot']);
    expect(items[1]).toMatchObject({
      kind: 'bot',
      text: 'The build is green.',
    });
    expect(JSON.stringify(items)).not.toContain('Synthetic private reasoning');
  });

  test('keeps a reply as one markdown block', () => {
    const reply = 'First update.\n\n- one\n- two\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```';
    const items = conversationItems([message('a', 'assistant', [text('t', reply)])]);
    expect(items).toEqual([
      {
        kind: 'bot',
        key: 'a:t',
        text: reply,
        at: '2026-01-01T00:00:30Z',
        streaming: false,
      },
    ]);
  });

  test('joins the text blocks of one message until a result', () => {
    const items = conversationItems([
      message(
        'a',
        'assistant',
        [text('t1', 'Looking.'), call('c', 'bash'), text('t2', 'Found it.'), call('s', 'show'), text('t3', 'Here it is.')],
        {
          completed_at: '2026-01-01T00:05:00Z',
        },
      ),
    ]);
    expect(items.map((item) => (item.kind === 'bot' ? item.text : item.kind))).toEqual(['Looking.\n\nFound it.', 'result', 'Here it is.']);
  });

  test('a streaming reply is one block that streams', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', 'One.'), call('c', 'bash'), text('t2', 'Two')], { status: 'streaming', completed_at: null }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'bot',
      key: 'a:t1',
      text: 'One.\n\nTwo',
      streaming: true,
    });
  });

  test('hides platform notices, inbox answers and harness context', () => {
    const items = conversationItems([
      message('n1', 'user', [text('t', SUBAGENT_NOTICE, true)]),
      message('n2', 'user', [text('t', `${SUBAGENT_NOTICE}\n\n${SUBAGENT_NOTICE}`)]),
      message('n3', 'user', [text('t', 'Inbox answer for Ship it?: yes')]),
      message('n4', 'user', [text('t', '<kortix_system type="context">synthetic</kortix_system>')]),
      message('n5', 'user', [text('t', 'Synthetic reminder', true)]),
      message('n6', 'user', [text('t', 'Synthetic note')], {
        origin: 'notification',
      }),
      message('ctx', 'user', [text('t', 'Synthetic context')], {
        kind: 'context',
      }),
      message('sys', 'system', [text('t', 'Synthetic system prompt')]),
      message('q', 'user', [text('t', 'What changed today?')]),
    ]);
    expect(items).toEqual([
      {
        kind: 'person',
        key: 'q',
        text: 'What changed today?',
        at: '2026-01-01T00:00:00Z',
        sender: null,
      },
    ]);
  });

  test('keeps the words a person typed around a context block', () => {
    expect(personText(message('q', 'user', [text('t', '<kortix_system type="context">x</kortix_system>\nShip it')]))).toBe('Ship it');
  });

  test('shows the files the bot showed as one result', () => {
    const items = conversationItems([
      message('a', 'assistant', [
        call('c1', 'bash'),
        call('s1', 'show'),
        call('s2', 'show'),
        call('s3', 'show', 'error'),
        text('t', 'The report is ready.'),
      ]),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['result', 'bot']);
    expect(items[0]?.kind === 'result' && items[0].calls.map((c) => c.id)).toEqual(['s1', 's2']);
  });

  test('skips retracted attempts and marks a reply that failed in silence', () => {
    const items = conversationItems([
      message('a1', 'assistant', [text('t', 'Synthetic first try')], {
        hidden_reason: 'failed_attempt',
      }),
      message('a2', 'assistant', [call('c', 'bash')], {
        status: 'error',
        error: { code: 'x', message: 'Synthetic failure' },
      }),
    ]);
    expect(items).toEqual([{ kind: 'failed', key: 'a2:failed', at: '2026-01-01T00:00:30Z' }]);
  });
});

describe('messageTime', () => {
  test('keeps a valid ISO time', () => {
    expect(messageTime('2026-12-01T19:16:30.312Z')).toBe('2026-12-01T19:16:30.312Z');
  });
  test('falls through empty and invalid values to the next candidate', () => {
    expect(messageTime(null, '', 'not a date', '2026-12-01T10:00:00.000Z')).toBe('2026-12-01T10:00:00.000Z');
  });
  test('reads epoch seconds and milliseconds', () => {
    expect(messageTime(1796238000)).toBe(new Date(1796238000 * 1000).toISOString());
    expect(messageTime(1796238000000)).toBe(new Date(1796238000000).toISOString());
  });
  test('falls back to now when nothing parses', () => {
    expect(Number.isFinite(Date.parse(messageTime(undefined, '')))).toBe(true);
  });
});

describe('quick task preamble', () => {
  const bubbles = (items: ReturnType<typeof conversationItems>) =>
    items.flatMap((item) => (item.kind === 'bot' ? item.text.split('\n\n') : []));

  test('a quick finished task shows only what it said after its last tool call', () => {
    const items = conversationItems([
      message('a', 'assistant', [
        text('t1', "I'll set a reminder for 30 seconds."),
        call('c', 'bash'),
        text('t2', 'Done. Coffee reminder at 12:52.'),
      ]),
    ]);
    expect(bubbles(items)).toEqual(['Done. Coffee reminder at 12:52.']);
  });

  test('a long turn keeps its updates', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', 'On it.'), call('c', 'bash'), text('t2', 'Here it is.')], {
        completed_at: '2026-01-01T00:05:00Z',
      }),
    ]);
    expect(bubbles(items)).toEqual(['On it.', 'Here it is.']);
  });

  test('a streaming turn keeps its preamble until it finishes', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', "I'll check."), call('c', 'bash'), text('t2', 'Found it.')], {
        status: 'streaming',
        completed_at: null,
      }),
    ]);
    expect(bubbles(items)).toEqual(["I'll check.", 'Found it.']);
  });

  test('a quick turn that says nothing after its last call keeps what it said', () => {
    const items = conversationItems([message('a', 'assistant', [text('t1', 'Done.'), call('c', 'bash')])]);
    expect(bubbles(items)).toEqual(['Done.']);
  });
});

describe('conversationRows', () => {
  const person = (key: string, at: string, sender: { id: string; name: string } | null = null): ConversationItem => ({
    kind: 'person',
    key,
    text: key,
    at,
    sender,
  });
  const bot = (key: string, at: string): ConversationItem => ({
    kind: 'bot',
    key,
    text: key,
    at,
    streaming: false,
  });
  const shape = (rows: ReturnType<typeof conversationRows>) =>
    rows.map((row) => (row.type === 'time' ? 'time' : `${row.side}:${row.items.map((item) => item.key).join(',')}`));

  test('opens with a time line and groups a run of one side', () => {
    const rows = conversationRows([
      person('p1', '2026-12-02T10:00:00Z'),
      person('p2', '2026-12-02T10:00:10Z'),
      bot('b1', '2026-12-02T10:01:00Z'),
      bot('b2', '2026-12-02T10:02:00Z'),
      person('p3', '2026-12-02T10:03:00Z'),
      bot('b3', '2026-12-02T10:04:00Z'),
    ]);
    expect(shape(rows)).toEqual(['time', 'person:p1,p2', 'bot:b1,b2', 'person:p3', 'bot:b3']);
  });

  test('a quiet gap of five minutes or more draws a time line and splits the run', () => {
    const start = Date.parse('2026-12-02T10:00:00Z');
    const at = (ms: number) => new Date(start + ms).toISOString();
    const rows = conversationRows([bot('b1', at(0)), bot('b2', at(GROUP_GAP_MS - 1)), bot('b3', at(2 * GROUP_GAP_MS - 1))]);
    expect(shape(rows)).toEqual(['time', 'bot:b1,b2', 'time', 'bot:b3']);
  });

  test('a new day draws a time line even after a short gap', () => {
    const rows = conversationRows([person('p0', '2026-11-30T23:59:00'), person('p1', '2026-12-01T00:01:00')]);
    expect(shape(rows)).toEqual(['time', 'person:p0', 'time', 'person:p1']);
  });

  test('a run of person messages splits where the sender changes', () => {
    const ada = { id: 'user-a', name: 'Synthetic Ada' };
    const bo = { id: 'user-b', name: 'Synthetic Bo' };
    const rows = conversationRows([
      person('p1', '2026-12-02T10:00:00Z', ada),
      person('p2', '2026-12-02T10:00:10Z', ada),
      person('p3', '2026-12-02T10:00:20Z', bo),
    ]);
    expect(shape(rows)).toEqual(['time', 'person:p1,p2', 'person:p3']);
  });

  test('another person\'s run sits on the left (peer), the viewer\'s own on the right, the Bot on the left', () => {
    const ada = { id: 'user-a', name: 'Synthetic Ada' };
    const bo = { id: 'user-b', name: 'Synthetic Bo' };
    const rows = conversationRows(
      [
        person('p1', '2026-12-02T10:00:00Z', ada),
        person('p2', '2026-12-02T10:00:10Z', bo),
        person('p3', '2026-12-02T10:00:15Z', bo),
        bot('b1', '2026-12-02T10:00:20Z'),
        person('p4', '2026-12-02T10:00:30Z', ada),
      ],
      ada.id,
    );
    expect(shape(rows)).toEqual(['time', 'person:p1', 'peer:p2,p3', 'bot:b1', 'person:p4']);
  });

  test('a peer run and a Bot run stay separate groups though both sit on the left', () => {
    const bo = { id: 'user-b', name: 'Synthetic Bo' };
    const rows = conversationRows([bot('b1', '2026-12-02T10:00:00Z'), person('p1', '2026-12-02T10:00:10Z', bo), bot('b2', '2026-12-02T10:00:20Z')], 'user-a');
    expect(shape(rows)).toEqual(['time', 'bot:b1', 'peer:p1', 'bot:b2']);
  });

  test('an unstamped message, or any message while the viewer is unknown, is drawn as the viewer\'s own', () => {
    const bo = { id: 'user-b', name: 'Synthetic Bo' };
    expect(sideOf(person('p1', '2026-12-02T10:00:00Z', null), 'user-a')).toBe('person');
    expect(sideOf(person('p2', '2026-12-02T10:00:00Z', bo), null)).toBe('person');
    expect(sideOf(person('p3', '2026-12-02T10:00:00Z', bo), 'user-b')).toBe('person');
    expect(sideOf(person('p4', '2026-12-02T10:00:00Z', bo), 'user-a')).toBe('peer');
    expect(sideOf(bot('b1', '2026-12-02T10:00:00Z'), 'user-a')).toBe('bot');
  });

  test('in a shared chat an unstamped message has no known author: never the viewer\'s own, never their retry', () => {
    const slash = person('p1', '2026-12-02T10:00:00Z', null);
    expect(sideOf(slash, 'user-a', true)).toBe('peer');
    expect(sideOf(slash, null, true)).toBe('person');
    expect(lastPersonText([slash], 'user-a', true)).toBeNull();
    expect(lastPersonText([slash], 'user-a')).toBe('p1');
  });

  test('an empty chat has no rows', () => {
    expect(conversationRows([])).toEqual([]);
  });
});

describe('lastPersonText', () => {
  test('finds the last thing the person sent', () => {
    const items: ConversationItem[] = [
      { kind: 'person', key: 'p1', text: 'First', at: '2026-01-01T00:00:00Z', sender: null },
      { kind: 'person', key: 'p2', text: 'Second', at: '2026-01-01T00:00:01Z', sender: null },
      { kind: 'failed', key: 'f', at: '2026-01-01T00:00:02Z' },
    ];
    expect(lastPersonText(items)).toBe('Second');
    expect(lastPersonText([])).toBeNull();
  });

  test('a shared chat: the viewer retries only their own last message, never someone else\'s', () => {
    const jay = { id: 'u-jay', name: 'Jay' };
    const sam = { id: 'u-sam', name: 'Sam' };
    const mine: ConversationItem[] = [
      { kind: 'person', key: 'p1', text: 'From Sam', at: '2026-01-01T00:00:00Z', sender: sam },
      { kind: 'person', key: 'p2', text: 'From Jay', at: '2026-01-01T00:00:01Z', sender: jay },
      { kind: 'failed', key: 'f', at: '2026-01-01T00:00:02Z' },
    ];
    expect(lastPersonText(mine, jay.id)).toBe('From Jay');
    // Sam wrote last: Jay is offered no retry, neither Sam's text nor Jay's earlier one.
    const theirs: ConversationItem[] = [
      { kind: 'person', key: 'p1', text: 'From Jay', at: '2026-01-01T00:00:00Z', sender: jay },
      { kind: 'person', key: 'p2', text: 'From Sam', at: '2026-01-01T00:00:01Z', sender: sam },
      { kind: 'failed', key: 'f', at: '2026-01-01T00:00:02Z' },
    ];
    expect(lastPersonText(theirs, jay.id)).toBeNull();
    expect(lastPersonText(theirs, sam.id)).toBe('From Sam');
  });
});

describe('replies', () => {
  test('a reply parses into the quote and the person text', () => {
    expect(parseReply('<reply_context>Your flight is at 9.</reply_context>\nMove it to noon')).toEqual({
      quote: 'Your flight is at 9.',
      text: 'Move it to noon',
    });
  });

  test('a message with no reply block is unchanged, whitespace included', () => {
    const plain = '  just a message\n\nwith lines  ';
    expect(parseReply(plain)).toEqual({ quote: null, text: plain });
  });

  test('a multi-line quote keeps its lines', () => {
    const sent = withReply('First line\nSecond line', 'Thanks');
    expect(sent).toBe('<reply_context>First line\nSecond line</reply_context>\nThanks');
    expect(parseReply(sent)).toEqual({ quote: 'First line\nSecond line', text: 'Thanks' });
  });

  test('a long quote is cut to the excerpt limit and ends in an ellipsis', () => {
    const excerpt = replyExcerpt('a'.repeat(REPLY_EXCERPT_MAX + 50));
    expect(Array.from(excerpt)).toHaveLength(REPLY_EXCERPT_MAX);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(parseReply(withReply('a'.repeat(1000), 'ok')).quote).toBe(excerpt);
  });

  test('a quote at the limit is not cut, and the cut never splits an emoji', () => {
    expect(replyExcerpt('b'.repeat(REPLY_EXCERPT_MAX))).toBe('b'.repeat(REPLY_EXCERPT_MAX));
    const emoji = replyExcerpt('😀'.repeat(REPLY_EXCERPT_MAX + 1));
    expect(Array.from(emoji)).toHaveLength(REPLY_EXCERPT_MAX);
    expect(emoji).toBe(`${'😀'.repeat(REPLY_EXCERPT_MAX - 1)}…`);
  });

  test('blank-line runs in a quote collapse; a blank quote sends the text alone', () => {
    expect(replyExcerpt('  one\n\n\n\ntwo  ')).toBe('one\n\ntwo');
    expect(withReply('   ', 'hello')).toBe('hello');
  });

  test('a closing tag inside the quote survives the round trip', () => {
    const sent = withReply('see </reply_context> here', 'ok');
    expect(parseReply(sent)).toEqual({ quote: 'see </reply_context> here', text: 'ok' });
  });

  test('a reply reaches the conversation as the full person text', () => {
    const sent = withReply('Done.', 'Next one');
    const items = conversationItems([message('u', 'user', [text('t', sent)])]);
    expect(items).toMatchObject([{ kind: 'person', text: sent }]);
  });
});

describe('bubbleCorners', () => {
  test('a bubble on its own is round all over', () => {
    expect(bubbleCorners(0, 1)).toBe('rounded-xl');
  });
  test('a run keeps its outer corners round and its joins small', () => {
    expect([0, 1, 2].map((i) => bubbleCorners(i, 3))).toEqual([
      'rounded-t-xl rounded-b-sm',
      'rounded-sm',
      'rounded-t-sm rounded-b-xl',
    ]);
    expect([0, 1].map((i) => bubbleCorners(i, 2))).toEqual(['rounded-t-xl rounded-b-sm', 'rounded-t-sm rounded-b-xl']);
  });
});

describe('a shared Bot chat', () => {
  const ada = { id: 'user-a', name: 'Synthetic Ada' };

  test('a user message shows its parsed body, not the sender line', () => {
    const items = conversationItems([message('q', 'user', [text('t', stampBotSender('Draft the weekly note', ada))])]);
    expect(items).toEqual([{ kind: 'person', key: 'q', text: 'Draft the weekly note', at: '2026-01-01T00:00:00Z', sender: ada }]);
    expect(JSON.stringify(items)).not.toContain('kortix_sender');
  });

  test('a reply keeps its quote under the sender line', () => {
    const items = conversationItems([message('q', 'user', [text('t', stampBotSender(withReply('Your flight is at 9.', 'Move it'), ada))])]);
    expect(items).toMatchObject([{ kind: 'person', sender: ada }]);
    const item = items[0] as Extract<ConversationItem, { kind: 'person' }>;
    expect(parseReply(item.text)).toEqual({ quote: 'Your flight is at 9.', text: 'Move it' });
  });

  test('a handoff message is not shown', () => {
    const brief = `${BOT_HANDOFF_OPEN}\nSynthetic summary of the chat so far\n${BOT_HANDOFF_CLOSE}`;
    const items = conversationItems([
      message('h', 'user', [text('t', brief)]),
      message('q', 'user', [text('t', stampBotSender('Next step?', ada))]),
    ]);
    expect(items.map((item) => item.key)).toEqual(['q']);
    expect(JSON.stringify(items)).not.toContain('Synthetic summary');
  });

  test('showSender is false in a one-person chat and for the viewer\'s own messages', () => {
    const fromAda: ConversationItem = { kind: 'person', key: 'p', text: 'Hi', at: '2026-01-01T00:00:00Z', sender: ada };
    const unstamped: ConversationItem = { kind: 'person', key: 'u', text: 'Hi', at: '2026-01-01T00:00:00Z', sender: null };
    const reply: ConversationItem = { kind: 'bot', key: 'b', text: 'Hi', at: '2026-01-01T00:00:00Z', streaming: false };
    expect(showSender(fromAda, 'user-b', 1)).toBe(false);
    expect(showSender(fromAda, 'user-a', 3)).toBe(false);
    expect(showSender(fromAda, 'user-b', 3)).toBe(true);
    expect(showSender(fromAda, undefined, 3)).toBe(true);
    expect(showSender(unstamped, 'user-b', 3)).toBe(false);
    expect(showSender(reply, 'user-b', 3)).toBe(false);
  });
});

describe('person messages with files', () => {
  const jay = { id: 'u_jay', name: 'Jay' };
  const ref = 'kortix-attachment://p/s/a1';
  const tag = `<file path="/workspace/uploads/1-shot.png" mime="image/png" filename="shot.png" attachment="${ref}">\nThis file has been uploaded and is available at the path above.\n</file>`;
  const image: SessionLogBlock = { type: 'attachment', id: 'm-n1', mime: 'image/png', ref, source_path: '/workspace/uploads/1-shot.png' } as SessionLogBlock;
  const person = (items: ConversationItem[]) => items.filter((item) => item.kind === 'person') as Extract<ConversationItem, { kind: 'person' }>[];

  test('an image sent with no text is a person message with its file and no text', () => {
    const [item, ...rest] = person(conversationItems([message('m1', 'user', [image])]));
    expect(rest).toHaveLength(0);
    expect(item!.text).toBe('');
    expect(item!.blocks).toEqual([image]);
  });

  test('a stamped image-only message: the sender before the file tag (in one text block)', () => {
    const [item] = person(conversationItems([message('m1', 'user', [text('t', `${stampBotSender('', jay)}${tag}`), image])]));
    expect(item!.sender).toEqual(jay);
    expect(item!.text).toBe('');
    expect(item!.blocks).toHaveLength(2);
  });

  test('a stamped image-only message: the sender part after the file (the API keeps file indices)', () => {
    const [item] = person(conversationItems([message('m1', 'user', [text('t', tag), image, text('s', stampBotSender('', jay))])]));
    expect(item!.sender).toEqual(jay);
    expect(item!.text).toBe('');
  });

  test('the delivered shape: the sender line right after the file tag, in the same text block', () => {
    const [item] = person(conversationItems([message('m1', 'user', [text('t', `${tag}${stampBotSender('', jay)}`), image])]));
    expect(item!.sender).toEqual(jay);
    expect(item!.text).toBe('');
    expect(item!.blocks).toHaveLength(2);
  });

  test('text with an image: the bubble text is what was typed, never the file tag', () => {
    const [item] = person(conversationItems([message('m1', 'user', [text('t', `${stampBotSender('', jay)}${tag}\nLook at this`), image])]));
    expect(item!.sender).toEqual(jay);
    expect(item!.text).toBe('Look at this');
  });

  test('a provisional prompt (inbox row) with only a file still draws', () => {
    const file: SessionLogBlock = { type: 'attachment', id: 'p-file-0', name: 'shot.png', mime: 'image/png' } as SessionLogBlock;
    expect(person(conversationItems([message('p1', 'user', [file], { origin: 'prompt' })]))).toHaveLength(1);
  });

  test('a message with neither text nor a file stays out', () => {
    expect(person(conversationItems([message('m1', 'user', [text('s', stampBotSender('', jay))])]))).toHaveLength(0);
  });
});

describe('a reply that never came', () => {
  const ask = () => message('u1', 'user', [text('t', 'which brand did we use?')]);
  const failedAttempt = (id: string) => message(id, 'assistant', [], { status: 'error', hidden_reason: 'failed_attempt' } as Partial<SessionLogMessage>);
  const aborted = (id: string) => message(id, 'assistant', [], { status: 'aborted', hidden_reason: 'aborted' } as Partial<SessionLogMessage>);

  test('failed attempts after the last person message, then nothing: one failed line', () => {
    const items = conversationItems([ask(), failedAttempt('a1'), failedAttempt('a2'), aborted('a3')]);
    expect(items.map((item) => item.kind)).toEqual(['person', 'failed']);
  });

  test('a failed attempt the Bot recovered from shows no failure', () => {
    const items = conversationItems([ask(), failedAttempt('a1'), message('a2', 'assistant', [text('r', 'Daily Grind.')])]);
    expect(items.map((item) => item.kind)).toEqual(['person', 'bot']);
  });

  test('a turn the person stopped (aborted, no failed attempt) shows no failure', () => {
    expect(conversationItems([ask(), aborted('a1')]).map((item) => item.kind)).toEqual(['person']);
  });
});

describe('files land at the end of a reply', () => {
  const call = (id: string, path: string) =>
    ({ type: 'tool_call', id, call_id: id, name: 'show', status: 'complete', input: { type: 'file', path } }) as never;
  test('a reply run shows its text first and all its files as one result at the end', () => {
    const items: ConversationItem[] = [
      { kind: 'person', key: 'p', text: 'make it', at: '2026-01-01T00:00:00Z', sender: null },
      { kind: 'result', key: 'r1', calls: [call('c1', '/drives/bot/Files/a.md')], at: '2026-01-01T00:00:10Z' },
      { kind: 'bot', key: 'b1', text: 'Here is the review.', at: '2026-01-01T00:00:11Z', streaming: false },
      { kind: 'result', key: 'r2', calls: [call('c2', '/drives/bot/Files/b.csv')], at: '2026-01-01T00:00:12Z' },
      { kind: 'bot', key: 'b2', text: 'Both are in Files.', at: '2026-01-01T00:00:13Z', streaming: false },
    ];
    const group = conversationRows(items).filter((row) => row.type === 'group')[1] as Extract<ReturnType<typeof conversationRows>[number], { type: 'group' }>;
    expect(group.items.map((item) => item.kind)).toEqual(['bot', 'bot', 'result']);
    const result = group.items[2] as Extract<ConversationItem, { kind: 'result' }>;
    expect(result.key).toBe('r1');
    expect(result.calls).toHaveLength(2);
  });
});

describe('tasks the Bot handed off', () => {
  const run = (id: string, created: string, extra: Record<string, unknown> = {}) =>
    ({
      run_id: id, bot_id: 'b', session_id: `s-${id}`, parent_session_id: 'chat-1', trigger: 'child', requested_by_user_id: null,
      space_id: null, title: 'Clone the site.', status: 'running', created_at: created, finished_at: null, ...extra,
    }) as never;
  const person = (key: string, at: string): ConversationItem => ({ kind: 'person', key, text: key, at, sender: null });
  const bot = (key: string, at: string): ConversationItem => ({ kind: 'bot', key, text: key, at, streaming: false });

  test('a task lands at the end of the reply that started it, before the next person message', () => {
    const items = [person('p1', '2026-01-01T10:00:00Z'), bot('b1', '2026-01-01T10:00:20Z'), person('p2', '2026-01-01T10:05:00Z')];
    const out = withTasks(items, [run('r1', '2026-01-01T10:00:15Z')], 'chat-1');
    expect(out.map((item) => item.key)).toEqual(['p1', 'b1', 'task:r1', 'p2']);
  });

  test('only child runs of this chat session count; a later task goes last', () => {
    const items = [person('p1', '2026-01-01T10:00:00Z')];
    const runs = [
      run('r1', '2026-01-01T10:01:00Z'),
      run('chat', '2026-01-01T09:00:00Z', { trigger: 'chat', parent_session_id: null }),
      run('other', '2026-01-01T10:02:00Z', { parent_session_id: 'chat-0' }),
    ];
    expect(withTasks(items, runs, 'chat-1').map((item) => item.key)).toEqual(['p1', 'task:r1']);
  });

  test('the title is the brief first sentence, without "requested by"', () => {
    expect(taskTitle('Recreate https://sutharjay.com as a faithful HTML clone requested by Jay. Inspect the live site.')).toBe(
      'Recreate https://sutharjay.com as a faithful HTML clone',
    );
    expect(taskTitle('Jay requests clone https://markokraemer.com in a Vite app, start port')).toBe(
      'Jay requests clone https://markokraemer.com in a Vite app, start port',
    );
  });
});

describe('what a finished task delivered', () => {
  const notice = (sessionId: string, result: string) =>
    `A background subagent you started has finished. This message is from the platform, not from the user.\ntask_id: ${sessionId}\nstatus: completed\n\n<kortix_system type="session-report" source="subagent">\n<session-report>\n<session-id>${sessionId}</session-id>\n<status>COMPLETE</status>\n<prompt>Clone portfolio into HTML</prompt>\n<result>\n<task_result>\n${result}\n</task_result>\n</result>\n</session-report>\n</kortix_system>`;

  test('a notice gives the task its short title and its drive files, the page first', () => {
    const reports = taskReports([
      message('n1', 'user', [
        text('t', notice('child-1', '- **HTML:** `/drives/bot/Files/clone.html`\n- shots: `/drives/bot/Files/desktop.png`\n- review `/drives/bot/Files/review.md` and `/workspace/copy.html`')),
      ]),
    ]);
    expect(reports.get('child-1')).toEqual({
      title: 'Clone portfolio into HTML',
      files: ['/drives/bot/Files/clone.html', '/drives/bot/Files/review.md', '/drives/bot/Files/desktop.png'],
      ports: [],
    });
  });

  test('a notice gives the ports of the apps the task left running, without the box daemon', () => {
    const reports = taskReports([
      message('n1', 'user', [
        text('t', notice('child-2', 'The clone runs in Vite on port 4174 (http://localhost:4174/). Also at 127.0.0.1:4174. Daemon: localhost:8000. Source in /drives/bot/Files/clone')),
      ]),
    ]);
    expect(reports.get('child-2')?.ports).toEqual([4174]);
  });

  test('a task card carries its report', () => {
    const run = {
      run_id: 'r1', bot_id: 'b', session_id: 'child-1', parent_session_id: 'chat-1', trigger: 'child', requested_by_user_id: null,
      space_id: null, title: 'Clone the site.', status: 'done', created_at: '2026-01-01T10:00:00Z', finished_at: '2026-01-01T10:04:00Z',
    } as never;
    const [task] = withTasks([], [run], 'chat-1', new Map([['child-1', { title: 'Clone portfolio into HTML', files: ['/drives/bot/Files/clone.html'], ports: [] }]]));
    expect(task).toMatchObject({ kind: 'task', report: { title: 'Clone portfolio into HTML' } });
  });
});
