/**
 * The gateway's refusal when every account in reach is held by a person (`account-routing.ts`
 * `accountHold`): all paused, or each at the usage limit set on it. The fix is in Models →
 * Providers, never "connect an account": the accounts are connected.
 */
import { GatewayResolutionError } from '@kortix/llm-gateway';
import type { AccountsHeldBy } from './account-resource';

/** "3 hours", "2 days": when the first held account serves again. */
export function waitText(seconds: number): string {
  const hours = seconds / 3600;
  // Rounded: a floor read 4 days less a few seconds as "3 days".
  return hours >= 48 ? `${Math.round(hours / 24)} days`
    : hours >= 2 ? `${Math.round(hours)} hours`
    : `${Math.ceil(seconds / 60)} minutes`;
}

/**
 * A refusal because people paused or limited the accounts. It names no account, so any caller
 * may read it, and the turn gate shows it instead of "connect your subscription".
 */
export class AccountsHeldError extends GatewayResolutionError {
  constructor(
    readonly heldBy: AccountsHeldBy,
    ...args: ConstructorParameters<typeof GatewayResolutionError>
  ) {
    super(...args);
  }
}

/**
 * `subject` names the accounts, plural: "All selected Claude accounts". Null when the wait is
 * not a person's hold (a provider rest), so the caller keeps its own cooldown message.
 */
export function accountsHeldError(
  subject: string,
  wait: { heldBy?: AccountsHeldBy; retryAfterSeconds?: number },
): AccountsHeldError | null {
  if (wait.heldBy === 'paused') {
    return new AccountsHeldError('paused', 'provider_not_connected', `${subject} are paused.`,
      'Resume one under Models → Providers, or choose another model.');
  }
  if (wait.heldBy !== 'limit') return null;
  const seconds = wait.retryAfterSeconds;
  const back = seconds === undefined ? '' : ` The first is back in ${waitText(seconds)}.`;
  // A short wait is worth a retry; a plan window's reset is not.
  const retry = seconds !== undefined && seconds <= 60 ? seconds : undefined;
  return new AccountsHeldError('limit', 'provider_pool_rate_limited',
    `${subject} reached the usage limit set on them in Kortix.${back}`,
    'Raise or remove the limit under Models → Providers, or choose another model.', retry, seconds);
}
