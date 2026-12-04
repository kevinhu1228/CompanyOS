import { describe, expect, test } from 'bun:test';
import { outputTail, parseDurationMs } from './events.ts';

describe('kortix events watch helpers', () => {
  test('a duration is a whole number and one unit', () => {
    expect(parseDurationMs('90s')).toBe(90_000);
    expect(parseDurationMs('5m')).toBe(300_000);
    expect(parseDurationMs('2h')).toBe(7_200_000);
    expect(parseDurationMs('1d')).toBe(86_400_000);
    expect(parseDurationMs('250ms')).toBe(250);
    for (const bad of ['', '5', 'm5', '1.5h', '5 m', '-1m']) expect(parseDurationMs(bad)).toBeNull();
  });

  test('a command output keeps its last 8000 characters', () => {
    expect(outputTail('short')).toBe('short');
    const long = `${'a'.repeat(9_000)}END`;
    expect(outputTail(long)).toHaveLength(8_000);
    expect(outputTail(long).endsWith('END')).toBe(true);
  });
});
