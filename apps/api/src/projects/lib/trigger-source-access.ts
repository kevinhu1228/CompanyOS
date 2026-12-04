/**
 * What a caller must hold to store a trigger source: the one check that
 * `POST /triggers`, `PATCH /triggers/{slug}` (kortix.yaml triggers) and the
 * runtime trigger routes (`routes/runtime-triggers.ts`) run on a source.
 *
 * Its own module, not a route file: a route module never imports another one.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { globMatches } from '../../events/envelope';
import { CAPABILITY_EVENTS } from '../events/capability-events';
import type { GitTriggerSpec } from '../triggers';
import { assertProjectCapability, type loadProjectForUser } from './access';
import { readableCr } from './change-request-read';

type SourceSpec = Pick<GitTriggerSpec, 'type' | 'log' | 'changeRequest'>;

/**
 * The actions a trigger with this source needs: one per capability event it
 * can match. Type `change_request` fires on `change_request.merged`. Type
 * `log` matches on the event type first; its source and subject globs are
 * not read here, so a type pattern that can match counts.
 */
export function capabilitiesSourceNeeds(spec: SourceSpec): string[] {
  const needs = new Set<string>();
  if (spec.type === 'change_request') needs.add(CAPABILITY_EVENTS['change_request.merged']);
  if (spec.type === 'log' && spec.log) {
    for (const [type, action] of Object.entries(CAPABILITY_EVENTS)) {
      if (spec.log.types.some((pattern) => globMatches(pattern, type))) needs.add(action);
    }
  }
  return [...needs];
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/**
 * Null when the caller may store `spec`'s source; else the 400 to answer.
 *
 * `declared`: a kortix.yaml trigger. It has no owner, and at fire time it
 * reads every capability grant (`handlerMayRead`, events/visibility.ts): its
 * writer must hold each action `capabilitiesSourceNeeds` names. Without one:
 * throws the 403 that names it. A runtime trigger has an owner, whose own
 * capabilities decide each delivery: it needs none here.
 *
 * A named change request must be one the caller may read, as GET reads it.
 * One it may not read (or no `project.gitops.read` at all) answers exactly as
 * an unknown id. The canonical id replaces the one the caller sent, so a
 * `#12` or `12` matches the merge's `cr_id`.
 */
export async function triggerSourceProblem(
  c: Context,
  loaded: Loaded,
  spec: SourceSpec,
  opts: { declared: boolean },
): Promise<{ status: 400; error: string } | null> {
  if (opts.declared) {
    for (const action of capabilitiesSourceNeeds(spec)) {
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, action);
    }
  }
  const crId = spec.type === 'change_request' ? spec.changeRequest?.crId : null;
  if (!crId) return null;
  const cr = await readableCr(c, loaded, crId).catch((error: unknown) => {
    if (error instanceof HTTPException && error.status === 403) return null;
    throw error;
  });
  if (!cr) return { status: 400, error: `Change request "${crId}" was not found in this project.` };
  spec.changeRequest = { ...spec.changeRequest!, crId: cr.crId };
  return null;
}
