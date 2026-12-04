/**
 * Which subscription account (a Claude or ChatGPT login) a session's model call uses first.
 *
 * A session stays on one account: the provider's prompt cache belongs to the account, so a
 * session that hops accounts pays its whole context again on every hop (and a plan's usage is
 * easier to read when one session draws on one account). It moves only when its account cannot
 * serve well: resting after a limit (the caller already left those out), limited by the
 * provider, or close to the end of a plan window. It then moves to the account with the most
 * headroom, and stays there.
 *
 * Headroom is the account's stored plan usage (`account_secret_resources.usage`, reported from
 * every response's headers): the fullest window that has not reset yet. An account with no
 * usage on record counts as empty. An exhausted account still goes last rather than nowhere:
 * the stored usage can be stale, and the provider is the one that refuses.
 */
import { isBlockingWindow, type SubscriptionUsage } from '@kortix/llm-gateway';

/** At or above this share of any open window, a session leaves the account when another has room. */
export const LEAVE_AT_PERCENT = 95;

export interface Headroom {
  /** The fullest open window, 0–100. */
  usedPercent: number;
  /** The provider refuses the account, or a window is spent. */
  exhausted: boolean;
}

function isUsage(value: unknown): value is SubscriptionUsage {
  return !!value && typeof value === 'object' && Array.isArray((value as { windows?: unknown }).windows);
}

/**
 * Windows that say nothing about the plan a model call draws on: code review,
 * paid extra usage, and a ChatGPT model's own limit (`model_*`). The usage
 * endpoint stores them for display; routing reads the plan windows only.
 */
const NOT_ROUTED = /^(?:code_review|extra_usage|model_)/;

/** The account's headroom now. A window whose reset time passed counts as empty. */
export function headroom(usage: unknown, now = Date.now()): Headroom {
  if (!isUsage(usage)) return { usedPercent: 0, exhausted: false };
  let usedPercent = 0;
  let openSpent = false;
  for (const window of usage.windows) {
    if (NOT_ROUTED.test(window.id)) continue;
    const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
    if (Number.isFinite(reset) && reset <= now) continue;
    const used = Number.isFinite(window.used_percent) ? window.used_percent : 0;
    usedPercent = Math.max(usedPercent, used);
    if (used >= 100) openSpent = true;
  }
  // `limited` holds until a window resets: once every window it named reset, it is stale.
  // A display-only window (no reset, or its own allowance) never keeps a plan refusal alive.
  const limited = usage.limited && usage.windows.some((window) => {
    if (NOT_ROUTED.test(window.id)) return false;
    const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
    return !Number.isFinite(reset) || reset > now;
  });
  return { usedPercent, exhausted: limited || openSpent };
}

/**
 * Why an account a person controls does not serve now. `paused`: a person paused it, until
 * someone resumes it. `limit`: an open plan window reached the usage limit set on the account
 * (`usage_limit_percent`); it serves again when the last such window resets (`untilMs`, null
 * when the provider gave no reset time). The provider's own refusals are not holds: they rest
 * the account (`cooldown_until`) and stay last in `routeAccounts`.
 */
export type AccountHold = { kind: 'paused' } | { kind: 'limit'; untilMs: number | null };

export function accountHold(
  account: { pausedAt: Date | null; usageLimitPercent: number | null; usage?: unknown },
  now = Date.now(),
): AccountHold | null {
  if (account.pausedAt) return { kind: 'paused' };
  const limit = account.usageLimitPercent;
  if (!limit || !isUsage(account.usage)) return null;
  let held = false;
  let untilMs: number | null = 0;
  for (const window of account.usage.windows) {
    // The plan's own windows, as the account list shows them: a model's own weekly window
    // (`seven_day_opus`) does not stop the plan's other models, so it never holds the account.
    if (!isBlockingWindow(window.id)) continue;
    const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
    if (Number.isFinite(reset) && reset <= now) continue;
    if (!(Number.isFinite(window.used_percent) && window.used_percent >= limit)) continue;
    held = true;
    untilMs = untilMs === null || !Number.isFinite(reset) ? null : Math.max(untilMs, reset);
  }
  return held ? { kind: 'limit', untilMs } : null;
}

export interface RoutedAccounts<T> {
  /** The accounts to try, in order. */
  ordered: T[];
  /** The account the session is on after this call: the first of `ordered`. */
  pin: string | undefined;
}

/**
 * Order the accounts ready to serve (none resting) for one call. `pinned` is the account the
 * session used last. Ties keep the caller's order (the session's selection order, or oldest
 * first for shared accounts), so the result is stable.
 */
export function routeAccounts<T extends { secretId: string; usage?: unknown }>(
  ready: readonly T[],
  pinned: string | undefined,
  now = Date.now(),
): RoutedAccounts<T> {
  if (ready.length === 0) return { ordered: [], pin: undefined };
  const scored = ready.map((account, index) => ({ account, index, ...headroom(account.usage, now) }));
  const byHeadroom = [...scored].sort((a, b) =>
    Number(a.exhausted) - Number(b.exhausted) || a.usedPercent - b.usedPercent || a.index - b.index);
  const best = byHeadroom[0]!;
  const current = scored.find((entry) => entry.account.secretId === pinned);
  // Stay unless the pinned account is spent, or nearly spent while another has room.
  const stay = current && !current.exhausted &&
    (current.usedPercent < LEAVE_AT_PERCENT || best.exhausted || best.usedPercent >= LEAVE_AT_PERCENT);
  const first = stay ? current : best;
  const ordered = [first.account, ...byHeadroom.filter((entry) => entry !== first).map((entry) => entry.account)];
  return { ordered, pin: first.account.secretId };
}
