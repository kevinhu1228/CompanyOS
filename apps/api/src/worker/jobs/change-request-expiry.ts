import { logger } from '../../lib/logger';
import { runChangeRequestExpiryTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 10 * 60_000;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts). Fires
// once on start: requests that expired during downtime close at once. Each
// tick closes at most 100 (projects/change-request-expiry.ts); the next tick
// continues.
const sweeper = leaderTimer(async () => {
  try {
    await runWorkerTick('change-request-expiry', () => runChangeRequestExpiryTick());
  } catch (err) {
    logger.error('[cr-expiry] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startChangeRequestExpirySweeper = sweeper.start;
export const stopChangeRequestExpirySweeper = sweeper.stop;
