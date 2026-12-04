// Phone billing against a real PostgreSQL: Telnyx's detail records charged
// 1:1 to the workspace whose message or call each one is, through the real
// wallet into credit_ledger, once. Only Telnyx (the detail-records feed) is faked.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { connectorConnections, connectors, creditAccounts, creditLedger, phoneCalls, phoneMessages, phoneUsageCharges } from '@kortix/db';
import { and, asc, eq, sql } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_phone_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_phone_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'phone-billing-test',
  PLATINUM_API_URL: 'http://127.0.0.1:1',
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { runPhoneUsageSweep } = await import('./billing');
type Record_ = import('./telnyx-api').TelnyxDetailRecord;

const seeded: Array<{ account_id: string; project_id: string }> = [];
let projectId: string;
let accountId: string;
let feed: Partial<Record<Record_['recordType'], Record_[]>>;
const listRecords = async (type: Record_['recordType']) => feed[type] ?? [];

const record = (over: Partial<Record_> & Pick<Record_, 'id' | 'recordType' | 'cost'>): Record_ => ({
  occurredAt: '2026-12-02T16:00:00.000Z',
  messageId: null,
  callLegId: null,
  callSessionId: null,
  callControlId: null,
  ...over,
});

async function phoneDebits() {
  return db
    .select({ amount: creditLedger.amount, key: creditLedger.idempotencyKey, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), sql`${creditLedger.description} like 'Phone:%'`))
    .orderBy(asc(creditLedger.createdAt));
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, accountId));
  return Number(row?.balance ?? NaN);
}

beforeEach(async () => {
  if (!confirmed) return;
  const project = await fixtures.seedProject(`phone-billing-${crypto.randomUUID().slice(0, 6)}`);
  seeded.push(project);
  projectId = project.project_id;
  accountId = project.account_id;
  await db.insert(creditAccounts).values({ accountId, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  const connectionId = crypto.randomUUID();
  await db.insert(phoneMessages).values({
    projectId,
    connectionId,
    number: '+14155550100',
    counterpart: '+14155550199',
    direction: 'outbound',
    providerMessageId: `msg-${projectId}`,
    status: 'delivered',
  });
  await db.insert(phoneCalls).values({
    projectId,
    connectionId,
    number: '+14155550100',
    counterpart: '+14155550199',
    direction: 'inbound',
    mode: 'agent',
    status: 'ended',
    callControlId: `cc-${projectId}`,
    callSessionId: `session-${projectId}`,
    callLegId: `leg-${projectId}`,
  });
  feed = {};
});

afterAll(async () => {
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(phoneUsageCharges).where(eq(phoneUsageCharges.projectId, project_id));
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('phone usage is charged 1:1 from Telnyx detail records', () => {
  test("each record is debited at Telnyx's exact cost, to the workspace whose message or call it is", async () => {
    feed = {
      messaging: [record({ id: `rec-msg-${projectId}`, recordType: 'messaging', cost: 0.012, messageId: `msg-${projectId}` })],
      'call-control': [record({ id: `rec-cc-${projectId}`, recordType: 'call-control', cost: 0.002, callLegId: `leg-${projectId}` })],
      'media-streaming': [record({ id: `rec-ms-${projectId}`, recordType: 'media-streaming', cost: 0.0009, callControlId: `cc-${projectId}` })],
      'speech-to-text': [record({ id: `rec-stt-${projectId}`, recordType: 'speech-to-text', cost: 0.01125, callSessionId: `session-${projectId}` })],
    };
    const result = await runPhoneUsageSweep(new Date('2026-12-02T17:00:00Z'), listRecords);

    expect(result.charged).toBe(4);
    const debits = await phoneDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([
      [`phone:messaging:rec-msg-${projectId}`, 0.012],
      [`phone:call-control:rec-cc-${projectId}`, 0.002],
      [`phone:media-streaming:rec-ms-${projectId}`, 0.0009],
      [`phone:speech-to-text:rec-stt-${projectId}`, 0.01125],
    ]);
    expect(await balance()).toBeCloseTo(10 - 0.02615, 6);
  });

  test('a record is charged once: a second sweep, and a record listed twice, take nothing more', async () => {
    const once = record({ id: `rec-once-${projectId}`, recordType: 'messaging', cost: 0.004, messageId: `msg-${projectId}` });
    feed = { messaging: [once, once] };
    await runPhoneUsageSweep(new Date(), listRecords);
    await runPhoneUsageSweep(new Date(), listRecords);

    expect((await phoneDebits()).length).toBe(1);
    expect(await balance()).toBeCloseTo(10 - 0.004, 6);
    const rows = await db.select().from(phoneUsageCharges).where(eq(phoneUsageCharges.projectId, projectId));
    expect(rows.map((r) => [r.recordId, Number(r.amountUsd)])).toEqual([[`rec-once-${projectId}`, 0.004]]);
  });

  test("a record of a number this environment does not hold, and a free one, charge nothing", async () => {
    feed = {
      messaging: [record({ id: `rec-other-${projectId}`, recordType: 'messaging', cost: 0.004, messageId: 'another-environment-message' })],
      recording: [record({ id: `rec-free-${projectId}`, recordType: 'recording', cost: 0, callLegId: `leg-${projectId}` })],
    };
    const result = await runPhoneUsageSweep(new Date(), listRecords);

    expect(result).toMatchObject({ charged: 0, unmatched: 1 });
    expect(await phoneDebits()).toEqual([]);
    expect(await balance()).toBe(10);
  });

  test("a managed number's rent is charged when its period comes, once per period; an own-key number's never", async () => {
    const [connector] = await db
      .insert(connectors)
      .values({ accountId, projectId, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } })
      .returning({ connectorId: connectors.connectorId });
    const base = { accountId, projectId, connectorId: connector!.connectorId, ownerType: 'project' as const, status: 'active' as const };
    const [managed] = await db
      .insert(connectorConnections)
      .values({
        ...base,
        label: '+14155550100',
        isDefault: true,
        metadata: { phone_number: '+14155550100', number_id: 'n1', managed: true, rent: { monthly_cost: 1, period: 1, next_at: '2026-12-01T00:00:00.000Z' } },
      })
      .returning({ connectionId: connectorConnections.connectionId });
    await db.insert(connectorConnections).values({
      ...base,
      label: '+14155550101',
      isDefault: false,
      metadata: { phone_number: '+14155550101', number_id: 'n2', managed: false },
    });

    const now = new Date('2026-12-02T00:00:00.000Z');
    expect((await runPhoneUsageSweep(now, listRecords)).rents).toBe(1);
    expect((await runPhoneUsageSweep(now, listRecords)).rents).toBe(0);

    expect((await phoneDebits()).map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([[`phone:rent:${managed!.connectionId}:1`, 1]]);
    const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, managed!.connectionId));
    expect((row!.metadata as { rent: unknown }).rent).toEqual({ monthly_cost: 1, period: 2, next_at: '2026-12-31T00:00:00.000Z' });
  });
});
