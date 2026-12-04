'use client';

/**
 * DPA — one row at the end of Workspace settings › Security: the workspace's
 * data processing addendum (DPA).
 *
 * Signing is optional and happens on Kortix's own Documenso (a Kortix App),
 * through the public direct link of the DPA template, as for the white-label
 * agreement (`features/marketing/white-label/content.ts`). The signer types the
 * company's details there. Kortix signed the template once, so nobody
 * countersigns. The signer downloads the signed copy from Documenso's finished
 * page. Kortix keeps no signing state in the product. With `DPA_SIGN_URL` set
 * to `null`, the row names legal@kortix.com instead.
 *
 * The Security pane renders it for `account.write`. Kortix cloud only: a
 * self-hosted deployment is its own processor and has no Kortix DPA to sign.
 */

import { ArrowSquareOutIcon, EnvelopeSimpleIcon } from '@phosphor-icons/react';

import { useTranslations } from '@/i18n/use-translations';
import { isBillingEnabled } from '@/lib/config';
import { Button } from '@kortix/ui/button';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';

/**
 * The direct link of the DPA template (version 2026-09-14, signed for Kortix).
 * A new DPA version or Schedule C gets a new template and a new link: the
 * compliance skill, "Publish the DPA, or a new version of it".
 */
export const DPA_SIGN_URL: string | null =
  'https://prod-documenso-a2cb4d59aae6d935.apps.kortix.com/d/5uRj7IS90_2pI4E7i6P4u';

const LEGAL_MAILTO = 'mailto:legal@kortix.com';

export function DpaCard() {
  const t = useTranslations('accountDpa');

  if (!isBillingEnabled()) return null;

  return (
    <SettingsRowGroup>
      <SettingsRow
        label={t('rowLabel')}
        description={DPA_SIGN_URL ? t('rowDescription') : t('emailDescription')}
      >
        <Button asChild variant="outline" size="sm" className="gap-1.5">
          {DPA_SIGN_URL ? (
            <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer">
              <ArrowSquareOutIcon className="size-3.5" />
              {t('sign')}
            </a>
          ) : (
            <a href={LEGAL_MAILTO}>
              <EnvelopeSimpleIcon className="size-3.5" />
              {t('email')}
            </a>
          )}
        </Button>
      </SettingsRow>
    </SettingsRowGroup>
  );
}
