'use client';

import type { CostModelRow, CostSummary } from '@kortix/sdk';
import { formatSessionCostCredits } from '@kortix/ui/internal/billing/session-cost-format';
import { cn } from '@kortix/ui';

import { useLocale, useTranslations } from '@/i18n/use-translations';

import { formatShare } from './cost-summary-tiles';
import { COST_TYPE_COLOR } from './cost-type-color';

type CostKind = keyof typeof COST_TYPE_COLOR;

export interface BreakdownGroup {
  key: CostKind;
  cost: number;
  /** Requests are counted per model; a group without models has none. */
  requests: number | null;
  models: CostModelRow[];
}

/**
 * The window's spend by kind, most expensive first, with the models under
 * LLM. A kind with no spend is left out: a zero row answers nothing. Models
 * keep the order the API sends (most expensive first).
 */
export function buildBreakdownGroups(summary: CostSummary): BreakdownGroup[] {
  const models = summary.models ?? [];
  const groups: BreakdownGroup[] = [
    { key: 'compute_cost', cost: summary.totals.compute_cost, requests: null, models: [] },
    {
      key: 'llm_cost',
      cost: summary.totals.llm_cost,
      requests: models.length ? models.reduce((sum, row) => sum + row.request_count, 0) : null,
      models,
    },
    { key: 'storage_cost', cost: summary.totals.storage_cost ?? 0, requests: null, models: [] },
  ];
  return groups.filter((group) => group.cost > 0).sort((a, b) => b.cost - a.cost);
}

const ROW = 'flex items-center gap-4 px-4';
const NUM = 'w-24 shrink-0 text-right tabular-nums';
const SHARE = 'w-14 shrink-0 text-right tabular-nums';

/**
 * Where the credits went: one shaded row per kind of cost, the models that
 * make up LLM under it. Spend, requests and share of the window's total read
 * in fixed right-aligned columns so the figures line up down the list.
 */
export function CostBreakdown({ summary }: { summary: CostSummary }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCredits = useTranslations('settings.credits');
  const locale = useLocale();
  const total = summary.totals.total_cost;
  const groups = buildBreakdownGroups(summary);
  const label: Record<CostKind, string> = {
    compute_cost: tI18nComplete.raw('textcedc516df056'),
    llm_cost: 'LLM',
    storage_cost: tCredits('storage'),
  };

  if (groups.length === 0) return null;

  return (
    <div role="table" className="text-sm sm:-mx-4">
      <div role="row" className={cn(ROW, 'text-muted-foreground h-9 text-xs')}>
        <span role="columnheader" className="min-w-0 flex-1">
          {tI18nComplete.raw('text652bcc3a4784')}
        </span>
        <span role="columnheader" className={NUM}>
          {tI18nComplete.raw('text85f3d558db12')}
        </span>
        <span role="columnheader" className={cn(NUM, 'hidden sm:block')}>
          {tI18nComplete.raw('textada27592c957')}
        </span>
        <span role="columnheader" className={SHARE}>
          {tI18nComplete.raw('text29887a5ff984')}
        </span>
      </div>
      {groups.map((group) => (
        <div key={group.key} role="rowgroup">
          <div role="row" className={cn(ROW, 'bg-muted/60 h-10 rounded-md')}>
            <span role="cell" className="text-foreground flex min-w-0 flex-1 items-center gap-2">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-xs"
                style={{ backgroundColor: COST_TYPE_COLOR[group.key] }}
              />
              {label[group.key]}
            </span>
            <span role="cell" className={cn(NUM, 'font-medium')}>
              {formatSessionCostCredits(group.cost, locale)}
            </span>
            <span role="cell" className={cn(NUM, 'text-muted-foreground hidden sm:block')}>
              {group.requests === null ? '' : group.requests.toLocaleString(locale)}
            </span>
            <span role="cell" className={cn(SHARE, 'font-medium')}>
              {formatShare(group.cost, total)}
            </span>
          </div>
          {group.models.map((row) => (
            <div key={`${row.provider}/${row.model}`} role="row" className={cn(ROW, 'h-11')}>
              <span role="cell" className="min-w-0 flex-1 truncate pl-4" title={row.model}>
                {row.model}
                <span className="text-muted-foreground ml-2 text-xs">{row.provider}</span>
              </span>
              <span role="cell" className={cn(NUM, 'text-muted-foreground')}>
                {formatSessionCostCredits(row.cost, locale)}
              </span>
              <span role="cell" className={cn(NUM, 'text-muted-foreground hidden sm:block')}>
                {row.request_count.toLocaleString(locale)}
              </span>
              <span role="cell" className={cn(SHARE, 'text-muted-foreground')}>
                {formatShare(row.cost, total)}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
