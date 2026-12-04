/**
 * Every event type whose audience is a capability grant (`perm:<action>`),
 * and that action. A leaf module: the producers build their grant from here
 * (`capabilityAudience`), and the write-time check on trigger sources
 * (lib/trigger-source-access.ts) reads the same list.
 */
import { PROJECT_ACTIONS } from '../../iam/actions';

/**
 * - `change_request.merged`: a request no private session opened
 *   (lib/change-request-triggers.ts).
 * - `handler.failed`: a failed run that has no session
 *   (lib/trigger-execution-run.ts).
 */
export const CAPABILITY_EVENTS = {
  'change_request.merged': PROJECT_ACTIONS.PROJECT_GITOPS_READ,
  'handler.failed': PROJECT_ACTIONS.PROJECT_TRIGGER_READ,
} as const;

export type CapabilityEventType = keyof typeof CAPABILITY_EVENTS;

/** The audience of a `type` event that whoever holds its action may read. */
export function capabilityAudience(type: CapabilityEventType): string[] {
  return [`perm:${CAPABILITY_EVENTS[type]}`];
}
