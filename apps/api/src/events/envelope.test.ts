import { describe, expect, test } from 'bun:test';
import {
  EVENT_DATA_MAX_BYTES,
  boundEventData,
  checkCustomEventType,
  checkEventType,
  globMatches,
  globToLike,
} from './envelope';

describe('event types', () => {
  test('a type is lower case, dot-separated, at least two segments', () => {
    for (const ok of ['slack.message.received', 'sales.lead.qualified', 'a.b', 'build_v2.run-1.done']) expect(checkEventType(ok).ok).toBe(true);
    for (const bad of ['', 'single', 'Upper.case', 'has space.x', '.leading', 'trailing.', 'a..b', 'x'.repeat(201) + '.y']) {
      expect(checkEventType(bad).ok).toBe(false);
    }
  });

  test('a custom type may not claim a domain Kortix emits', () => {
    expect(checkCustomEventType('sales.lead.qualified').ok).toBe(true);
    expect(checkCustomEventType('monitor.price.changed').ok).toBe(true);
    for (const reserved of ['email.message.received', 'session.turn.completed', 'slack.message.received', 'app.shop.order', 'kortix.anything']) {
      const result = checkCustomEventType(reserved);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('reserved');
    }
  });
});

describe('globs over types, sources and subjects', () => {
  test('`*` matches any run of characters, dots included', () => {
    expect(globMatches('*', 'anything.at.all')).toBe(true);
    expect(globMatches('slack.*', 'slack.message.received')).toBe(true);
    expect(globMatches('slack.*', 'teams.message.received')).toBe(false);
    expect(globMatches('*.message.received', 'email.message.received')).toBe(true);
    expect(globMatches('*.message.received', 'email.message.sent')).toBe(false);
    expect(globMatches('app:*', 'app:shop')).toBe(true);
    expect(globMatches('a*b*c', 'axxbyyc')).toBe(true);
    expect(globMatches('a*b*c', 'axxcyyb')).toBe(false);
    expect(globMatches('exact.type', 'exact.type')).toBe(true);
    expect(globMatches('exact.type', 'exact.type.more')).toBe(false);
    // The suffix may not overlap the prefix.
    expect(globMatches('ab*ba', 'aba')).toBe(false);
  });

  test('a glob becomes a LIKE pattern with `%` and `_` escaped', () => {
    expect(globToLike('slack.*')).toBe('slack.%');
    expect(globToLike('a_b%c*')).toBe('a\\_b\\%c%');
  });
});

describe('event data size', () => {
  test('data up to the limit is stored as is; a larger body keeps its size and a preview', () => {
    const small = { text: 'hi' };
    expect(boundEventData(small)).toBe(small);
    expect(boundEventData(null)).toEqual({});
    const big = { text: 'x'.repeat(EVENT_DATA_MAX_BYTES + 10) };
    const bounded = boundEventData(big);
    expect(bounded._truncated).toBe(true);
    expect(bounded._bytes).toBeGreaterThan(EVENT_DATA_MAX_BYTES);
    expect(String(bounded._preview).length).toBe(4096);
  });
});
