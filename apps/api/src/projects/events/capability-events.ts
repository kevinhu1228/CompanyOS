/**
 * Every event type whose audience is a capability grant (`perm:<action>`),
 * and that action. A leaf module: the producers build their grant from here
 * (`capabilityAudience`), and both checks on trigger sources read the same
 * list through `capabilitiesSourceNeeds`, and the same delivery-safe fields
 * (`DELIVERY_SAFE_TRIGGER_FIELDS`): the trigger routes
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

/**
 * The trigger fields that cannot change which events a trigger hears, or
 * where and how a run delivers what it heard. One row per field: its trigger
 * PATCH key (lib/trigger-source-access.ts `DELIVERY_SAFE_PATCH_KEYS`) and its
 * field in a kortix.yaml trigger entry as `normalizeTriggerEntry` leaves it
 * (change-request-policy.ts `requiredManifestActions`). A PATCH or a merge
 * that changes only these skips the source check. `enabled` only when it does
 * not turn the trigger on (`triggerEntryEnabled`): turning a trigger on
 * starts what creating it does.
 */
export const DELIVERY_SAFE_TRIGGER_FIELDS: ReadonlyArray<{ patchKey: string; manifestField: string; reason: string }> = [
  { patchKey: 'enabled', manifestField: 'enabled', reason: 'turns runs off; turning them on is checked as a create is' },
  { patchKey: 'name', manifestField: 'name', reason: 'the label people read; no run reads it' },
  { patchKey: 'timezone', manifestField: 'timezone', reason: 'when a schedule fires; it selects no event and no recipient' },
  { patchKey: 'max_runs_per_hour', manifestField: 'max_runs_per_hour', reason: 'how many runs may start; it selects no event and no recipient' },
  { patchKey: 'max_runs_per_day', manifestField: 'max_runs_per_day', reason: 'how many runs may start; it selects no event and no recipient' },
  { patchKey: 'hard_run_caps', manifestField: 'hard_run_caps', reason: 'how many runs may start; it selects no event and no recipient' },
];

/**
 * Is a kortix.yaml trigger entry's `enabled` value on? The trigger parser's
 * rule (trigger-entry.ts): a boolean, a number other than 0, or
 * `true|1|yes|on` is on; `false|0|no|off` is off; anything else, and absent,
 * is on.
 */
export function triggerEntryEnabled(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
    if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  }
  return true;
}
