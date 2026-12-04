/**
 * Product events from the web app. One typed funnel into PostHog — never a
 * bare `posthog.capture` at a call site — so event names stay a closed set and
 * the no-customer-data rule has one enforcement point: kinds, counts, sources
 * and our own route names only. File names, paths, URLs, titles, prompts and
 * anything a customer typed never go in properties.
 *
 * Business events that must not be lost to an ad blocker (account created,
 * project created, session created, message sent, checkout started, paid) are captured by the
 * API with the same distinct id (the Supabase user id). See
 * apps/api/src/shared/product-analytics.ts.
 */

import { getPostHog } from '@/lib/analytics/posthog-client';

/** Session panel and conversation UI, reported by `@kortix/ui` through setUiTelemetry. */
export const PANEL_EVENTS = [
  'panel_opened',
  'ready_chip_shown',
  'ready_chip_clicked',
  'deliverable_opened',
  'deliverable_downloaded',
  'deliverable_link_copied',
  'app_send_to_agent_clicked',
  'present_opened',
  'app_opened_new_tab',
  'image_copied',
  'panel_mode_switched',
  'conversation_density_switched',
  'genui_block',
] as const;

/** Acquisition journey in the browser: marketing CTA → auth. Checkout and payment are API events. */
export const JOURNEY_EVENTS = [
  /** A sign-up call to action on a marketing page. `location`: page path. */
  'cta_signup_clicked',
  /** The browser landed after a finished sign-up or sign-in. `kind`, `method`. */
  'auth_completed',
  /**
   * The setup prompt went to the clipboard (Loopmaxxing's copy buttons). `template`: the
   * template the prompt names, else `none`. `method`: `button` or `key` (the page's C key).
   * `location`: page path. The CLI's `setup_started` is the next step of the funnel.
   */
  'setup_prompt_copied',
] as const;

/** How fast the app shows its data, by country (PostHog adds it). See lib/analytics/screen-timing.ts. */
export const PERFORMANCE_EVENTS = [
  /**
   * A screen shows its data. `screen`: route template. `duration_ms`. `navigation`: `load`
   * (from the browser's navigation start) or `route` (from the in-app route change).
   * `fetches`: React Query fetches it took.
   */
  'screen_ready',
] as const;

/**
 * The billing modal (`features/billing/global-upgrade-modal.tsx`). The web often
 * refuses a blocked send itself and never calls the API, so `billing_gate_hit`
 * alone misses most blocks. Payments are API events.
 */
export const BILLING_EVENTS = [
  /**
   * The modal showed, once per open, when its view is known. `view`: plans | subscribe |
   * raise | plan | topup | payment_failed | member. `trigger`: what opened it
   * (`UpgradeTrigger`, else `unknown`). `billing_state`. `account_id` when known.
   */
  'billing_modal_shown',
  /**
   * A control in the modal was pressed. `action`: subscribe | raise | cut | keep |
   * continue_free | talk_to_sales | update_card | top_up_instead | switch_to_monthly |
   * copy_owner_link | portal. `view`, `trigger`, `billing_state`, `account_id`, and
   * `amount_usd` for a plan amount.
   */
  'billing_modal_clicked',
] as const;

export type PanelEvent = (typeof PANEL_EVENTS)[number];
export type JourneyEvent = (typeof JOURNEY_EVENTS)[number];
export type PerformanceEvent = (typeof PERFORMANCE_EVENTS)[number];
export type BillingEvent = (typeof BILLING_EVENTS)[number];
export type AnalyticsEvent = PanelEvent | JourneyEvent | PerformanceEvent | BillingEvent;

export function track(
  event: AnalyticsEvent,
  properties?: Record<string, string | number | boolean>,
  options?: {
    /**
     * The page may navigate away next (a Stripe redirect): send now, by beacon,
     * instead of in the next batch, which the navigation would drop.
     */
    beforeNavigation?: boolean;
  },
): void {
  if (typeof window === 'undefined') return;
  const sendNow = options?.beforeNavigation ? { send_instantly: true, transport: 'sendBeacon' as const } : undefined;
  getPostHog()
    .then((posthog) => posthog?.capture(event, properties, sendNow))
    .catch(() => {
      // Telemetry must never take a feature down with it.
    });
}
