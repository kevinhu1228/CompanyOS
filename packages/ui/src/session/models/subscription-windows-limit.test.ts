import { expect, test } from 'bun:test';
import { usageLimitHold } from './subscription-windows';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const usage = (windows: Array<{ id: string; used_percent: number; resets_at: string | null }>) => ({
  windows: windows.map((window) => ({ window_minutes: null, ...window })),
  limited: false, observed_at: at(0), source: 'response' as const,
});

test('a login is held while a plan window is at or above its limit, until the last such window resets', () => {
  const both = usage([{ id: 'five_hour', used_percent: 85, resets_at: at(2) }, { id: 'weekly', used_percent: 90, resets_at: at(50) }]);
  expect(usageLimitHold(both, 80, NOW)).toEqual({ held: true, until: at(50) });
  expect(usageLimitHold(both, 86, NOW)).toEqual({ held: true, until: at(50) });
  expect(usageLimitHold(both, 91, NOW)).toEqual({ held: false, until: null });
});

test('no limit, no usage, a reset window or a model window never holds the login', () => {
  const full = usage([{ id: 'weekly', used_percent: 99, resets_at: at(5) }]);
  expect(usageLimitHold(full, null, NOW).held).toBe(false);
  expect(usageLimitHold(null, 50, NOW).held).toBe(false);
  expect(usageLimitHold(usage([{ id: 'weekly', used_percent: 99, resets_at: at(-1) }]), 50, NOW).held).toBe(false);
  expect(usageLimitHold(usage([{ id: 'seven_day_opus', used_percent: 99, resets_at: at(5) }]), 50, NOW).held).toBe(false);
});

test('a window at the limit with no reset time holds the login with no known end', () => {
  expect(usageLimitHold(usage([{ id: 'weekly', used_percent: 70, resets_at: null }]), 60, NOW)).toEqual({ held: true, until: null });
});
