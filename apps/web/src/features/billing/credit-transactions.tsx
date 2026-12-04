'use client';

import { useTranslations } from '@/i18n/use-translations';

import { Button } from '@kortix/ui/button';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription} from '@kortix/ui/alert';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@kortix/ui/select';
import { SETTINGS_ROW_GROUP_CLASS, SettingsEmpty } from '@kortix/ui/settings-row';
import { Skeleton } from '@kortix/ui/skeleton';
import { CreditActivityFeed } from '@/features/billing/credit-activity-feed';
import { useTransactions } from '@kortix/ui/internal/billing/use-transactions';
import { isBillingEnabled } from '@/lib/config';
import { ArrowClockwiseIcon as RefreshCw } from '@phosphor-icons/react';
import { useState } from 'react';

interface Props {
  accountId?: string;
}

export default function CreditTransactions({ accountId }: Props) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tTopup = useTranslations('billing.topup');
  const tLedger = useTranslations('billing.ledger');
  const [offset, setOffset] = useState(0);
  const [typeFilter, setTypeFilter] = useState<string | undefined>(undefined);
  const limit = 50;
  const billingActive = isBillingEnabled();

  // Billing disabled on this deployment (e.g. self-host with
  // KORTIX_BILLING_INTERNAL_ENABLED=false): there is no credit ledger to show.
  // Skip the fetch entirely — the endpoint 404s "Billing is not enabled" and
  // that raw error has no business reaching the UI — and render a friendly
  // "not available" state instead.
  const { data, isLoading, error, refetch } = useTransactions(limit, offset, typeFilter, {
    enabled: billingActive,
  });

  if (!billingActive) {
    return (
      <SettingsEmpty>{tHardcodedUi.raw('i18nComplete.texte95b29e0f9c7')}</SettingsEmpty>
    );
  }

  const handlePrevPage = () => {
    setOffset(Math.max(0, offset - limit));
  };

  const handleNextPage = () => {
    if (data?.pagination.has_more) {
      setOffset(offset + limit);
    }
  };

  if (isLoading && offset === 0) {
    return (
      <div className={SETTINGS_ROW_GROUP_CLASS}>
        {[...Array(5)].map((_, i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="size-9 rounded-sm" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-3.5 w-16" />
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <BannerAlert variant="destructive" ><BannerAlertTitle>{tHardcodedUi.raw('i18nComplete.textd7982e9989d5')}</BannerAlertTitle><BannerAlertDescription>
        {error.message || tHardcodedUi.raw('i18nComplete.textd7982e9989d5')}
      </BannerAlertDescription></BannerAlert>
    );
  }

  const transactions = data?.transactions || [];

  return (
    <div className="space-y-4">
      {/* Filter */}
      <div className="flex items-center gap-2">
        <Select
          value={typeFilter ?? 'all'}
          onValueChange={(v) => {
            setTypeFilter(v === 'all' ? undefined : v);
            setOffset(0);
          }}
        >
          <SelectTrigger className="w-40">
            <SelectValue
              placeholder={tHardcodedUi.raw(
                'componentsBillingCreditTransactions.line159JsxAttrPlaceholderAllTypes',
              )}
            />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line162JsxTextAllTypes')}
            </SelectItem>
            <SelectItem value="tier_grant">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line163JsxTextTierGrant')}
            </SelectItem>
            <SelectItem value="purchase">
              {tHardcodedUi.raw('i18nComplete.text5b5e9c65b400')}
            </SelectItem>
            <SelectItem value="auto_topup">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line165JsxTextAutoTopUp')}
            </SelectItem>
            <SelectItem value="topup_bonus">{tTopup('ledgerBonus')}</SelectItem>
            <SelectItem value="machine_bonus">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line166JsxTextMachineBonus')}
            </SelectItem>
            <SelectItem value="daily_refresh">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line167JsxTextDailyRefresh')}
            </SelectItem>
            <SelectItem value="admin_grant">
              {tHardcodedUi.raw('componentsBillingCreditTransactions.line168JsxTextAdminGrant')}
            </SelectItem>
            <SelectItem value="usage">
              {tHardcodedUi.raw('i18nComplete.text8d59829c1e15')}
            </SelectItem>
            <SelectItem value="refund">
              {tHardcodedUi.raw('i18nComplete.text6b37bd35081f')}
            </SelectItem>
            <SelectItem value="expired">
              {tHardcodedUi.raw('i18nComplete.text424a2551d356')}
            </SelectItem>
            <SelectItem value="adjustment">
              {tHardcodedUi.raw('i18nComplete.textc416069b7f61')}
            </SelectItem>
            <SelectItem value="promotional">
              {tHardcodedUi.raw('i18nComplete.texta9b8859fba62')}
            </SelectItem>
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          size="icon-md"
          aria-label={tHardcodedUi.raw('i18nComplete.text0e9161011702')}
          onClick={() => refetch()}
        >
          <RefreshCw />
        </Button>
      </div>

      {transactions.length === 0 ? (
        <SettingsEmpty>
          {typeFilter ? tLedger('filterEmptyTitle') : tLedger('emptyTitle')}
        </SettingsEmpty>
      ) : (
        <>
          <CreditActivityFeed
            rows={transactions.map((tx) => ({
              id: tx.id,
              createdAt: tx.created_at,
              type: tx.type,
              description: tx.description ?? null,
              isExpiring: tx.is_expiring ?? undefined,
              expiresAt: tx.expires_at,
              amount: tx.amount,
              balanceAfter: tx.balance_after,
            }))}
          />
          {data?.pagination && (
            <div className="flex items-center justify-between">
              <p className="text-muted-foreground text-xs tabular-nums">
                {tHardcodedUi.raw('i18nComplete.textd604310a789a')} {offset + 1}-
                {Math.min(offset + limit, data.pagination.total)}{' '}
                {tHardcodedUi.raw('i18nComplete.text28391d3bc64e')} {data.pagination.total}{' '}
                {tHardcodedUi.raw('i18nComplete.text81dc075c3d55')}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handlePrevPage}
                  disabled={offset === 0}
                >
                  {tHardcodedUi.raw('i18nComplete.texta57b08a480b8')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleNextPage}
                  disabled={!data.pagination.has_more}
                >
                  {tHardcodedUi.raw('i18nComplete.text1ff57a29d7c9')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
