'use client';

import { useState } from 'react';

import type { CostSummary } from '@kortix/sdk';
import type { CostRange } from '@kortix/ui/date-range-picker';
import { formatSessionCostCredits } from '@kortix/ui/internal/billing/session-cost-format';
import { Skeleton } from '@kortix/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';

import { useLocale, useTranslations } from '@/i18n/use-translations';

import { CostChart, type CostChartBar, type CostChartRow } from './cost-chart';
import { formatPeriodDelta } from './cost-summary-tiles';
import { COST_TYPE_COLOR } from './cost-type-color';

/** `Nov 5 – Dec 4`: the window's real days, not the preset's name. The year
 *  shows only when the window does not end in the current year. */
export function formatSpendWindow(range: CostRange, locale: string, now = new Date()): string {
  const from = new Date(range.from);
  const to = new Date(range.to);
  const withYear = to.getUTCFullYear() !== now.getUTCFullYear();
  const day = (date: Date, year: boolean) =>
    date.toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      year: year ? 'numeric' : undefined,
      timeZone: 'UTC',
    });
  return `${day(from, false)} – ${day(to, withYear)}`;
}

/** The colours of the named models, most expensive first. Red stays out: it
 *  reads as an error. Every model after these shares the muted "Other" bar. */
const MODEL_COLORS = [
  'var(--kortix-blue)',
  'var(--kortix-orange)',
  'var(--kortix-purple)',
  'var(--kortix-green)',
  'var(--kortix-yellow)',
] as const;

const OTHER_KEY = 'other';

/**
 * A stacked chart by entry (a model, a member): one bar series per entry in
 * the order given (most expensive first), the sixth entry on in one "Other"
 * series. Every day of the window is a row, so a quiet day is a gap on the
 * axis, not a missing day.
 */
function buildStackedChart(
  series: CostSummary['series'],
  entries: { id: string; label: string }[],
  points: { day: string; id: string; cost: number }[],
  otherLabel: string,
): { rows: CostChartRow[]; bars: CostChartBar[] } {
  const keyOf = new Map<string, string>();
  const bars: CostChartBar[] = [];
  entries.forEach((entry, index) => {
    if (index < MODEL_COLORS.length) {
      const key = `s${index}`;
      keyOf.set(entry.id, key);
      bars.push({ key, label: entry.label, color: MODEL_COLORS[index] });
    } else {
      keyOf.set(entry.id, OTHER_KEY);
    }
  });
  if (entries.length > MODEL_COLORS.length) {
    bars.push({ key: OTHER_KEY, label: otherLabel, color: 'var(--muted-foreground)' });
  }

  const rows = new Map<string, CostChartRow>();
  for (const point of series) {
    const row: CostChartRow = { day: point.day };
    for (const bar of bars) row[bar.key] = 0;
    rows.set(point.day, row);
  }
  for (const point of points) {
    const row = rows.get(point.day);
    const key = keyOf.get(point.id);
    if (!row || !key) continue;
    row[key] = Number(row[key] ?? 0) + point.cost;
  }
  return { rows: [...rows.values()], bars };
}

const modelId = (provider: string, model: string) => `${provider}\u0000${model}`;

/** The by-model chart: LLM spend per model per day. */
export function buildModelChart(
  summary: Pick<CostSummary, 'series' | 'models' | 'model_series'>,
  otherLabel: string,
): { rows: CostChartRow[]; bars: CostChartBar[] } {
  return buildStackedChart(
    summary.series,
    summary.models.map((row) => ({ id: modelId(row.provider, row.model), label: row.model })),
    (summary.model_series ?? []).map((point) => ({
      day: point.day,
      id: modelId(point.provider, point.model),
      cost: point.cost,
    })),
    otherLabel,
  );
}

/** The by-member chart: LLM and compute spend per person per day. Spend no
 *  person started reads as `unattributedLabel`. */
export function buildMemberChart(
  summary: Pick<CostSummary, 'series' | 'members' | 'member_series'>,
  labels: { other: string; unattributed: string },
): { rows: CostChartRow[]; bars: CostChartBar[] } {
  return buildStackedChart(
    summary.series,
    (summary.members ?? []).map((row) => ({
      id: row.user_id ?? '',
      label: row.user_id ? (row.name ?? row.user_id) : labels.unattributed,
    })),
    (summary.member_series ?? []).map((point) => ({
      day: point.day,
      id: point.user_id ?? '',
      cost: point.cost,
    })),
    labels.other,
  );
}

type ChartView = 'total' | 'models' | 'members';

