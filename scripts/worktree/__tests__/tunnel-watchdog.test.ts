import { describe, expect, test } from 'bun:test';
import { TUNNEL_FAILURE_GAP_MS, TUNNEL_GRACE_MS, tunnelDeadReason, tunnelInGrace } from '../lib';

const MINTED = 1_000_000;
const old = MINTED + TUNNEL_GRACE_MS; // first instant the watchdog may probe

describe('tunnel watchdog verdict', () => {
  test('a tunnel younger than the grace is never dead, however many probes failed', () => {
    const now = MINTED + TUNNEL_GRACE_MS - 1;
    expect(tunnelInGrace(now, MINTED)).toBe(true);
    expect(tunnelDeadReason({ nowMs: now, mintedAtMs: MINTED, procExited: false, failuresMs: [MINTED + 10, MINTED + 70, MINTED + 130] })).toBeNull();
  });

  test('one failed probe is not dead', () => {
    expect(tunnelDeadReason({ nowMs: old + 30_000, mintedAtMs: MINTED, procExited: false, failuresMs: [old + 30_000] })).toBeNull();
  });

  test('two failed probes less than 60 s apart are not dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS - 1];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBeNull();
  });

  test('two failed probes 60 s apart are dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBe('no health');
  });

  test('failures recorded inside the grace do not count toward the two', () => {
    const f = [MINTED + 10_000, old + 1_000];
    expect(tunnelDeadReason({ nowMs: old + 1_000, mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBeNull();
  });

  test('an exited cloudflared is dead at any age', () => {
    expect(tunnelDeadReason({ nowMs: MINTED + 5_000, mintedAtMs: MINTED, procExited: true, failuresMs: [] })).toBe('cloudflared exited');
  });
});
