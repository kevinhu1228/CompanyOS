'use client';

import { useEffect, useRef } from 'react';

import { formatUsdAsCredits } from '@kortix/shared';
import { Button } from '@kortix/ui/button';
import { HubLink, useHubSearchParams } from '@kortix/ui/internal/account-hub/account-hub-location';
import { useAccountState } from '@kortix/ui/internal/billing/use-account-state';
import { hubTarget } from '@kortix/ui/internal/stores/account-panel-store';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';
import { Skeleton } from '@kortix/ui/skeleton';

import { CostExplorer } from '@/features/billing/cost-explorer/cost-explorer';
import CreditTransactions from '@/features/billing/credit-transactions';
import { isBillingEnabled } from '@/lib/config';
import { useLocale, useTranslations } from '@/i18n/use-translations';

/**
 * The Usage page, one scroll: the wallet in one line, what the open
 * workspace (or every workspace) spent and where it went, then the credit
 * ledger. `workspaceId` is the workspace the pane is open in: session costs
 * land on its spend; the ledger is the account's wallet, shared by all.
 * `?transactions=credit-ledger` still lands on the ledger.
 */
export function TransactionsTab({
  workspaceId,
  accountId,
}: { workspaceId?: string; accountId?: string } = {}) {
  const params = useHubSearchParams();
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const ledgerRef = useRef<HTMLElement>(null);
  const wantsLedger = params.get('transactions') === 'credit-ledger';

  useEffect(() => {
    if (wantsLedger) ledgerRef.current?.scrollIntoView({ block: 'start' });
  }, [wantsLedger]);

  return (
    <div className="space-y-10">
      {isBillingEnabled() ? <BalanceRow accountId={accountId} /> : null}
      <CostExplorer defaultProjectId={workspaceId ?? null} />
      <section ref={ledgerRef} className="scroll-mt-12 space-y-3">
        <SettingsSubsectionHeader title={tI18nComplete.raw('text1a17a48d8496')} />
        <CreditTransactions />
      </section>
    </div>
  );
}

/** The wallet in one row, and the way to the plan that fills it. */
function BalanceRow({ accountId }: { accountId?: string }) {
  const tCredits = useTranslations('settings.credits');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const accountState = useAccountState({ accountId });
  const wallet = accountState.data?.credits?.total;

  return (
    <div className="bg-popover flex min-h-16 items-center justify-between gap-4 rounded-lg border px-4 py-3 sm:-mx-4">
      <div className="min-w-0">
        <p className="text-muted-foreground text-xs">{tCredits('availableBalance')}</p>
        {accountState.isLoading ? (
          <Skeleton className="mt-1 h-5 w-28" />
        ) : wallet == null ? (
          <p className="text-muted-foreground text-sm">—</p>
        ) : (
          <p
            className={
              wallet < 0
                ? 'text-destructive text-sm font-medium tabular-nums'
                : 'text-foreground text-sm font-medium tabular-nums'
            }
          >
            {formatUsdAsCredits(wallet, { locale })}{' '}
            <span className="text-muted-foreground font-normal">
              {tCredits('unit', { count: Math.abs(wallet) * 100 })}
            </span>
          </p>
        )}
      </div>
      {accountId ? (
        <Button asChild variant="ghost" size="sm">
          <HubLink to={hubTarget(accountId, { tab: 'billing' })}>
            {tI18nComplete.raw('text7ea27c63aff1')}
          </HubLink>
        </Button>
      ) : null}
    </div>
  );
}
