/**
 * What a caller must hold to store a trigger source: the one check that
 * `POST /triggers`, `PATCH /triggers/{slug}` (kortix.yaml triggers) and the
 * runtime trigger routes (`routes/runtime-triggers.ts`) run on a source.
 *
 * Its own module, not a route file: a route module never imports another one.
 */
import type { Context } from 'hono';
import { capabilitiesSourceNeeds } from '../events/capability-events';
import type { GitTriggerSpec } from '../triggers';
import { assertProjectCapability, type loadProjectForUser } from './access';
import { readableCr } from './change-request-read';

type SourceSpec = Pick<GitTriggerSpec, 'type' | 'log' | 'changeRequest'>;

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/**
 * The trigger PATCH keys that cannot change which events a trigger hears, or
 * where and how a run delivers what it heard. A PATCH of only these keys skips
 * the source check (`patchNeedsSourceCheck`). Every other key (the prompt, the
 * agent, the target, a session field, the filter, the Space) decides where a
 * merge's payload goes, so the trigger it leaves is checked as a create is.
 */
export const DELIVERY_SAFE_PATCH_KEYS: Readonly<Record<string, string>> = {
  enabled: 'turns runs on or off; a run that starts still goes where the trigger sends it',
  name: 'the label people read; no run reads it',
  timezone: 'when a schedule fires; it selects no event and no recipient',
  max_runs_per_hour: 'how many runs may start; it selects no event and no recipient',
  max_runs_per_day: 'how many runs may start; it selects no event and no recipient',
  hard_run_caps: 'how many runs may start; it selects no event and no recipient',
};

/** True when a trigger PATCH with this body must check its source (`triggerSourceProblem`). */
export function patchNeedsSourceCheck(body: Record<string, unknown>): boolean {
  return Object.keys(body).some((key) => !Object.hasOwn(DELIVERY_SAFE_PATCH_KEYS, key));
}

/**
 * Null when the caller may store `spec`'s source; else the 400 to answer.
 *
 * Its writer must hold each action `capabilitiesSourceNeeds` names. Without
 * one: throws the 403 that names it. Every trigger, kortix.yaml or runtime:
 * delivery does not stand in for it. A kortix.yaml handler has no owner and
 * reads every capability grant (`handlerMayRead`, events/visibility.ts), and a
 * merge whose origin is a private or Space session is addressed to that
 * session, which a runtime trigger's owner may open without
 * `project.gitops.read`.
 *
 * A named change request must be one the caller may read, as GET reads it.
 * One it may not read answers exactly as an unknown id. A caller without
 * `project.gitops.read` gets the loop's 403 for any id, known or not. The canonical id replaces the one the caller sent, so a
 * `#12` or `12` matches the merge's `cr_id`.
 */
export async function triggerSourceProblem(
  c: Context,
  loaded: Loaded,
  spec: SourceSpec,
): Promise<{ status: 400; error: string } | null> {
  for (const action of capabilitiesSourceNeeds(spec)) {
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, action);
  }
  const crId = spec.type === 'change_request' ? spec.changeRequest?.crId : null;
  if (!crId) return null;
  // `readableCr` asks `project.gitops.read` again; the loop above asked it.
  const cr = await readableCr(c, loaded, crId);
  if (!cr) return { status: 400, error: `Change request "${crId}" was not found in this project.` };
  spec.changeRequest = { ...spec.changeRequest!, crId: cr.crId };
  return null;
}
