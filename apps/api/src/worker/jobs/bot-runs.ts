import { logger } from '../../lib/logger';
import { sweepStaleBotRuns } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Every 10 minutes: settle Bot runs whose session ended without a subagent
 * notice (`projects/lib/bots/runs.ts`). One statement, at most 500 rows a tick.
 */
const TICK_MS = 10 * 60_000;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts).
const job = leaderTimer(async () => {
  try {
    await runWorkerTick('bot-runs', async () => {
      const result = await sweepStaleBotRuns();
      if (result.settled > 0) logger.info('[bot-runs] settled stale runs', { ...result });
      return result.settled;
    });
  } catch (err) {
    logger.error('[bot-runs] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startBotRunsJob = job.start;
export const stopBotRunsJob = job.stop;
