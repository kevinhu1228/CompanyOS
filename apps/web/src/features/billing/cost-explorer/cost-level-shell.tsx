'use client';

import { cn } from '@kortix/ui';

import type { CostSummary } from '@kortix/sdk';
import { useTranslations } from '@/i18n/use-translations';

import type { CostRange } from '@kortix/ui/date-range-picker';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription} from '@kortix/ui/alert';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';

import { CostBreakdown } from './cost-breakdown';
import { CostRangeTabs } from './cost-range-tabs';
import { CostSpendCard } from './cost-spend-card';
import type { CostSummaryTile } from './cost-summary-tiles';

export interface CostLevelShellProps {
  range: CostRange;
  onRangeChange: (next: CostRange) => void;
  summary: CostSummary | undefined;
  isSummaryLoading: boolean;
  /** Renders the destructive error banner whenever set, independent of
   *  `isSummaryLoading`. The caller decides when it goes away. */
  summaryError: Error | null;
  /** Kept for callers that still pass it; the spend card has no tile row. */
  extraTiles?: CostSummaryTile[];
  /** Defaults to shown — pass `false` to hide (e.g. a single-session scope,
   *  where a day-bucketed spend chart has nothing meaningful to show). */
  showChart?: boolean;
  /** The list's own controls (owner filter, export), on the list's heading. */
  controls?: React.ReactNode;
  /** The heading over `children`: `Workspaces`, `Sessions`. */
  listTitle?: React.ReactNode;
  /** The page's filters (workspace, member), on the right of the period tabs. */
  filters?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * The one shell shared by all three cost explorer levels — project, sessions,
 * session. Each level answers the same question ("what did this cost over
 * this window, and what is inside it") at a different scope, so the shell
 * never branches on which level it is in: the period tabs, the spend card,
 * the breakdown by kind and model, then the level's own list in `children`.
 */
/**
 * The Usage lists as `<Table>`: no header fill, no rules between rows, the
 * header in small muted text like the Breakdown list, and a rounded hover.
 * The cells carry the corners, since a table row cannot. With the wrapper's
 * `sm:-mx-4`, the first column starts on the page's text edge.
 */
export const COST_TABLE_CLASS = cn(
  '[&_td]:px-4 [&_th]:px-4 [&_th]:h-9 [&_th]:text-xs [&_th]:font-normal [&_th]:text-muted-foreground',
  '[&_thead]:bg-transparent [&_tr]:border-0 [&_tfoot]:border-0 [&_tfoot]:bg-transparent',
  '[&_tbody_td:first-child]:rounded-l-md [&_tbody_td:last-child]:rounded-r-md',
  '[&_tfoot_td:first-child]:rounded-l-md [&_tfoot_td:last-child]:rounded-r-md',
);

export function CostLevelShell({
  range,
  onRangeChange,
  summary,
  isSummaryLoading,
  summaryError,
  showChart,
  controls,
  listTitle,
  filters,
  children,
}: CostLevelShellProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCosts = useTranslations('billing.costs');
  return (
    <div className="space-y-10">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CostRangeTabs value={range} onChange={onRangeChange} />
          {filters ? <div className="flex items-center gap-1">{filters}</div> : null}
        </div>

        {summaryError ? (
          <BannerAlert variant="destructive" ><BannerAlertTitle>{tI18nComplete.raw('textbb53fb4d70fa')}</BannerAlertTitle><BannerAlertDescription>
            {summaryError.message}
          </BannerAlertDescription></BannerAlert>
        ) : null}

        <CostSpendCard
          summary={summary}
          isLoading={isSummaryLoading}
          range={range}
          showChart={showChart !== false}
        />
      </div>

      {summary && summary.totals.total_cost > 0 ? (
        <section className="space-y-3">
          <SettingsSubsectionHeader title={tCosts('breakdown')} />
          <CostBreakdown summary={summary} />
        </section>
      ) : null}

      <section className="space-y-3">
        {listTitle != null || controls != null ? (
          <SettingsSubsectionHeader
            title={listTitle ?? ''}
            action={controls != null ? <div className="flex items-center gap-2">{controls}</div> : undefined}
          />
        ) : null}
        {children}
      </section>
    </div>
  );
}
