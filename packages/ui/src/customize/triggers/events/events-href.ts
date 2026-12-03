/**
 * Where the Events page lives: `/workspaces/<id>/admin/events`, and
 * `?event=<id>` for one open event. Every link to an event (a run row, a
 * session started by an event, a cause or an effect, a trigger's health)
 * is built here.
 */

import { uiRoutes } from '../../../lib/routes';

/**
 * The `?view=` value of the old Events tab on the Triggers page. A link that
 * still carries it redirects to the Events page (`legacyEventsRedirect`).
 */
export const EVENTS_VIEW = 'events';

/** The Events page, opened at one event when `eventId` is set. Null when the host has no admin route. */
export function workspaceEventHref(projectId: string, eventId?: string | null): string | null {
  const query = new URLSearchParams();
  if (eventId) query.set('event', eventId);
  const qs = query.toString();
  return uiRoutes().admin(projectId, qs ? `events?${qs}` : 'events');
}

/** The Events page filtered to these type globs: where "no matching event yet" sends a person to look. */
export function workspaceEventsOfTypesHref(projectId: string, types: readonly string[]): string | null {
  const query = new URLSearchParams();
  if (types.length > 0) query.set('types', types.join(', '));
  const qs = query.toString();
  return uiRoutes().admin(projectId, qs ? `events?${qs}` : 'events');
}

/**
 * Where an old Triggers link with `?view=events` goes now: the Events page,
 * with the same filters and open event. Null for any other Triggers link.
 */
export function legacyEventsRedirect(projectId: string, search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.get('view') !== EVENTS_VIEW) return null;
  params.delete('view');
  // `?id=` and `?tab=` are the Triggers page's own (the open trigger); they do not travel.
  for (const key of ['id', 'tab', 't', 'type']) params.delete(key);
  const qs = params.toString();
  return uiRoutes().admin(projectId, qs ? `events?${qs}` : 'events');
}
