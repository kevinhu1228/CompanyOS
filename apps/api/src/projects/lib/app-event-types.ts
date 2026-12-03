/**
 * The event types of an App's events. An App's event is recorded as
 * `app.<slug>.<name>` (events/producers.ts `appEvent`); a trigger hears one App
 * when every type it names belongs to that App.
 */
import { typeSegment, typeSegments } from '../events/producers';
import type { GitTriggerSpec } from '../trigger-types';

/** The event type an App trigger hears: one event name, or every event of the App (`app.<slug>.*`). */
export function appEventTypeGlob(appSlug: string, name?: string | null): string {
  const app = typeSegment(appSlug);
  if (!name || name === '*') return `app.${app}.*`;
  return `app.${app}.${typeSegments(name.replace(/^kortix\.app\./, ''))}`;
}

/** The App a trigger hears: a `type: app` trigger's, or the one App every event type it names belongs to. */
export function listenedApp(spec: Pick<GitTriggerSpec, 'app' | 'log'>): string | null {
  if (spec.app) return spec.app;
  const apps = new Set((spec.log?.types ?? []).map((type) => /^app\.([a-z0-9_-]+)\./.exec(type)?.[1] ?? null));
  return apps.size === 1 ? [...apps][0] ?? null : null;
}
