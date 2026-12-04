/**
 * The volume build slots (`withVolumeBuildSlot`, Config Volume Plan P3.6), in
 * memory: at most `builds` at once, one build per project, and a free slot
 * goes to the waiting project served least recently. No database, no provider.
 */
import { describe, expect, test } from 'bun:test';
import { __setVolumeBuildBoundsForTests, withVolumeBuildSlot } from './volume-release';

describe('volume build slots', () => {
  test('one build per project at a time, and a free slot goes to the project served least recently', async () => {
    const started: string[] = [];
    const held = new Map<string, () => void>();
    const run = (projectId: string, label: string) =>
      withVolumeBuildSlot(projectId, () => {
        started.push(label);
        return new Promise<void>((resolve) => held.set(label, resolve));
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // Two slots: a second build of A waits although a slot is free; B starts at once.
      const runs = [run('fair-a', 'A1'), run('fair-a', 'A2')];
      await settle();
      expect(started).toEqual(['A1']);
      runs.push(run('fair-b', 'B1'));
      await settle();
      expect(started).toEqual(['A1', 'B1']);
      held.get('B1')!();
      held.get('A1')!();
      await settle();
      expect(started).toEqual(['A1', 'B1', 'A2']);
      held.get('A2')!();
      await Promise.all(runs);

      // One slot, A running, A then C waiting: C (never served) goes before A's second build.
      __setVolumeBuildBoundsForTests({ builds: 1 });
      started.length = 0;
      const one = [run('fair-a', 'A3'), run('fair-a', 'A4'), run('fair-c', 'C1')];
      await settle();
      expect(started).toEqual(['A3']);
      held.get('A3')!();
      await settle();
      expect(started).toEqual(['A3', 'C1']);
      held.get('C1')!();
      await settle();
      expect(started).toEqual(['A3', 'C1', 'A4']);
      held.get('A4')!();
      await Promise.all(one);
    } finally {
      for (const release of held.values()) release();
      __setVolumeBuildBoundsForTests();
    }
  });

  test('with 2 slots, project P running, P second build and R waiting: a freed slot starts R, not P', async () => {
    const started: string[] = [];
    const held = new Map<string, () => void>();
    const run = (projectId: string, label: string) =>
      withVolumeBuildSlot(projectId, () => {
        started.push(label);
        return new Promise<void>((resolve) => held.set(label, resolve));
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // P was served before R: by the fair share alone, P's next build would go first.
      const runs = [run('pump-p', 'P1'), run('pump-r', 'R0')];
      await settle();
      held.get('R0')!();
      await settle();
      runs.push(run('pump-q', 'Q1'));
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1']);
      runs.push(run('pump-p', 'P2'), run('pump-r', 'R1'));
      await settle();
      held.get('Q1')!();
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1', 'R1']);
      held.get('P1')!();
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1', 'R1', 'P2']);
      held.get('R1')!();
      held.get('P2')!();
      await Promise.all(runs);
    } finally {
      for (const release of held.values()) release();
    }
  });
});
