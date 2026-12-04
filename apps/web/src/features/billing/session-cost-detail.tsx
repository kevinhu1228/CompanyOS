'use client';

import type { SessionCostDetail, SessionCostLedgerEntry } from '@kortix/sdk';
import { ReceiptIcon as ReceiptText } from '@phosphor-icons/react';
import { useLocale, useTranslations } from '@/i18n/use-translations';

import { cn } from '@kortix/ui';
import {
  Alert as BannerAlert,
  AlertDescription as BannerAlertDescription,
  AlertTitle as BannerAlertTitle,
} from '@kortix/ui/alert';
import { EmptyState } from '@kortix/ui/empty-state';
import { Skeleton } from '@kortix/ui/skeleton';
import {
  formatSessionCostCredits,
  formatSessionCostDuration,
  formatSessionCostExactCredits,
} from '@kortix/ui/internal/billing/session-cost-format';

interface SessionCostDetailContentProps {
  detail: SessionCostDetail | undefined;
  isLoading: boolean;
  error: Error | null;
}

/** `Dec 4, 6:12 PM`: the year only when it is not this one. */
function formatTimestamp(value: string, locale: string, now = new Date()): string {
  const date = new Date(value);
  return date.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function ledgerTimestamp(entry: SessionCostLedgerEntry): string {
  return entry.kind === 'llm' ? entry.occurred_at : entry.billed_through_at;
}

// The same row geometry as the Breakdown list above it, so the figures of
// both lists sit in the same right-hand columns.
const ROW = 'flex items-center gap-4 px-4';
const NUM = 'w-24 shrink-0 text-right tabular-nums';
const TIME = 'w-32 shrink-0 text-right tabular-nums';

/**
 * One session's cost entries: what was billed, how much of it, for how many
 * credits, and when. The totals, the split by kind and the models are the
 * spend card and the Breakdown above; this list does not repeat them.
 */
export function SessionCostDetailContent({
  detail,
  isLoading,
  error,
}: SessionCostDetailContentProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tBilling = useTranslations('billing.costs');
  const locale = useLocale();

  if (error) {
    return (
      <BannerAlert variant="destructive">
        <BannerAlertTitle>{tI18nComplete.raw('text79910479b58e')}</BannerAlertTitle>
        <BannerAlertDescription>{error.message}</BannerAlertDescription>
      </BannerAlert>
    );
  }

  if (isLoading || !detail) {
    return (
      <div className="space-y-2" aria-label={tI18nComplete.raw('text40d9b64dde44')}>
        <Skeleton className="h-9 w-full rounded-md" />
        <Skeleton className="h-9 w-full rounded-md" />
        <Skeleton className="h-9 w-full rounded-md" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {detail.billed_elsewhere_cost ? (
        <p className="text-muted-foreground text-sm text-pretty" data-testid="billed-elsewhere">
          {tBilling('billedElsewhere', {
            amount: formatSessionCostCredits(detail.billed_elsewhere_cost, locale),
          })}
        </p>
      ) : null}

      {detail.ledger_entries.length === 0 ? (
        <EmptyState
          size="sm"
          icon={ReceiptText}
          title={tI18nComplete.raw('textd03996038975')}
          description={tI18nComplete.raw('texte769a2bfbd35')}
        />
      ) : (
        <div role="table" className="text-sm sm:-mx-4">
          <div role="row" className={cn(ROW, 'text-muted-foreground h-9 text-xs')}>
            <span role="columnheader" className="min-w-0 flex-1">
              {tI18nComplete.raw('text652bcc3a4784')}
            </span>
            <span role="columnheader" className={cn(NUM, 'hidden sm:block')}>
              {tI18nComplete.raw('text8d59829c1e15')}
            </span>
            <span role="columnheader" className={NUM}>
              {tI18nComplete.raw('text85f3d558db12')}
            </span>
            <span role="columnheader" className={cn(TIME, 'hidden md:block')}>
              {tI18nComplete.raw('textc04730f12fa8')}
            </span>
          </div>
          {detail.ledger_entries.map((entry) => (
            <div
              key={`${entry.kind}:${entry.id}`}
              role="row"
              className={cn(ROW, 'hover:bg-muted/60 h-11 rounded-md transition-colors')}
            >
              <span role="cell" className="flex min-w-0 flex-1 items-baseline gap-2">
                {entry.kind === 'llm' ? (
                  <>
                    <span className="text-foreground truncate" title={entry.request_id}>
                      {entry.model}
                    </span>
                    <span className="text-muted-foreground shrink-0 text-xs">{entry.provider}</span>
                  </>
                ) : (
                  <>
                    <span className="text-foreground truncate">
                      {tI18nComplete.raw('textcedc516df056')}
                    </span>
                    <span className="text-muted-foreground truncate text-xs">
                      {entry.cpu_cores} {tI18nComplete.raw('textd14431af93cf')} {entry.memory_gb}{' '}
                      {tI18nComplete.raw('text2cff97d794a4')} {entry.disk_gb}{' '}
                      {tI18nComplete.raw('text719c3c6a2b2f')}
                    </span>
                  </>
                )}
              </span>
              <span role="cell" className={cn(NUM, 'text-muted-foreground hidden sm:block')}>
                {entry.kind === 'llm'
                  ? (entry.input_tokens + entry.output_tokens).toLocaleString(locale)
                  : formatSessionCostDuration(entry.compute_seconds)}
              </span>
              <span role="cell" className={cn(NUM, 'text-foreground')}>
                {formatSessionCostExactCredits(entry.cost, locale)}
              </span>
              <span role="cell" className={cn(TIME, 'text-muted-foreground hidden md:block')}>
                {formatTimestamp(ledgerTimestamp(entry), locale)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
