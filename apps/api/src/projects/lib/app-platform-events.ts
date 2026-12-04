/**
 * Events Kortix writes about an App, so an agent can repair it:
 * - `kortix.app.silent`: a trigger's `expect_event_within` passed with no event;
 * - `kortix.app.recovered`: the App posted again, or its machine runs again;
 * - `kortix.app.crashed`: an always-on App's process stopped 3 times in an hour.
 * One reaches only a `type: app` trigger whose event is that exact name
 * (`on: { event: kortix.app.silent, app: <slug> }`), never `event: "*"`, and
 * it never counts as the App posting.
 */
export const APP_PLATFORM_EVENTS = ['kortix.app.silent', 'kortix.app.recovered', 'kortix.app.crashed'] as const;
export type AppPlatformEventName = (typeof APP_PLATFORM_EVENTS)[number];

export function isAppPlatformEventName(name: string): name is AppPlatformEventName {
  return (APP_PLATFORM_EVENTS as readonly string[]).includes(name);
}
