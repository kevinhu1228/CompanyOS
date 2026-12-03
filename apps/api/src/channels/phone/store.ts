import { phoneCalls, phoneMessages, phoneUsageCharges } from '@kortix/db';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { isUuid } from '../../shared/validate';

/**
 * The phone channel's history: every text and call of a project's numbers.
 * The agent reads conversations from here (Telnyx keeps no per-number thread),
 * and billing charges each row once its Telnyx cost is known.
 */

export type PhoneMessageRow = typeof phoneMessages.$inferSelect;
export type PhoneCallRow = typeof phoneCalls.$inferSelect;

export interface StoredMessageInput {
  projectId: string;
  connectionId: string;
  number: string;
  counterpart: string;
  direction: 'inbound' | 'outbound';
  providerMessageId: string;
  text: string;
  media: Array<{ url: string; content_type: string | null; size: number | null }>;
  status: string;
  parts: number | null;
  sessionId: string | null;
  costUsd: number | null;
}

/** Store a message once per Telnyx id. Returns the row and whether this call inserted it. */
export async function storePhoneMessage(input: StoredMessageInput): Promise<{ row: PhoneMessageRow; inserted: boolean }> {
  const [inserted] = await db
    .insert(phoneMessages)
    .values({ ...input, costUsd: input.costUsd === null ? null : String(input.costUsd) })
    .onConflictDoNothing({ target: phoneMessages.providerMessageId })
    .returning();
  if (inserted) return { row: inserted, inserted: true };
  const [existing] = await db.select().from(phoneMessages).where(eq(phoneMessages.providerMessageId, input.providerMessageId)).limit(1);
  return { row: existing!, inserted: false };
}

/** A delivery update of a text `number` sent: status, error, parts and, once Telnyx billed it, the cost. */
export async function updatePhoneMessage(
  number: string,
  providerMessageId: string,
  patch: { status?: string; error?: string | null; parts?: number | null; costUsd?: number | null },
): Promise<PhoneMessageRow | null> {
  const set: Record<string, unknown> = {};
  if (patch.status) set.status = patch.status;
  if (patch.error !== undefined) set.error = patch.error;
  if (patch.parts !== undefined && patch.parts !== null) set.parts = patch.parts;
  if (patch.costUsd !== undefined && patch.costUsd !== null) set.costUsd = String(patch.costUsd);
  if (Object.keys(set).length === 0) return null;
  const [row] = await db
    .update(phoneMessages)
    .set(set)
    .where(and(eq(phoneMessages.number, number), eq(phoneMessages.providerMessageId, providerMessageId)))
    .returning();
  return row ?? null;
}


