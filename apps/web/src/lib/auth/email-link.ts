/**
 * Emailed auth links: a GET never spends the token.
 *
 * Mail security scanners (Microsoft Defender Safe Links, Mimecast,
 * Proofpoint) open every link in a message before its recipient does, some
 * in a full browser. A link that verified its token on GET was spent by the
 * scanner, and the six-digit code in the same email (the same GoTrue token)
 * then failed with `otp_expired`: a company mailbox could never sign in.
 *
 * Every auth email therefore links to `/auth/email-link`, a page that renders
 * a button and does nothing else. Only the button's POST verifies the token.
 * The browser that asked for the email continues on its own: the page sees
 * the `kortix-auth-link` cookie written at send time, which a scanner never
 * holds.
 *
 * The POST target depends on where the link returns to:
 *  - this web app's `/auth/callback` or `/auth/reset-password`: the callback
 *    verifies the token hash itself (no PKCE verifier, so any browser works);
 *  - this web app's `/auth/mobile/callback`: the mobile signup handoff;
 *  - anything else (the native app's `kortix://`, an SDK host's own domain):
 *    `/auth/email-link/continue` redirects to GoTrue's verify URL, which
 *    applies the project's redirect allowlist exactly as the old link did.
 */
import { createHash } from 'node:crypto';

/** The `type` values `verifyOtp({ token_hash, type })` accepts for email. */
export const EMAIL_LINK_TYPES = ['signup', 'invite', 'magiclink', 'recovery', 'email_change', 'email'] as const;
export type EmailLinkType = (typeof EMAIL_LINK_TYPES)[number];

export function isEmailLinkType(value: string | null | undefined): value is EmailLinkType {
  return EMAIL_LINK_TYPES.some((allowed) => allowed === value);
}

/** Path of the page every auth email links to. */
export const EMAIL_LINK_PATH = '/auth/email-link';
/** POST target for a link that returns anywhere but this web app's callbacks. */
export const EMAIL_LINK_CONTINUE_PATH = '/auth/email-link/continue';
/** Where a verified recovery link lands. The page shows the new-password form. */
export const RECOVERY_LANDING_PATH = '/auth/reset-password?verified=1';

/**
 * Written at send time in the browser that asked for the email. Its value is
 * the recipient's {@link emailLinkRecipientHash}; the emailed link carries the
 * same hash, so only the browser that asked for THIS address continues
 * without a click.
 */
export const EMAIL_LINK_COOKIE = 'kortix-auth-link';
/** GoTrue's default email OTP lifetime: the link is dead after it anyway. */
export const EMAIL_LINK_COOKIE_MAX_AGE_SECONDS = 60 * 60;

/** 16 hex characters of SHA-256 over the trimmed, lowercased address. */
export function emailLinkRecipientHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * The recipient hash a link names: `e` from the API's send-email hook, or the
 * hash of `email`, which GoTrue's own templates (local stack, SMTP-only
 * self-host) carry instead because a template cannot hash.
 */
export function emailLinkRecipient(input: { e: string | null; email: string | null }): string | null {
  if (input.e && /^[0-9a-f]{16}$/.test(input.e)) return input.e;
  return input.email?.includes('@') ? emailLinkRecipientHash(input.email) : null;
}

export type EmailLinkAction = {
  /** Path the page's form POSTs to (same origin). */
  action: string;
  /** Hidden fields the form submits. */
  fields: Array<[string, string]>;
};

function hostWithoutWww(url: URL): string {
  return url.hostname.replace(/^www\./, '');
}

/** True when `target` is served by the web app at `origin`. */
function sameWebApp(target: URL, origin: URL): boolean {
  return (
    target.protocol === origin.protocol &&
    target.port === origin.port &&
    hostWithoutWww(target) === hostWithoutWww(origin) &&
    !target.username &&
    !target.password
  );
}

/**
 * Decide what the page's button submits, or `null` for a link that cannot be
 * valid (no token hash, an unknown type). The token hash is opaque here;
 * GoTrue is the only authority on whether it is live.
 */
export function resolveEmailLinkAction(input: {
  tokenHash: string | null;
  type: string | null;
  redirectTo: string | null;
  origin: string;
}): EmailLinkAction | null {
  const tokenHash = input.tokenHash?.trim();
  if (!tokenHash || !isEmailLinkType(input.type)) return null;
  const type = input.type;
  const origin = new URL(input.origin);
  const target = input.redirectTo ? URL.parse(input.redirectTo) : null;

  if (target && sameWebApp(target, origin) && !target.hash) {
    if (target.pathname === '/auth/callback' || target.pathname === '/auth/mobile/callback') {
      const fields: Array<[string, string]> = [];
      for (const [key, value] of target.searchParams) {
        if (key !== 'token_hash' && key !== 'type' && key !== 'code') fields.push([key, value]);
      }
      fields.push(['token_hash', tokenHash], ['type', type]);
      return { action: target.pathname, fields };
    }
    if (target.pathname === '/auth/reset-password' && type === 'recovery') {
      return { action: '/auth/callback', fields: [['token_hash', tokenHash], ['type', type]] };
    }
  }

  const fields: Array<[string, string]> = [['token_hash', tokenHash], ['type', type]];
  if (input.redirectTo) fields.push(['redirect_to', input.redirectTo]);
  return { action: EMAIL_LINK_CONTINUE_PATH, fields };
}

/**
 * GoTrue's own verify URL — the link GoTrue's default template mails. Reached
 * only from the page's POST, never from an email.
 */
export function goTrueVerifyUrl(input: {
  supabaseUrl: string;
  tokenHash: string;
  type: EmailLinkType;
  redirectTo?: string | null;
}): string {
  const params = new URLSearchParams({ token: input.tokenHash, type: input.type });
  if (input.redirectTo) params.set('redirect_to', input.redirectTo);
  return `${input.supabaseUrl.replace(/\/+$/, '')}/auth/v1/verify?${params.toString()}`;
}

/**
 * The page URL for a link that arrived in the old shape (a GET on a callback
 * with `token_hash`, or GoTrue's `/auth/confirm` adapter). Old emails keep
 * working, through the button.
 */
export function emailLinkPageUrl(input: {
  origin: string;
  tokenHash: string;
  type: string;
  redirectTo: string;
}): URL {
  const url = new URL(EMAIL_LINK_PATH, input.origin);
  url.searchParams.set('token_hash', input.tokenHash);
  url.searchParams.set('type', input.type);
  url.searchParams.set('redirect_to', input.redirectTo);
  return url;
}
