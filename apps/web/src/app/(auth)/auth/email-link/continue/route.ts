import { NextResponse, type NextRequest } from 'next/server';

import { goTrueVerifyUrl, isEmailLinkType } from '@/lib/auth/email-link';
import { resolveAuthRedirectBaseUrl } from '@/lib/auth/return-url';
import { sameOriginRequest } from '@/lib/auth/submit-auth';
import { getServerPublicEnv } from '@/lib/public-env-server';

/**
 * The `/auth/email-link` button for a link that returns anywhere but this web
 * app's callbacks (the native app's `kortix://`, an SDK host's own domain).
 * GoTrue's verify URL is the destination the email used to name directly; it
 * spends the token and applies the project's redirect allowlist. Reached only
 * by the page's same-origin POST, so a mail scanner's GET never gets here.
 */
export async function POST(request: NextRequest) {
  const env = getServerPublicEnv();
  const baseUrl = resolveAuthRedirectBaseUrl(request.nextUrl.origin, env.APP_URL);
  const invalid = () => NextResponse.redirect(`${baseUrl}/auth?expired=true`, 303);
  if (!sameOriginRequest(request) || !env.SUPABASE_URL) return invalid();

  const form = await request.formData().catch(() => null);
  const tokenHash = form?.get('token_hash');
  const type = form?.get('type');
  const redirectTo = form?.get('redirect_to');
  if (typeof tokenHash !== 'string' || !tokenHash || typeof type !== 'string' || !isEmailLinkType(type)) {
    return invalid();
  }

  return NextResponse.redirect(
    goTrueVerifyUrl({
      supabaseUrl: env.SUPABASE_URL,
      tokenHash,
      type,
      redirectTo: typeof redirectTo === 'string' ? redirectTo : null,
    }),
    { status: 303, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
  );
}
