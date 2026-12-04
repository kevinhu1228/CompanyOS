/**
 * Every event type whose audience is a capability grant (`perm:<action>`),
 * and that action. A leaf module: the producers build their grant from here
 * (`capabilityAudience`), and both checks on trigger sources read the same
 * list through `capabilitiesSourceNeeds`: the trigger routes
 * (lib/trigger-source-access.ts) and the merge gate
 * (change-request-policy.ts `requiredManifestActions`).
 */
import { globMatches } from '../../events/envelope';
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

/** A trigger's source, as `capabilitiesSourceNeeds` reads it (a `GitTriggerSpec` is one). */
export interface TriggerSource {
  type: string;
  log?: { types: readonly string[] } | null;
}

/**
 * The actions a trigger with this source needs: one per capability event it
 * can match. Type `change_request` fires on `change_request.merged`. Type
 * `log` matches on the event type first; its source and subject globs are
 * not read here, so a type pattern that can match counts.
 */
export function capabilitiesSourceNeeds(spec: TriggerSource): string[] {
  const needs = new Set<string>();
  if (spec.type === 'change_request') needs.add(CAPABILITY_EVENTS['change_request.merged']);
  if (spec.type === 'log' && spec.log) {
    for (const [type, action] of Object.entries(CAPABILITY_EVENTS)) {
      if (spec.log.types.some((pattern) => globMatches(pattern, type))) needs.add(action);
    }
  }
  return [...needs];
}

/** The audience of a `type` event that whoever holds its action may read. */
export function capabilityAudience(type: CapabilityEventType): string[] {
  return [`perm:${CAPABILITY_EVENTS[type]}`];
}
