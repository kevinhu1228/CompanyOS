import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { wallet } from '../../billing/wallet';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { creditGateExemptEnv } from '../../router/services/credit-gate-env';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { listAllPhoneNumberRows, phoneRentState, setPhoneRentState } from './numbers';
import { chargedRecordIds, projectOfDetailRecord, recordPhoneUsageCharge } from './store';
import { listTelnyxDetailRecords, TELNYX_BILLED_RECORD_TYPES, type TelnyxDetailRecord } from './telnyx-api';

/**
 * Phone usage is charged 1:1: the wallet takes exactly what Telnyx billed
 * Kortix, never more. The source is Telnyx's own ledger, its detail records:
 * one record per billed item (a text and its parts and carrier fees, a call
 * leg, its media stream, its speech-to-text, its recording), each with its
 * exact cost. A webhook's cost is shown on the row but never charged: it
 * leaves out streaming and speech-to-text, and a text's parts.
 *
 * Each record is charged once, to the workspace whose message or call it is
 * (`phone_usage_charges`, keyed by the record id, which is also the wallet's
 * idempotency key). A record of another environment's number matches no row
 * here and is left to that environment. Usage has already happened when its
 * record lands, so a charge settles (it may take the wallet below zero); the
 * balance gate is before a send, a call or a purchase (`assertPhoneSpendAllowed`).
 *
 * A number's rent is not in the detail records: it is charged at purchase
 * (setup and the first month, as Telnyx quotes the number) and at each 30-day
 * anniversary.
 */

/** Billing is on for Kortix-managed deployments; self-host runs on its own Telnyx key and charges nothing. */
function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

async function charge(input: { projectId: string; amount: number; description: string; key: string }): Promise<boolean> {
  if (!billingOn()) return true;
  if (!(input.amount > 0)) return true;
  const accountId = await accountKeyOfWorkspace(input.projectId);
  if (!accountId) return false;
  await settleAndCheckAutoTopup({
    accountId,
    amount: Math.round(input.amount * 1e6) / 1e6,
    description: input.description,
    kind: 'usage',
    key: { request: input.key },
  });
  return true;
}

/** Refuse a send, a call or a purchase when the workspace's wallet is empty. */
export async function assertPhoneSpendAllowed(projectId: string): Promise<string | null> {
  if (!billingOn()) return null;
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return 'the workspace has no billing account';
  const balance = await wallet.balance(accountId).catch(() => null);
  if (balance && balance.balance <= 0) return 'the workspace has no credits left: add credits to text or call';
  return null;
}

const RECORD_LABEL: Record<TelnyxDetailRecord['recordType'], string> = {
  messaging: 'text message',
  'call-control': 'call',
  'media-streaming': 'live call audio',
  'speech-to-text': 'call transcription',
  recording: 'call recording',
};

/** Charge one detail record to its workspace, once. */
export async function chargeDetailRecord(record: TelnyxDetailRecord): Promise<'charged' | 'unmatched' | 'free'> {
  if (!(record.cost > 0)) return 'free';
  const projectId = await projectOfDetailRecord(record);
  if (!projectId) return 'unmatched';
  const charged = await charge({
    projectId,
    amount: record.cost,
    description: `Phone: ${RECORD_LABEL[record.recordType]}`,
    key: `phone:${record.recordType}:${record.id}`,
  });
  if (!charged) return 'unmatched';
  await recordPhoneUsageCharge({
    recordId: record.id,
    recordType: record.recordType,
    projectId,
    amountUsd: record.cost,
    occurredAt: new Date(record.occurredAt),
  });
  return 'charged';
}

/**
 * A number's rent for one period: the setup and first month at purchase
 * (period 0), then one month at each 30-day anniversary.
 */
export async function chargePhoneNumberRent(input: {
  projectId: string;
  connectionId: string;
  phoneNumber: string;
  period: number;
  amount: number;
}): Promise<boolean> {
  return charge({
    projectId: input.projectId,
    amount: input.amount,
    description: input.period === 0 ? 'Phone: number, setup and first month' : 'Phone: number, monthly',
    key: `phone:rent:${input.connectionId}:${input.period}`,
  });
}

/**
 * The phone sweep (worker/jobs/phone-usage.ts): charges every detail record
 * of the last two UTC days not charged yet, then each number's rent whose
 * period came.
 */
export async function runPhoneUsageSweep(
  now = new Date(),
  listRecords: typeof listTelnyxDetailRecords = listTelnyxDetailRecords,
): Promise<{ charged: number; unmatched: number; rents: number }> {
  let charged = 0;
  let unmatched = 0;
  for (const type of TELNYX_BILLED_RECORD_TYPES) {
    const records = await listRecords(type);
    const done = await chargedRecordIds(records.map((r) => r.id));
    for (const record of records) {
      if (done.has(record.id)) continue;
      try {
        const outcome = await chargeDetailRecord(record);
        if (outcome === 'charged') charged++;
        if (outcome === 'unmatched') unmatched++;
      } catch (err) {
        // The next sweep charges it: the wallet key makes the retry safe.
        logger.warn('[phone] usage charge failed', { recordId: record.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  let rents = 0;
  for (const number of await listAllPhoneNumberRows()) {
    const rent = phoneRentState(number.metadata);
    if (!rent || new Date(rent.nextAt) > now) continue;
    const ok = await chargePhoneNumberRent({
      projectId: number.projectId,
      connectionId: number.connectionId,
      phoneNumber: String(number.metadata.phone_number),
      period: rent.period,
      amount: rent.monthlyCost,
    }).catch(() => false);
    if (!ok) continue;
    await setPhoneRentState(number.connectionId, {
      monthlyCost: rent.monthlyCost,
      period: rent.period + 1,
      nextAt: new Date(new Date(rent.nextAt).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    rents++;
  }
  return { charged, unmatched, rents };
}
