import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';

import {
  EMAIL_LINK_COOKIE,
  emailLinkRecipient,
  isEmailLinkType,
  resolveEmailLinkAction,
} from '@/lib/auth/email-link';
import { resolveAuthRedirectBaseUrl } from '@/lib/auth/return-url';
import { getServerPublicEnv } from '@/lib/public-env-server';

import { EmailLinkCard } from './email-link-card';

export const dynamic = 'force-dynamic';

// The URL carries a live token hash: no request to another origin may name it.
// `same-origin`, not `no-referrer`: under `no-referrer` the button's POST
// carries `Origin: null` and the callback's same-origin check refuses it.
export const metadata: Metadata = { referrer: 'same-origin', robots: { index: false, follow: false } };

type SearchParams = Record<string, string | string[] | undefined>;

function one(value: string | string[] | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Every auth email links here (lib/auth/email-link.ts). Rendering this page
 * spends nothing: only its button POSTs the token hash. The browser that
 * asked for this address's email continues by itself.
 */
export default async function EmailLinkPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const query = await searchParams;
  const requestHeaders = await headers();
  const host = requestHeaders.get('x-forwarded-host') || requestHeaders.get('host') || 'localhost:3000';
  const protocol = requestHeaders.get('x-forwarded-proto') || (host.startsWith('localhost') ? 'http' : 'https');
  const origin = resolveAuthRedirectBaseUrl(`${protocol}://${host}`, getServerPublicEnv().APP_URL);

  const type = one(query.type);
  const link = resolveEmailLinkAction({
    tokenHash: one(query.token_hash),
    type,
    redirectTo: one(query.redirect_to),
    origin,
  });
  const recipient = emailLinkRecipient({ e: one(query.e), email: one(query.email) });
  const autoContinue = Boolean(
    link && recipient && (await cookies()).get(EMAIL_LINK_COOKIE)?.value === recipient,
  );

  return (
    <EmailLinkCard
      link={link}
      kind={isEmailLinkType(type) ? type : 'magiclink'}
      autoContinue={autoContinue}
    />
  );
}
