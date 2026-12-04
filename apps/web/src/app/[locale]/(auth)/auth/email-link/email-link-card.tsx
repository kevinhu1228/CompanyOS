'use client';

import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { Button } from '@kortix/ui/button';
import { AuthCardShell, BackToSignIn } from '@kortix/ui/internal/auth/auth-card-shell';
import { useKortixAuthFrame } from '@/features/auth/kortix-auth-frame';
import type { EmailLinkAction, EmailLinkType } from '@/lib/auth/email-link';

const TITLE_KEY: Record<EmailLinkType, string> = {
  magiclink: 'title.signIn',
  email: 'title.signIn',
  signup: 'title.signup',
  recovery: 'title.recovery',
  invite: 'title.invite',
  email_change: 'title.emailChange',
};

/**
 * The button that spends an emailed token. A plain HTML form, so it works
 * before hydration and without JavaScript; `autoContinue` submits it once on
 * mount for the browser that asked for the email.
 */
export function EmailLinkCard({
  link,
  kind,
  autoContinue,
}: {
  link: EmailLinkAction | null;
  kind: EmailLinkType;
  autoContinue: boolean;
}) {
  const t = useTranslations('auth.emailLink');
  const frame = useKortixAuthFrame();
  const form = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!autoContinue || submitted.current) return;
    submitted.current = true;
    setPending(true);
    form.current?.requestSubmit();
  }, [autoContinue]);

  if (!link) {
    return (
      <AuthCardShell
        frame={frame}
        title={t('invalid.title')}
        description={t('invalid.description')}
        footer={<BackToSignIn />}
      />
    );
  }

  return (
    <AuthCardShell frame={frame} title={t(TITLE_KEY[kind])} description={t('description')}>
      <form
        ref={form}
        method="post"
        action={link.action}
        // One POST per page: the disabled button keeps a second one, which
        // would find the token already spent, from leaving.
        onSubmit={() => {
          submitted.current = true;
          setPending(true);
        }}
      >
        {link.fields.map(([name, value], index) => (
          <input key={`${name}-${index}`} type="hidden" name={name} value={value} />
        ))}
        <Button type="submit" size="lg" disabled={pending} className="w-full" autoFocus>
          {pending ? t('continuing') : t('continue')}
        </Button>
      </form>
    </AuthCardShell>
  );
}
