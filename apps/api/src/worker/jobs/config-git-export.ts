import { logger } from '../../lib/logger';
import { runConfigGitExportTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Every 20 s: each config volume version becomes one git commit
 * (projects/config-git-export/export.ts). At most 10 projects per tick, 20
 * versions each; what was exported and every retry time live in git and the
 * database, never in leader memory.
 */
const TICK_MS = 20_000;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts). The
// interval is fixed: the tick never shortens it, whatever is pending.
const exporter = leaderTimer(
  async () => {
    try {
      await runWorkerTick('config-git-export', () => runConfigGitExportTick());
    } catch (err) {
      logger.error('[config-git-export] tick failed', { error: err instanceof Error ? err.name : typeof err });
    }
    return TICK_MS;
  },
  { name: 'config-git-export' },
);

export const startConfigGitExport = exporter.start;
export const stopConfigGitExport = exporter.stop;
