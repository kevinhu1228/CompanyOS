import { describe, expect, test } from 'bun:test';
import { botSessionCreateMarks } from './keys';

const BOT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

describe('only the platform marks a session as a Bot session', () => {
  test('a client body that names a Bot loses `bot_id` and `source: bot`; its other keys stay', () => {
    const marked = botSessionCreateMarks({ body: { metadata: { source: 'bot', bot_id: OTHER, kind: 'x' }, name: 'n' }, metadata: { source: 'ui' } });
    expect(marked.body).toEqual({ metadata: { kind: 'x' }, name: 'n' });
    expect(marked.metadata).toEqual({ source: 'ui' });
    expect(marked.botChatId).toBeNull();
  });

  test('caller metadata without the platform flag loses `bot_id` and `source: bot`', () => {
    const marked = botSessionCreateMarks({ body: {}, metadata: { source: 'bot', bot_id: OTHER, name: 'Ops' } });
    expect(marked.metadata).toEqual({ name: 'Ops' });
    expect(marked.botChatId).toBeNull();
  });

  test('another source keeps its value; only `bot` is reserved', () => {
    expect(botSessionCreateMarks({ body: { metadata: { source: 'cli' } }, metadata: { source: 'ui' } })).toEqual({
      body: { metadata: { source: 'cli' } },
      metadata: { source: 'ui' },
      botChatId: null,
    });
  });

  test('the Bot chat create (`botChatId`) gets source `bot` and its own Bot id, whatever the metadata said', () => {
    const marked = botSessionCreateMarks({ body: { metadata: { bot_id: OTHER } }, metadata: { source: 'bot', bot_id: OTHER, name: 'Ops' }, botChatId: BOT });
    expect(marked.metadata).toEqual({ source: 'bot', bot_id: BOT, name: 'Ops' });
    expect(marked.body).toEqual({ metadata: {} });
    expect(marked.botChatId).toBe(BOT);
  });

  test('nothing to strip: the same objects come back', () => {
    const body = { metadata: { kind: 'x' } };
    const metadata = { source: 'ui' };
    const marked = botSessionCreateMarks({ body, metadata });
    expect(marked.body).toBe(body);
    expect(marked.metadata).toBe(metadata);
  });
});