export async function getPhoneMessage(projectId: string, number: string, messageId: string): Promise<PhoneMessageRow | null> {
  const [row] = await db
    .select()
    .from(phoneMessages)
    .where(
      and(
        eq(phoneMessages.projectId, projectId),
        eq(phoneMessages.number, number),
        or(eq(phoneMessages.messageId, isUuid(messageId) ? messageId : '00000000-0000-0000-0000-000000000000'), eq(phoneMessages.providerMessageId, messageId)),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Messages of one conversation, newest first; `before` pages back. */
export async function listPhoneMessages(input: {
  projectId: string;
  number: string;
  counterpart?: string;
  before?: Date;
  limit: number;
}): Promise<PhoneMessageRow[]> {
  const where = [eq(phoneMessages.projectId, input.projectId), eq(phoneMessages.number, input.number)];
  if (input.counterpart) where.push(eq(phoneMessages.counterpart, input.counterpart));
  if (input.before) where.push(lt(phoneMessages.createdAt, input.before));
  return db.select().from(phoneMessages).where(and(...where)).orderBy(desc(phoneMessages.createdAt)).limit(input.limit);
}

export interface PhoneConversation {
  counterpart: string;
  last_text: string;
  last_direction: 'inbound' | 'outbound';
  last_at: string;
  messages: number;
}

/** One row per person the number texted with, most recent first. */
export async function listPhoneConversations(input: { projectId: string; number: string; limit: number }): Promise<PhoneConversation[]> {
  const rows = await db.execute<{ counterpart: string; text: string; direction: string; created_at: Date; total: number }>(sql`
    select distinct on (counterpart) counterpart, text, direction, created_at,
           count(*) over (partition by counterpart)::int as total
    from kortix.phone_messages
    where project_id = ${input.projectId} and number = ${input.number}
    order by counterpart, created_at desc`);
  const list = (Array.isArray(rows) ? rows : (rows as { rows: any[] }).rows) as Array<{ counterpart: string; text: string; direction: string; created_at: Date | string; total: number }>;
  return list
    .map((r) => ({
      counterpart: r.counterpart,
      last_text: r.text,
      last_direction: (r.direction === 'inbound' ? 'inbound' : 'outbound') as 'inbound' | 'outbound',
      last_at: new Date(r.created_at).toISOString(),
      messages: Number(r.total),
    }))
    .sort((a, b) => b.last_at.localeCompare(a.last_at))
    .slice(0, input.limit);
}

/**
 * Whether `counterpart` reached the number first: a text or a call from them.
 * A number on `replies_only` contacts nobody else (the 10DLC opt-in).
 */
export async function counterpartReachedNumber(projectId: string, number: string, counterpart: string): Promise<boolean> {
  const [text] = await db
    .select({ id: phoneMessages.messageId })
    .from(phoneMessages)
    .where(
      and(
        eq(phoneMessages.projectId, projectId),
        eq(phoneMessages.number, number),
        eq(phoneMessages.counterpart, counterpart),
        eq(phoneMessages.direction, 'inbound'),
      ),
    )
    .limit(1);
  if (text) return true;
  const [call] = await db
    .select({ id: phoneCalls.callId })
    .from(phoneCalls)
    .where(
      and(eq(phoneCalls.projectId, projectId), eq(phoneCalls.number, number), eq(phoneCalls.counterpart, counterpart), eq(phoneCalls.direction, 'inbound')),
    )
    .limit(1);
  return Boolean(call);
}

// ── Calls ──────────────────────────────────────────────────────────────────

export async function insertPhoneCall(input: {
  projectId: string;
  connectionId: string;
  number: string;
  counterpart: string;
  direction: 'inbound' | 'outbound';
  mode: string;
  status: string;
  callControlId: string;
  callSessionId: string | null;
  callLegId: string | null;
  sessionId: string | null;
}): Promise<PhoneCallRow> {
  const [row] = await db
    .insert(phoneCalls)
    .values(input)
    .onConflictDoNothing({ target: phoneCalls.callControlId })
    .returning();
  if (row) return row;
  return (await loadPhoneCallByControlId(input.callControlId))!;
}

export async function loadPhoneCallByControlId(callControlId: string): Promise<PhoneCallRow | null> {
  const [row] = await db.select().from(phoneCalls).where(eq(phoneCalls.callControlId, callControlId)).limit(1);
  return row ?? null;
}

export async function loadPhoneCall(projectId: string, callId: string): Promise<PhoneCallRow | null> {
  if (!isUuid(callId)) return null;
  const [row] = await db.select().from(phoneCalls).where(and(eq(phoneCalls.projectId, projectId), eq(phoneCalls.callId, callId))).limit(1);
  return row ?? null;
}

export async function updatePhoneCall(
  callControlId: string,
  patch: Partial<Pick<PhoneCallRow, 'status' | 'sessionId' | 'hangupCause' | 'answeredBy' | 'answeredAt' | 'endedAt' | 'mode' | 'callLegId' | 'mediaHost'>> & { costUsd?: number },
): Promise<PhoneCallRow | null> {
  const { costUsd, ...rest } = patch;
  const set: Record<string, unknown> = { ...rest };
  if (costUsd !== undefined) set.costUsd = String(costUsd);
  if (Object.keys(set).length === 0) return loadPhoneCallByControlId(callControlId);
  const [row] = await db.update(phoneCalls).set(set).where(eq(phoneCalls.callControlId, callControlId)).returning();
  return row ?? null;
}

/** The call of `number` that holds recording `recordingId`, if any. */
export async function loadPhoneCallWithRecording(projectId: string, number: string, recordingId: string): Promise<PhoneCallRow | null> {
  const [row] = await db
    .select()
    .from(phoneCalls)
    .where(
      and(
        eq(phoneCalls.projectId, projectId),
        eq(phoneCalls.number, number),
        sql`${phoneCalls.recordings} @> ${JSON.stringify([{ id: recordingId }])}::jsonb`,
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Append one recording or one transcript line. */
export async function appendToPhoneCall(
  callControlId: string,
  field: 'recordings' | 'transcript',
  item: Record<string, unknown>,
): Promise<void> {
  const column = field === 'recordings' ? phoneCalls.recordings : phoneCalls.transcript;
  await db
    .update(phoneCalls)
    .set({ [field]: sql`${column} || ${JSON.stringify([item])}::jsonb` })
    .where(eq(phoneCalls.callControlId, callControlId));
}


/** Calls of a number, newest first. */
export async function listPhoneCalls(input: { projectId: string; number: string; counterpart?: string; voicemailOnly?: boolean; limit: number }): Promise<PhoneCallRow[]> {
  const where = [eq(phoneCalls.projectId, input.projectId), eq(phoneCalls.number, input.number)];
  if (input.counterpart) where.push(eq(phoneCalls.counterpart, input.counterpart));
  if (input.voicemailOnly) where.push(eq(phoneCalls.mode, 'voicemail'));
  return db.select().from(phoneCalls).where(and(...where)).orderBy(desc(phoneCalls.createdAt)).limit(input.limit);
}





/** Inbound texts of one conversation since `since`: the loop guard reads it. */
/** Whether `number` ever texted `counterpart`. */
export async function hasTextedBefore(projectId: string, number: string, counterpart: string): Promise<boolean> {
  const [row] = await db
    .select({ id: phoneMessages.messageId })
    .from(phoneMessages)
    .where(and(eq(phoneMessages.projectId, projectId), eq(phoneMessages.number, number), eq(phoneMessages.counterpart, counterpart), eq(phoneMessages.direction, 'outbound')))
    .limit(1);
  return Boolean(row);
}

/** Texts `number` sent, or calls it placed, since `since`: the hourly send limit counts these. */
export async function countOutbound(kind: 'text' | 'call', number: string, since: Date): Promise<number> {
  const table = kind === 'text' ? phoneMessages : phoneCalls;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(table)
    .where(and(eq(table.number, number), eq(table.direction, 'outbound'), sql`${table.createdAt} >= ${since.toISOString()}`));
  return row?.n ?? 0;
}

export async function countInboundPhoneMessages(projectId: string, number: string, counterpart: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(phoneMessages)
    .where(
      and(
        eq(phoneMessages.projectId, projectId),
        eq(phoneMessages.number, number),
        eq(phoneMessages.counterpart, counterpart),
        eq(phoneMessages.direction, 'inbound'),
        sql`${phoneMessages.createdAt} >= ${since.toISOString()}`,
      ),
    );
  return row?.n ?? 0;
}

/** The workspace a Telnyx detail record belongs to: its message's or its call leg's, or null (another environment's). */
export async function projectOfDetailRecord(record: {
  messageId: string | null;
  callLegId: string | null;
  callSessionId: string | null;
  callControlId: string | null;
}): Promise<string | null> {
  if (record.messageId) {
    const [m] = await db.select({ projectId: phoneMessages.projectId }).from(phoneMessages).where(eq(phoneMessages.providerMessageId, record.messageId)).limit(1);
    if (m) return m.projectId;
  }
  const keys = [
    record.callLegId ? eq(phoneCalls.callLegId, record.callLegId) : null,
    record.callControlId ? eq(phoneCalls.callControlId, record.callControlId) : null,
    record.callSessionId ? eq(phoneCalls.callSessionId, record.callSessionId) : null,
  ].filter((k): k is NonNullable<typeof k> => k !== null);
  if (keys.length === 0) return null;
  const [c] = await db.select({ projectId: phoneCalls.projectId }).from(phoneCalls).where(or(...keys)).limit(1);
  return c?.projectId ?? null;
}

/** Detail record ids already charged, of those given. */
export async function chargedRecordIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: phoneUsageCharges.recordId })
    .from(phoneUsageCharges)
    .where(inArray(phoneUsageCharges.recordId, ids));
  return new Set(rows.map((r) => r.id));
}

export async function recordPhoneUsageCharge(input: { recordId: string; recordType: string; projectId: string; amountUsd: number; occurredAt: Date }): Promise<void> {
  await db
    .insert(phoneUsageCharges)
    .values({ ...input, amountUsd: String(input.amountUsd) })
    .onConflictDoNothing({ target: phoneUsageCharges.recordId });
}
