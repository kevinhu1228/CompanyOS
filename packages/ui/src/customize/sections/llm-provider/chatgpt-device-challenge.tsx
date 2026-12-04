'use client';

import { CopyButton } from '../../../markdown/copy-button';
import { Alert, AlertDescription, AlertTitle } from '../../../primitives/alert';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useTranslations } from '../../../i18n';

/** ChatGPT's Settings → Security and login, where device code sign-in is turned on. */
export const CHATGPT_SECURITY_SETTINGS_URL = 'https://chatgpt.com/#settings/Security';

export function ChatGptDeviceChallenge({ url, code, description }: {
  url: string;
  code: string | null;
  /** Replaces the ChatGPT instruction for another provider's device flow. */
  description?: string;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tDeviceCode = useTranslations('chatgptDeviceCode');
  // ChatGPT refuses the code until "Enable device code sign-in for Codex" is
  // on, a setting most members have never seen. Say so before they try it.
  const chatgpt = description === undefined;
  return (
    <div className="space-y-3">
      {chatgpt ? (
        <Alert className="text-xs">
          <AlertTitle>{tDeviceCode('title')}</AlertTitle>
          <AlertDescription className="mt-0.5 leading-5">
            {tDeviceCode('description')}{' '}
            <a href={CHATGPT_SECURITY_SETTINGS_URL} target="_blank" rel="noopener noreferrer">
              {tDeviceCode('openSettings')}
            </a>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-1">
        <p className="text-foreground text-xs font-medium">
          {tI18nComplete.raw('text3d927b930ba7')}
        </p>
        <p className="text-muted-foreground text-xs leading-5 text-pretty">
          {description ?? tI18nComplete.raw('text5ecf97e61ad9')}
        </p>
      </div>

      {code ? (
        <div className="border-border bg-muted flex min-h-10 items-center gap-2 rounded-sm border py-1 pr-1 pl-3">
          <code className="text-foreground min-w-0 flex-1 font-mono text-lg font-semibold tracking-widest tabular-nums">
            {code}
          </code>
          <Hint label={tI18nComplete.raw('text49a0053f3b0d')}>
            <CopyButton code={code} className="size-10 shrink-0" />
          </Hint>
        </div>
      ) : null}

      {url ? (
        <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 px-3" asChild>
          <a href={url} target="_blank" rel="noopener noreferrer">
            <ArrowSquareOutIcon className="size-3.5 shrink-0" />
            {tI18nComplete.raw('textd0858bfa4be3')}
          </a>
        </Button>
      ) : null}
    </div>
  );
}
