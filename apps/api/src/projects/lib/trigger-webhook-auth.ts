import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeString } from './serializers';

/**
 * Who asked for this fire. `monitor` is the third trigger type's source:
 * the observer draining a monitor event
 * off `project_monitor_events`. It rides the identical downstream path as
 * `cron` — the session it mints is stamped `trigger:monitor`. `reminder` is a
 * session reminder's fire (`lib/session-reminders.ts`); it only re-prompts a session.
 * `change_request` is a merged change request (`lib/runtime-triggers.ts`).
 */
export type TriggerFireSource = 'cron' | 'webhook' | 'manual' | 'monitor' | 'reminder' | 'event' | 'app' | 'change_request' | 'log';

export function normalizeSignatureHeader(value: string | null): string | null {
  const header = normalizeString(value);
  if (!header) return null;
  return header.startsWith('sha256=') ? header.slice('sha256='.length) : header;
}

/** How far a signed delivery's `X-Kortix-Timestamp` may be from now (KRTX-4098). */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

/**
 * Whether `X-Kortix-Timestamp` (epoch seconds) is present and inside the
 * tolerance. Signature auth requires it, so a captured delivery stops verifying
 * once its timestamp ages out (KRTX-4098, CWE-294).
 */
export function webhookTimestampFresh(timestamp: string | null | undefined, nowMs = Date.now()): boolean {
  if (!timestamp || !timestamp.trim()) return false;
  const seconds = Number(timestamp);
  return Number.isFinite(seconds) && Math.abs(nowMs / 1000 - seconds) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
}

/**
 * Why `X-Kortix-Timestamp` is refused, or null when it is fresh: `expired`
 * (more than the tolerance old, the replay case) or `out_of_tolerance` (ahead
 * of now, or not a number). Callers record the reason on the rejected run.
 */
export function webhookTimestampProblem(
  timestamp: string | null | undefined,
  nowMs = Date.now(),
): 'missing' | 'expired' | 'out_of_tolerance' | null {
  if (!timestamp || !timestamp.trim()) return 'missing';
  if (webhookTimestampFresh(timestamp, nowMs)) return null;
  const seconds = Number(timestamp);
  return Number.isFinite(seconds) && seconds < nowMs / 1000 ? 'expired' : 'out_of_tolerance';
}

/**
 * HMAC-SHA256 of `<timestamp>.<body>`: the signature covers the freshness
 * stamp, so a captured signature cannot be paired with a newer timestamp.
 */
export function verifyWebhookSignature(
  rawBody: string,
  timestamp: string | null,
  secret: string,
  signatureHeader: string | null,
  nowMs = Date.now(),
) {
  const signature = normalizeSignatureHeader(signatureHeader);
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature) || !webhookTimestampFresh(timestamp, nowMs)) return false;

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const actualBuffer = Buffer.from(signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * A delivery from a GitHub repository or App webhook: GitHub signs the raw
 * body alone (X-Hub-Signature-256) and sends no X-Kortix-Timestamp. A request
 * that carries any Kortix signing header is a Kortix delivery, never this.
 */
export function githubNativeDelivery(header: (name: string) => string | undefined): boolean {
  return Boolean(
    header('x-hub-signature-256')?.trim() &&
      header('x-github-event')?.trim() &&
      header('x-github-delivery')?.trim() &&
      !header('x-kortix-timestamp')?.trim() &&
      !header('x-kortix-signature')?.trim(),
  );
}

/**
 * GitHub's scheme: HMAC-SHA256 of the raw body. It has no freshness stamp,
 * so the route keys the delivery on this signature and never frees the key
 * (webhook-delivery.ts): a captured delivery runs once, ever (KRTX-4098).
 */
export function verifyGithubWebhookSignature(rawBody: string, secret: string, signatureHeader: string | null): boolean {
  const signature = normalizeSignatureHeader(signatureHeader);
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
}

// Pull a static shared-secret token from a webhook request's headers, for
// sources that can't HMAC-sign the body (e.g. Better Stack error webhooks, which
// only allow custom headers / basic auth). Order: X-Kortix-Token, then
// Authorization (Bearer <token> or Basic <base64(user:token)> → password).
export function extractWebhookToken(
  kortixToken: string | null | undefined,
  authorization: string | null | undefined,
): string | null {
  if (kortixToken && kortixToken.trim()) return kortixToken.trim();
  if (authorization && authorization.trim()) {
    const trimmed = authorization.trim();
    const sep = trimmed.indexOf(' ');
    const scheme = (sep === -1 ? trimmed : trimmed.slice(0, sep)).toLowerCase();
    const value = sep === -1 ? '' : trimmed.slice(sep + 1).trim();
    if (scheme === 'bearer' && value) return value;
    if (scheme === 'basic' && value) {
      try {
        const decoded = Buffer.from(value, 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        const password = colon >= 0 ? decoded.slice(colon + 1) : decoded;
        return password || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Static-token fallback auth (only consulted when no HMAC signature header is
// present). The token must equal the trigger's secret; constant-time compared.
export function verifyWebhookToken(token: string | null, secret: string): boolean {
  if (!token) return false;
  const actual = Buffer.from(token);
  const expected = Buffer.from(secret);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function parseWebhookJsonBody(rawBody: string): unknown {
  if (!rawBody.trim()) return {};
  try {
    return JSON.parse(rawBody);
  } catch {
    return { raw: rawBody };
  }
}

/** The fire payload: the parsed body and three request headers, read through `header`. */
export function webhookPayload(header: (name: string) => string | undefined, rawBody: string) {
  const body = parseWebhookJsonBody(rawBody);
  return {
    body,
    headers: {
      content_type: header('content-type') ?? null,
      user_agent: header('user-agent') ?? null,
      forwarded_for: header('x-forwarded-for') ?? null,
      // GitHub names the event in a header (`issues`, `pull_request`), not the body.
      github_event: header('x-github-event') ?? null,
    },
  };
}
