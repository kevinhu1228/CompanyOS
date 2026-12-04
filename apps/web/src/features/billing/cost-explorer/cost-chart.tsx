'use client';

import { useLocale, useTranslations } from '@/i18n/use-translations';
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';

import type { CostSeriesPoint } from '@kortix/sdk';

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@kortix/ui/chart';
import { Skeleton } from '@kortix/ui/skeleton';
import { useLocalizedUiCatalog } from '@kortix/ui/i18n';

import { formatSessionCostCredits } from '@kortix/ui/internal/billing/session-cost-format';

import { COST_TYPE_COLOR } from './cost-type-color';

// The cost-type labels; storage comes from the app catalog (settings.credits).
const chartConfig = {
  compute_cost: { label: 'Compute', color: COST_TYPE_COLOR.compute_cost },
  llm_cost: { label: 'LLM', color: COST_TYPE_COLOR.llm_cost },
} satisfies ChartConfig;

function formatDay(value: string, locale = 'en-US'): string {
  const date = new Date(`${value}T00:00:00Z`);
  return date.toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** A Y-axis tick, in credits, from a USD value. Compact from 10,000 credits
 *  up (`12K`): the axis is 48px wide and a grouped five-digit tick clips. */
export function formatAxisCredits(usd: number, locale = 'en-US'): string {
  const credits = usd * 100;
  if (Math.abs(credits) >= 10_000) {
    return credits.toLocaleString(locale, { notation: 'compact', maximumFractionDigits: 1 });
  }
  return formatSessionCostCredits(usd, locale);
}

/** One stacked bar series: the data key, its legend label and its colour. */
export interface CostChartBar {
  key: string;
  label: string;
  color: string;
}

/** A day of the by-model chart: `day` plus one cost per bar key. */
export type CostChartRow = { day: string } & Record<string, number | string>;

export interface CostChartProps {
  series: CostSeriesPoint[] | CostChartRow[];
  isLoading: boolean;
  /** The stacked bars, bottom first. Defaults to the cost types. */
  bars?: CostChartBar[];
}

export function CostChart({ series, isLoading, bars }: CostChartProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const tCredits = useTranslations('settings.credits');
  const localizedBase = useLocalizedUiCatalog(chartConfig);
  const stacks: CostChartBar[] = bars ?? [
    { key: 'compute_cost', label: String(localizedBase.compute_cost.label), color: COST_TYPE_COLOR.compute_cost },
    { key: 'llm_cost', label: String(localizedBase.llm_cost.label), color: COST_TYPE_COLOR.llm_cost },
    { key: 'storage_cost', label: tCredits('storage'), color: COST_TYPE_COLOR.storage_cost },
  ];
  const localizedChartConfig: ChartConfig = Object.fromEntries(
    stacks.map((bar) => [bar.key, { label: bar.label, color: bar.color }]),
  );
  if (isLoading) {
    // Skeleton only forwards `className`/`children` (see
    // packages/ui/src/primitives/skeleton.tsx), not arbitrary DOM props, so the label goes
    // on a wrapping element — the same shape CostSummaryTiles' loading state
    // uses for its own aria-label.
    return (
      <div aria-label={tI18nComplete.raw('text5ca55f86beaf')}>
        <Skeleton className="h-[220px] w-full rounded-md" />
      </div>
    );
  }

  // A one-bar chart is noise pretending to be information — render nothing
  // below two points rather than a single meaningless column.
  if (series.length < 2) {
    return null;
  }

  return (
    <ChartContainer config={localizedChartConfig} className="h-[220px] w-full">
      <BarChart accessibilityLayer data={series as CostChartRow[]} margin={{ left: 4, right: 8, top: 12 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="day"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
          tickFormatter={(value) => formatDay(value, locale)}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          width={48}
          tickFormatter={(value: number) => formatAxisCredits(value, locale)}
        />
        <ChartTooltip
          content={
            <ChartTooltipContent
              labelFormatter={(value) => formatDay(String(value), locale)}
              formatter={(value, name) => {
                const cfg = localizedChartConfig[String(name)];
                return (
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className="text-muted-foreground flex items-center gap-1.5">
                      <span
                        className="size-2 rounded-sm"
                        style={{ backgroundColor: `var(--color-${String(name)})` }}
                      />
                      {cfg?.label ?? name}
                    </span>
                    <span className="text-foreground font-medium tabular-nums">
                      {formatSessionCostCredits(Number(value), locale)}
                    </span>
                  </span>
                );
              }}
            />
          }
        />
        {/* Bottom to top in the legend's order, so the eye reads the stack
            and the legend the same way. No grow-in: a range or view change
            redraws the bars, and an animation on every redraw is motion the
            reader pays for each time. */}
        {stacks.map((bar) => (
          <Bar
            key={bar.key}
            dataKey={bar.key}
            stackId="cost"
            fill={`var(--color-${bar.key})`}
            isAnimationActive={false}
          />
        ))}
      </BarChart>
    </ChartContainer>
  );
}
