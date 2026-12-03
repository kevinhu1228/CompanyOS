/**
 * Which triggers hear an App. Two shapes do: a `type: app` trigger naming it
 * (kept for kortix.yaml entries and rows written before Event triggers), and an
 * Event trigger (`type: log`) whose event types name the App (`app.<slug>.…`).
 * The silence alert, the crash alert, test events and heartbeats all ask here,
 * so both shapes get every App feature.
 */
import { projectTriggerRuntime } from '@kortix/db';
import { sql, type SQL } from 'drizzle-orm';
import { typeSegment } from '../events/producers';
import type { GitTriggerSpec } from '../trigger-types';
import { isAppPlatformEventName } from './app-platform-events';
import { listenedApp } from './app-event-types';

/** The suffixes of Kortix's own reports about an App (`kortix.app.silent` → `app.<slug>.silent`). */
const PLATFORM_SUFFIXES = ['silent', 'recovered', 'crashed'];

/** True when the trigger hears this App. */
export function hearsApp(spec: GitTriggerSpec, appSlug: string): boolean {
  if (spec.type === 'app') return spec.app === appSlug;
  return spec.type === 'log' && listenedApp(spec) === typeSegment(appSlug);
}

/**
 * A repair trigger hears only Kortix's reports about its App (`kortix.app.*`),
 * never the App itself: no silence window or crash alert applies to it, and an
 * App's own event never reaches it.
 */
export function hearsOnlyKortix(spec: GitTriggerSpec): boolean {
  if (spec.type === 'app') return isAppPlatformEventName(String(spec.filter?.['event.name'] ?? ''));
  const types = spec.log?.types ?? [];
  return types.length > 0 && types.every((type) => PLATFORM_SUFFIXES.some((suffix) => /^app\.[a-z0-9_-]+\.[a-z]+$/.test(type) && type.endsWith(`.${suffix}`)));
}

/** SQL: a `project_trigger_runtime` row that hears this App, in either shape. */
export function hearsAppSql(appSlug: string): SQL {
  const prefix = `app.${typeSegment(appSlug)}.`;
  return sql`((${projectTriggerRuntime.triggerType} = 'app' and ${projectTriggerRuntime.scheduleSpec}->>'app' = ${appSlug})
    or (${projectTriggerRuntime.triggerType} = 'log' and starts_with(${projectTriggerRuntime.scheduleSpec}->'log'->'types'->>0, ${prefix})))`;
}
