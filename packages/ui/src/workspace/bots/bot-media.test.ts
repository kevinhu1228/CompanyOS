import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type BotInboxItem, type SessionLogBlock, type SessionLogMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { botMediaItems, shownResultDetail, shownResults } from './bot-media';

function assistant(id: string, completedAt: string, blocks: SessionLogBlock[]): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR, message_id: id, thread_id: 'synthetic', seq: 1,
    role: 'assistant', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null,
    finish: null, error: null, created_at: completedAt, completed_at: completedAt,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' }, blocks,
  };
}

function show(id: string, input: Record<string, unknown>, status: 'complete' | 'error' = 'complete'): SessionLogBlock {
  return {
    type: 'tool_call', id, call_id: id, name: 'show', kind: 'show', input, status,
    result: { content: [{ type: 'text', text: 'shown' }], is_error: status === 'error' },
  };
}

function inbox(id: string, link: string | null, createdAt: string): BotInboxItem {
  return {
    item_id: id, bot_id: 'bot-1', kind: 'review', title: `Review ${id}`, body: '', options: [], recommended: null,
    link, session_id: 'session-1', for_user_id: null, space_id: null, status: 'open', answer: null,
    answered_by_user_id: null, created_at: createdAt, resolved_at: null,
  };
}

describe('botMediaItems', () => {
  test('lists shown files and links, newest first, one row per target', () => {
    const items = botMediaItems(
      [
        assistant('m1', '2026-01-01T10:00:00Z', [
          show('c1', { type: 'file', path: '/workspace/report.pdf' }),
          show('c2', { items: [{ type: 'image', path: '/workspace/chart.png', title: 'Chart' }, { type: 'url', url: 'https://example.com/doc' }] }),
        ]),
        assistant('m2', '2026-01-02T10:00:00Z', [show('c3', { type: 'file', path: '/workspace/report.pdf' })]),
      ],
      [],
    );
    expect(items.map((item) => [item.kind, item.name, item.at])).toEqual([
      ['file', 'report.pdf', '2026-01-02T10:00:00Z'],
      ['file', 'Chart', '2026-01-01T10:00:00Z'],
      ['link', 'example.com/doc', '2026-01-01T10:00:00Z'],
    ]);
  });

  test('leaves out failed calls, inline content and sandbox ports', () => {
    const items = botMediaItems(
      [
        assistant('m1', '2026-01-01T10:00:00Z', [
          show('c1', { type: 'file', path: '/workspace/failed.txt' }, 'error'),
          show('c2', { type: 'markdown', content: '# Notes' }),
          show('c3', { type: 'url', url: 'http://localhost:3000' }),
        ]),
      ],
      [],
    );
    expect(items).toEqual([]);
  });

  test('adds the results inbox items point at', () => {
    const items = botMediaItems(
      [],
      [
        inbox('i1', 'https://github.com/example/repo/pull/7', '2026-01-03T10:00:00Z'),
        inbox('i2', '/workspace/plan.md', '2026-01-02T10:00:00Z'),
        inbox('i3', null, '2026-01-04T10:00:00Z'),
      ],
    );
    expect(items.map((item) => [item.kind, item.name])).toEqual([
      ['link', 'Review i1'],
      ['file', 'plan.md'],
    ]);
  });
});

describe('a run of show calls as chat result cards', () => {
  const at = '2026-12-03T10:00:00.000Z';
  test('a file becomes one card with its title, path and a short kind line', () => {
    const [item, ...rest] = shownResults(
      [show('s1', { type: 'file', title: 'Landing page review', path: '/drives/bot/Files/landing-review.md' }) as never],
      at,
    );
    expect(rest).toHaveLength(0);
    expect(item).toMatchObject({ kind: 'file', name: 'Landing page review', path: '/drives/bot/Files/landing-review.md' });
    expect(shownResultDetail(item!)).toBe('Markdown · landing-review.md');
  });

  test('inline content has nothing to open: no card, the show viewer keeps it', () => {
    expect(shownResults([show('s1', { type: 'markdown', content: '# Notes' }) as never], at)).toEqual([]);
  });

  test('a link shows its host; the same file shown twice is one card', () => {
    const items = shownResults(
      [
        show('s1', { type: 'url', title: 'Pricing', url: 'https://example.com/pricing' }) as never,
        show('s2', { type: 'file', path: '/drives/bot/Files/a.csv' }) as never,
        show('s3', { type: 'file', path: '/drives/bot/Files/a.csv' }) as never,
      ],
      at,
    );
    expect(items.map((item) => item.kind)).toEqual(['link', 'file']);
    expect(shownResultDetail(items[0]!)).toBe('example.com');
    expect(shownResultDetail(items[1]!)).toBe('CSV');
  });
});