/**
 * The page's answer in one panel: the window's total, the window it covers,
 * and the change against the window before, over the daily spend chart. The
 * chart reads by cost type (Total), by model (Models) or by person
 * (Members). A cost delta stays
 * ink: spending less is not good or bad.
 *
 * The panel hangs out by its own padding (`sm:-mx-4`, `px-4`), so the total
 * starts on the same edge as the period tabs and the section headings.
 */
export function CostSpendCard({
  summary,
  isLoading,
  range,
  showChart = true,
}: {
  summary: CostSummary | undefined;
  isLoading: boolean;
  range: CostRange;
  showChart?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCredits = useTranslations('settings.credits');
  const tCosts = useTranslations('billing.costs');
  const locale = useLocale();
  const [view, setView] = useState<ChartView>('total');

  if (isLoading || !summary) {
    return (
      <div
        className="bg-popover space-y-5 rounded-lg border px-4 py-4 sm:-mx-4"
        aria-label={tI18nComplete.raw('textb400f4160d8e')}
      >
        <Skeleton className="h-7 w-56" />
        {showChart ? <Skeleton className="h-[220px] w-full rounded-md" /> : null}
      </div>
    );
  }

  const total = summary.totals.total_cost;
  const delta = formatPeriodDelta(total, summary.previous.total_cost);
  const drawsChart = showChart && summary.series.length >= 2;
  const hasModels = (summary.model_series?.length ?? 0) > 0;
  const hasMembers = (summary.member_series?.length ?? 0) > 0;
  const activeView: ChartView =
    (view === 'models' && hasModels) || (view === 'members' && hasMembers) ? view : 'total';

  const typeBars: CostChartBar[] = [
    { key: 'compute_cost', label: tI18nComplete.raw('textcedc516df056'), color: COST_TYPE_COLOR.compute_cost },
    { key: 'llm_cost', label: 'LLM', color: COST_TYPE_COLOR.llm_cost },
    { key: 'storage_cost', label: tCredits('storage'), color: COST_TYPE_COLOR.storage_cost },
  ];
  const typeTotals: Record<string, number> = {
    compute_cost: summary.totals.compute_cost,
    llm_cost: summary.totals.llm_cost,
    storage_cost: summary.totals.storage_cost ?? 0,
  };
  const otherLabel = tI18nComplete.raw('textf97e9da0e3b8');
  const stacked =
    activeView === 'models'
      ? buildModelChart(summary, otherLabel)
      : activeView === 'members'
        ? buildMemberChart(summary, { other: otherLabel, unattributed: tCosts('unattributed') })
        : null;
  const legend = stacked ? stacked.bars : typeBars.filter((bar) => typeTotals[bar.key]! > 0);

  return (
    <div className="bg-popover space-y-4 rounded-lg border px-4 py-4 sm:-mx-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-foreground text-2xl font-medium tracking-tight tabular-nums">
            {formatSessionCostCredits(total, locale)}
          </span>
          <span className="text-muted-foreground text-sm">
            {tCredits('unit', { count: total * 100 })}, {formatSpendWindow(range, locale)}
          </span>
          {delta ? (
            <span
              className="text-muted-foreground text-xs tabular-nums"
              aria-label={tI18nComplete('textaf82ae6a8d73', { value0: delta.label })}
            >
              {delta.label}
            </span>
          ) : null}
        </p>
        {drawsChart && (hasModels || hasMembers) ? (
          <Tabs value={activeView} onValueChange={(next) => setView(next as ChartView)}>
            <TabsList type="secondary" size="xs" aria-label={tCosts('chartView')}>
              <TabsTrigger value="total">{tI18nComplete.raw('textc9b3c38247f7')}</TabsTrigger>
              {hasModels ? (
                <TabsTrigger value="models">{tI18nComplete.raw('textd17d2d78d76e')}</TabsTrigger>
              ) : null}
              {hasMembers ? (
                <TabsTrigger value="members">{tI18nComplete.raw('text1044a4c056d0')}</TabsTrigger>
              ) : null}
            </TabsList>
          </Tabs>
        ) : null}
      </div>

      {drawsChart ? (
        <>
          <CostChart
            series={stacked ? stacked.rows : summary.series}
            bars={stacked ? stacked.bars : typeBars}
            isLoading={false}
          />
          {legend.length > 0 ? (
            <ul className="flex flex-wrap items-center gap-x-5 gap-y-2">
              {legend.map((item) => (
                <li
                  key={item.key}
                  className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
                >
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-xs"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="truncate">{item.label}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
