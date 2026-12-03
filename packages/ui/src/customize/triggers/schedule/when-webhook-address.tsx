'use client';

import { Disclosure, DisclosureContent } from '../../../primitives/disclosure';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription} from '../../../primitives/alert';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import { useTranslations } from '../../../i18n';
import type { ProjectTrigger } from '@kortix/sdk';
import { buildWebhookSampleRequest } from '@kortix/shared';
import { useMemo } from 'react';

import { FoldTrigger, type PatchDraft } from './composer-parts';
import { describeSecurity } from './schedule-copy';
import { CopyBlock } from './schedule-fields';
import type { ComposerDraft } from './trigger-composer-logic';

/** When, for a saved webhook: the address to give the other app, and the saved secret that signs it. */
export function WhenWebhookAddress({
  trigger,
  draft,
  patch,
  canWrite,
}: {
  trigger: ProjectTrigger;
  draft: ComposerDraft;
  patch: PatchDraft;
  canWrite: boolean;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tComposer = useTranslations('triggerComposer');
  const url = trigger.webhook_url ?? '';
  const sample = useMemo(() => buildWebhookSampleRequest(url), [url]);
  const security = describeSecurity(trigger, t);
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
          {t.raw('text8e3784778668')}
        </p>
        <CopyBlock
          wrap
          value={url}
          label={t.raw('text7c4e5224f9d4')}
          copiedLabel={t.raw('texta26175817712')}
        />
      </div>

      <BannerAlert variant={({ neutral: 'default', info: 'default', success: 'success', warning: 'warning', destructive: 'destructive' } as const)[security.signed ? 'success' : 'warning']} className="text-xs"><BannerAlertDescription>
        {security.detail}
      </BannerAlertDescription></BannerAlert>

      {canWrite ? (
        <div className="space-y-1.5">
          {/* The NAME of the saved secret, not the key: the key itself never comes back to the browser. */}
          <Label htmlFor="webhook-signing-key">{tComposer('signingSecretLabel')}</Label>
          <Input
            id="webhook-signing-key"
            value={draft.secretName}
            onChange={(e) => patch({ secretName: e.target.value.toUpperCase() })}
            placeholder="WEBHOOK_MY_TRIGGER_SECRET"
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            className="font-mono text-sm"
          />
          <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
            {t.raw('texte5c253036018')}
          </p>
        </div>
      ) : null}

      <Disclosure className="group">
        <FoldTrigger>{t.raw('text4b8aec6e6cd2')}</FoldTrigger>
        <DisclosureContent>
          <div className="space-y-2 pt-2">
            <CopyBlock
              value={sample}
              multiline
              label={t.raw('text87365b87dda3')}
              copiedLabel={t.raw('textc6092ea6beec')}
            />
            <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
              {t.raw('text75110f412649')}
            </p>
          </div>
        </DisclosureContent>
      </Disclosure>
    </div>
  );
}
