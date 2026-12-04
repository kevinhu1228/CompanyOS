// Parsing + link building for the Supabase "send email" auth hook payload.
// Kept separate from the route so every branch is unit-testable without HTTP.
import { createHash } from 'node:crypto';

import { config } from '../../config';
import type { AuthEmailActionType } from './templates';

export interface SendEmailHookPayload {
  user?: { email?: string; new_email?: string | null };
  email_data?: {
    token?: string;
    token_hash?: string;
    token_new?: string;
    token_hash_new?: string;
    redirect_to?: string;
    email_action_type?: string;
    site_url?: string;
  };
}

export interface ParsedAuthEmail {
  recipient: string;
  actionType: AuthEmailActionType;
  actionUrl: string;
  token: string;
}

const ACTION_TYPES: readonly AuthEmailActionType[] = [
  'signup',
  'invite',
  'magiclink',
  'recovery',
  'email_change',
  'email_change_current',
  'email_change_new',
  'reauthentication',
];

function asActionType(raw: string | undefined): AuthEmailActionType | null {
  const value = (raw || '').toLowerCase() as AuthEmailActionType;
  return ACTION_TYPES.includes(value) ? value : null;
}

/**
 * The web app that serves `/auth/email-link`. Never GoTrue's `site_url`: the
 * hosted project sends its own API origin there (`https://<ref>.supabase.co`),
 * which serves no such page. 2026-12-03 on dev, every link pointed at it.
 */
export function authEmailLinkWebAppUrl(): string {
  return (config.FRONTEND_URL || '').trim();
}

/**
 * The `type` the web app's `verifyOtp({ token_hash, type })` takes. Both
 * halves of an email change verify as `email_change`.
 */
function verifyType(actionType: AuthEmailActionType): string {
  return actionType === 'email_change_current' || actionType === 'email_change_new'
    ? 'email_change'
    : actionType;
}

function parseHttpUrl(value: string | undefined): URL | null {
  const url = value ? URL.parse(value) : null;
  return url && (url.protocol === 'https:' || url.protocol === 'http:') ? url : null;
}

/** 16 hex characters of SHA-256 over the address: the web app's `kortix-auth-link` cookie value. */
export function emailLinkRecipientHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * Every auth email links to the web app's `/auth/email-link` page, never to a
 * URL that spends the token on GET. Mail scanners (Defender Safe Links,
 * Mimecast, Proofpoint) open every link before the recipient does; a GET that
 * verified spent the token, and the six-digit code in the same email (the
 * same GoTrue token) then failed with `otp_expired`. The page spends the
 * token only on its button's POST (apps/web/src/lib/auth/email-link.ts).
 *
 * The page lives on the origin the browser asked from when GoTrue's
 * `redirect_to` is the same site as the web app (apex or www, any port), so
 * the session cookies land where the visitor is. Any other target (the
 * native app's `kortix://`, an SDK host) passes through `redirect_to`; the
 * page then hands it to GoTrue's verify URL after the click.
 */
export function buildEmailLinkUrl(input: {
  webAppUrl: string;
  tokenHash: string;
  actionType: AuthEmailActionType;
  redirectTo?: string;
  recipient: string;
}): string | null {
  const site = parseHttpUrl(input.webAppUrl);
  if (!site) return null;
  const target = parseHttpUrl(input.redirectTo);
  const sameSite =
    target !== null &&
    target.protocol === site.protocol &&
    target.hostname.replace(/^www\./, '') === site.hostname.replace(/^www\./, '');
  const link = new URL('/auth/email-link', sameSite ? target.origin : site.origin);
  link.searchParams.set('token_hash', input.tokenHash);
  link.searchParams.set('type', verifyType(input.actionType));
  if (input.redirectTo) link.searchParams.set('redirect_to', input.redirectTo);
  link.searchParams.set('e', emailLinkRecipientHash(input.recipient));
  return link.toString();
}

/**
 * Normalize the hook payload into everything needed to render and address one
 * email. Returns a reason string instead of throwing so the route can answer
 * with a precise 400.
 */
export function parseSendEmailHookPayload(
  payload: SendEmailHookPayload,
  webAppUrl: string,
): { ok: true; email: ParsedAuthEmail } | { ok: false; reason: string } {
  const data = payload.email_data;
  if (!data) return { ok: false, reason: 'missing email_data' };

  const actionType = asActionType(data.email_action_type);
  if (!actionType) {
    return { ok: false, reason: `unsupported email_action_type "${data.email_action_type ?? ''}"` };
  }

  // A change of address confirms from the NEW mailbox with its own token; every
  // other action (including the confirmation sent to the current address)
  // confirms from the address already on the account.
  const usesNewAddress = actionType === 'email_change_new';
  const recipient = (
    usesNewAddress ? payload.user?.new_email || payload.user?.email : payload.user?.email
  )?.trim();
  if (!recipient) return { ok: false, reason: 'missing user email' };

  const token = (usesNewAddress ? data.token_new || data.token : data.token)?.trim() || '';
  if (actionType === 'reauthentication') {
    if (!token) return { ok: false, reason: 'missing token' };
    return { ok: true, email: { recipient, actionType, actionUrl: '', token } };
  }

  const tokenHash = (
    usesNewAddress ? data.token_hash_new || data.token_hash : data.token_hash
  )?.trim();
  if (!tokenHash) return { ok: false, reason: 'missing token_hash' };

  const actionUrl = buildEmailLinkUrl({
    webAppUrl,
    tokenHash,
    actionType,
    redirectTo: data.redirect_to || undefined,
    recipient,
  });
  if (!actionUrl) return { ok: false, reason: 'no web app URL configured' };
  return { ok: true, email: { recipient, actionType, actionUrl, token } };
}
