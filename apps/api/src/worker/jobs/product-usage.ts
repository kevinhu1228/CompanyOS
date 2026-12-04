import { runUsageDailyTick } from '../../analytics/usage-daily';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';
import { productAnalyticsEnabled } from '../../shared/product-analytics';

const IDLE_MS = 60 * 60_000;
const BACKLOG_MS = 5_000;
const RETRY_MS = 15 * 60_000;

// Leader only, serial: once a UTC day has closed, send its per-workspace usage
// summaries to PostHog (analytics/usage-daily.ts). Hourly once caught up; one
// day every 5 s while the first run backfills 30 days.
const worker = leaderTimer(async () => {
  try {
    const more = await runWorkerTick('product-usage-daily', () => runUsageDailyTick());
    return more ? BACKLOG_MS : IDLE_MS;
  } catch (err) {
    logger.error('[product usage] tick failed', { error: String(err) });
    return RETRY_MS;
  }
}, { name: 'product-usage-daily', firstDelayMs: 5 * 60_000 });

/** Runs only where product analytics reports (POSTHOG_PROJECT_KEY: Kortix cloud prod). */
export function startProductUsageWorker(): void {
  if (!productAnalyticsEnabled()) return;
  worker.start();
}

export const stopProductUsageWorker = worker.stop;
