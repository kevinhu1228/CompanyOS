export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor<T>(
  read: () => Promise<T> | T,
  opts: {
    until: (value: T) => boolean;
    timeoutMs: number;
    intervalMs: number;
    description?: string;
    retryOnError?: (error: unknown) => boolean;
  },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  let last!: T;
  let lastRetryableError: unknown;

  while (true) {
    try {
      last = await read();
      lastRetryableError = undefined;
      if (opts.until(last)) return last;
    } catch (error) {
      if (!opts.retryOnError?.(error)) throw error;
      lastRetryableError = error;
    }
    if (Date.now() >= deadline) {
      const detail =
        lastRetryableError instanceof Error
          ? `; last retryable error: ${lastRetryableError.message}`
          : '';
      throw new Error(`Timed out waiting for ${opts.description ?? 'condition'}${detail}`);
    }
    await sleep(opts.intervalMs);
  }
}

/**
 * Each API process caches a refused oversight check for up to 15 s, and a
 * policy flip clears only the process that served it. Poll until 12 reads in
 * a row answer `status`, so every process behind the load balancer agrees.
 */
export async function waitForStatus(read: () => Promise<{ statusCode: number }>, status: number): Promise<void> {
  const deadline = Date.now() + 45_000;
  let streak = 0;
  let last = 0;
  while (streak < 12) {
    if (Date.now() > deadline) throw new Error(`did not answer ${status} 12 times in a row within 45 s (last ${last})`);
    last = (await read()).statusCode;
    streak = last === status ? streak + 1 : 0;
    if (streak < 12) await new Promise((resolve) => setTimeout(resolve, last === status ? 250 : 1_000));
  }
}
