/**
 * Backpressure for the live tail (GET …/events/stream): write only while the
 * client reads. `desiredSize` is the stream controller's room in bytes; at or
 * below 0 the client's queue is full.
 */

/**
 * Wait while the client's queue is full. True when there is room again; false
 * when the client read nothing for `stallMs` (the tail then closes it, and the
 * client resumes from its last `id:` with `after`) or the tail closed.
 */
export async function waitForRoom(input: {
  desiredSize: () => number | null;
  closed: () => boolean;
  stallMs: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<boolean> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const since = now();
  while (!input.closed() && (input.desiredSize() ?? 1) <= 0) {
    if (now() - since >= input.stallMs) return false;
    await sleep(input.pollMs ?? 250);
  }
  return !input.closed();
}
