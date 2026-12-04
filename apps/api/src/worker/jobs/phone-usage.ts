import { runPhoneUsageSweep } from '../../channels/phone/billing';
import { joinTextingCampaign } from '../../channels/phone/numbers';
import { config } from '../../config';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 15 * 60_000;

// Leader only, serial: every 15 minutes, charge Telnyx's detail records of
// phone usage and each number's rent every 30 days (channels/phone/billing.ts),
// and put numbers on the US texting campaign once carriers approved it.
const worker = leaderTimer(async () => {
  // Both ticks report on every pass, so neither looks stalled where only one has work.
  await runWorkerTick('phone-usage', () => (config.KORTIX_BILLING_INTERNAL_ENABLED ? runPhoneUsageSweep() : Promise.resolve(null)));
  const campaign = config.TELNYX_MESSAGING_CAMPAIGN_ID;
  await runWorkerTick('phone-texting-campaign', () => (campaign ? joinTextingCampaign(campaign) : Promise.resolve(0)));
  return INTERVAL_MS;
}, { name: 'phone-usage' });

/** Runs where a phone carrier is configured and there is upkeep: usage to charge, or a texting campaign to join. */
export function startPhoneUsageWorker(): void {
  if (!config.TELNYX_API_KEY || !(config.KORTIX_BILLING_INTERNAL_ENABLED || config.TELNYX_MESSAGING_CAMPAIGN_ID)) return;
  worker.start();
}

export const stopPhoneUsageWorker = worker.stop;
