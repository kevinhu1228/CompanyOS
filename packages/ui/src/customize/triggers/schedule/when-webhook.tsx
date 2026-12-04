'use client';

import { Button } from '../../../primitives/button';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import { useTranslations as useI18nTranslations } from '../../../i18n';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react';

import { InlineError, type PatchDraft } from './composer-parts';
import { CopyBlock } from './schedule-fields';
import { type ComposerDraft, generateSigningKey } from './trigger-composer-logic';

const SIGNING_KEY_ERROR_ID = 'trigger-signing-key-error';

/**
 * When: another app calls a private address. The address is known before the
 * trigger exists (it follows the name), so the other app can be set up now;
 * it answers once Create has run. The signing key proves the caller.
 */
export function WhenWebhook({
  draft,
  patch,
  url,
  error,
}: {
  draft: ComposerDraft;
  patch: PatchDraft;
  /** The address the API will give this webhook (`webhookUrlFor`). */
  url: string;
  error?: string;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const t = useI18nTranslations('triggerComposer');
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label className="text-foreground">{t('webhookAddressLabel')}</Label>
        <CopyBlock
          wrap
          value={url}
          label={tI18nComplete.raw('text7c4e5224f9d4')}
          copiedLabel={tI18nComplete.raw('texta26175817712')}
        />
        <p className="text-muted-foreground text-xs leading-relaxed text-pretty">{t('webhookAddressHelp')}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="trigger-signing-key" className="text-foreground">
          {tI18nComplete.raw('text49395b9594c2')}
        </Label>
        <div className="flex gap-2">
          <Input
            id="trigger-signing-key"
            value={draft.signingKey}
            onChange={(e) => patch({ signingKey: e.target.value })}
            placeholder={tI18nComplete.raw('text74414cb4f277')}
            // A key, not prose: no spellcheck squiggles, no autofill suggestions.
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            aria-required
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? SIGNING_KEY_ERROR_ID : undefined}
            className="font-mono text-sm"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0 gap-1.5"
            onClick={() => patch({ signingKey: generateSigningKey() })}
          >
            <ArrowsClockwiseIcon className="size-3.5 shrink-0" />
            {tI18nComplete.raw('text49e49bb4401e')}
          </Button>
        </div>
        <InlineError id={SIGNING_KEY_ERROR_ID} message={error} />
        <p className="text-muted-foreground text-xs leading-relaxed text-pretty">{t('webhookKeyHelp')}</p>
      </div>
    </div>
  );
}
