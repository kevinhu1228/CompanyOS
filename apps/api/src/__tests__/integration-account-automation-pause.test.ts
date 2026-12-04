/**
 * Integration test (real PostgreSQL): Pause all triggers (KRTX-1721).
 *
 * One switch per account stops every automatic fire in every project of the
 * account. Proves: the switch records when and who, and resuming clears it; a
 * due schedule slot (and a reminder, which is a schedule row) of a paused
 * account is not claimed while another account's is, and resuming claims the
 * missed slot once; a slot already queued when the account pauses is skipped
 * by the drain and starts nothing; an App event is skipped with the reason;
 * an exemption ("Run just this one") does not outlive its pause: turning
 * either switch on again takes it back, and the slot is not claimed.
 * Session creation is stubbed; every query is real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { projectTriggerExecutions, projectTriggerRuntime, projects } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const creates: string[] = [];
const realSessions = await import('../projects/lib/sessions');
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  createProjectSession: async (input: { metadata?: Record<string, unknown> }) => {
    creates.push(String(input.metadata?.trigger_slug));
    return { error: { status: 402, body: { error: 'stubbed create', code: 'insufficient_credits' } } };
  },
}));

const { readAccountAutomationPause, setAccountAutomationsPaused, ACCOUNT_AUTOMATIONS_PAUSED_REASON } = await import('../accounts/automation-pause');
const { claimDueScheduleSlots } = await import('../projects/trigger-execution-store');
const { drainTriggerExecutionQueue } = await import('../projects/lib/trigger-scheduler');
const { emitOne } = await import('../projects/events/emit');
const { setProjectTriggersPaused } = await import('../projects/lib/trigger-scheduler-state');
const { setTriggerPauseExempt } = await import('../projects/lib/session-reminders');

const PERSON = crypto.randomUUID();
let paused: SeededProject;
let running: SeededProject;

function cronSpec(slug: string) {
  return {
    slug,
    path: `kortix.yaml#triggers.${slug}`,
    name: slug,
    type: 'cron',
    agent: 'default',
    model: null,
    enabled: true,
    promptTemplate: 'Run it.',
    cron: '0 0 * * * *',
    runAt: null,
    timezone: 'UTC',
    secretEnv: null,
    sessionMode: 'fresh',
    pinnedSessionId: null,
    sessionKey: null,
    filter: null,
  };
}

async function seedDueCron(where: SeededProject, slug: string) {
  await db.insert(projectTriggerRuntime).values({
    projectId: where.project_id,
    slug,
    triggerType: 'cron',
    enabled: true,
    scheduleRevision: 'p'.repeat(64),
    scheduleSpec: cronSpec(slug),
    nextFireAt: new Date(Date.now() - 30_000),
  });
}

/** A due session reminder: a schedule row with `reminder` set, claimable while the project has the `reminders` flag. */
async function seedDueReminder(where: SeededProject, slug: string) {
  await db.update(projects).set({ metadata: { experimental: { reminders: true } } }).where(eq(projects.projectId, where.project_id));
  await db.insert(projectTriggerRuntime).values({
    projectId: where.project_id,
    slug,
    triggerType: 'cron',
    enabled: true,
    scheduleRevision: 'r'.repeat(64),
    scheduleSpec: {
      ...cronSpec(slug),
      sessionMode: 'pinned',
      pinnedSessionId: crypto.randomUUID(),
      reminder: { everySeconds: 3600, createdAt: new Date().toISOString() },
    },
    nextFireAt: new Date(Date.now() - 30_000),
  });
}

beforeAll(async () => {
  paused = await seedProject('automation-pause');
  running = await seedProject('automation-running');
});

afterAll(async () => {
  await removeSeeded([paused, running]);
});

describe('the switch', () => {
  test('pausing records when and who; pausing again keeps the first; resuming clears both', async () => {
    expect(await readAccountAutomationPause(paused.account_id)).toBeNull();
    const first = await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    expect(first?.pausedBy).toBe(PERSON);
    expect(first?.pausedAt).toBeInstanceOf(Date);
    const again = await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: crypto.randomUUID() });
    expect(again).toEqual(first);
    expect(await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON })).toBeNull();
    expect(await readAccountAutomationPause(paused.account_id)).toBeNull();
  });
});

describe('a paused account', () => {
  test('its due schedule slot and reminder are not claimed, another account’s are, and resuming claims each missed slot once', async () => {
    await seedDueCron(paused, 'paused-nightly');
    await seedDueReminder(paused, 'reminder.0a0a0a0a0a0a');
    await seedDueCron(running, 'running-nightly');
    await seedDueReminder(running, 'reminder.0b0b0b0b0b0b');
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });

    const claimed = await claimDueScheduleSlots({ now: new Date(), limit: 50 });
    const mine = claimed.map(({ execution }) => `${execution.projectId}:${execution.slug}`);
    expect(mine).toContain(`${running.project_id}:running-nightly`);
    expect(mine).toContain(`${running.project_id}:reminder.0b0b0b0b0b0b`);
    expect(mine).not.toContain(`${paused.project_id}:paused-nightly`);
    expect(mine).not.toContain(`${paused.project_id}:reminder.0a0a0a0a0a0a`);

    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
    const after = (await claimDueScheduleSlots({ now: new Date(), limit: 50 })).filter(({ execution }) => execution.projectId === paused.project_id);
    expect(after.map(({ execution }) => execution.slug).sort()).toEqual(['paused-nightly', 'reminder.0a0a0a0a0a0a']);
  });

  test('a slot already queued when the account pauses is skipped by the drain with the reason, and starts nothing', async () => {
    await db.delete(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, paused.project_id));
    await db.insert(projectTriggerExecutions).values({
      projectId: paused.project_id,
      slug: 'queued-before-pause',
      scheduleRevision: 'q'.repeat(64),
      scheduledFor: new Date(Date.now() - 60_000),
      status: 'queued',
      spec: cronSpec('queued-before-pause'),
      payload: { trigger: { slug: 'queued-before-pause', type: 'cron', kind: 'git' } },
      availableAt: new Date(Date.now() - 1_000),
    });
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    creates.length = 0;

    await drainTriggerExecutionQueue(new Date());

    const [row] = await db
      .select({ status: projectTriggerExecutions.status, lastError: projectTriggerExecutions.lastError })
      .from(projectTriggerExecutions)
      .where(and(eq(projectTriggerExecutions.projectId, paused.project_id), eq(projectTriggerExecutions.slug, 'queued-before-pause')));
    expect(row).toEqual({ status: 'skipped', lastError: ACCOUNT_AUTOMATIONS_PAUSED_REASON });
    expect(creates).toEqual([]);
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
  });

  test("an App event's run is skipped with the reason", async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: paused.project_id, slug: 'bank-reply', triggerType: 'app', enabled: true, scheduleRevision: 'b'.repeat(64),
      scheduleSpec: { slug: 'bank-reply', name: 'bank-reply', type: 'app', app: 'bank', agent: 'default', enabled: true, promptTemplate: 'Reply', filter: null },
    });
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    const emitted = await emitOne(paused.project_id, { type: 'app.bank.reply', source: 'app:bank', data: { app: 'bank', name: 'reply', payload: { text: 'boom' } } });
    expect(emitted.runs.map((run) => run.slug)).toEqual(['bank-reply']);
    creates.length = 0;

    await drainTriggerExecutionQueue(new Date());

    const [after] = await db
      .select({ status: projectTriggerExecutions.status, lastError: projectTriggerExecutions.lastError })
      .from(projectTriggerExecutions)
      .where(eq(projectTriggerExecutions.executionId, emitted.runs[0]!.executionId));
    expect(after).toEqual({ status: 'skipped', lastError: ACCOUNT_AUTOMATIONS_PAUSED_REASON });
    expect(creates).toEqual([]);
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
  });

});

describe('a schedule a person let run while paused ("Run just this one")', () => {
  const exemptNightly = () =>
    db
      .update(projectTriggerRuntime)
      .set({ pauseExemptAt: new Date(), pauseExemptBy: PERSON })
      .where(and(eq(projectTriggerRuntime.projectId, paused.project_id), eq(projectTriggerRuntime.slug, 'exempt-nightly')));

  test('its due slot is claimed under both switches, and a paused sibling’s is not', async () => {
    await db.delete(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, paused.project_id));
    await seedDueCron(paused, 'exempt-nightly');
    await seedDueCron(paused, 'held-nightly');
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    await db.update(projects).set({ metadata: { triggers_paused: true } }).where(eq(projects.projectId, paused.project_id));
    // Exempted under the pause: turning a pause on takes earlier exemptions back.
    await exemptNightly();

    const claimed = (await claimDueScheduleSlots({ now: new Date(), limit: 50 }))
      .filter(({ execution }) => execution.projectId === paused.project_id)
      .map(({ execution }) => execution.slug);
    expect(claimed).toEqual(['exempt-nightly']);

    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, paused.project_id));
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
  });

  test('its queued slot is not skipped by the drain under both switches; a sibling’s is', async () => {
    await db.delete(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, paused.project_id));
    const queue = (slug: string) => ({
      projectId: paused.project_id,
      slug,
      scheduleRevision: 'p'.repeat(64),
      scheduledFor: new Date(Date.now() - 60_000),
      status: 'queued' as const,
      spec: cronSpec(slug),
      payload: { trigger: { slug, type: 'cron', kind: 'git' } },
      availableAt: new Date(Date.now() - 1_000),
    });
    await db.insert(projectTriggerExecutions).values([queue('exempt-nightly'), queue('held-nightly')]);
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    await db.update(projects).set({ metadata: { triggers_paused: true } }).where(eq(projects.projectId, paused.project_id));
    await exemptNightly();
    creates.length = 0;

    await drainTriggerExecutionQueue(new Date());

    const rows = await db
      .select({ slug: projectTriggerExecutions.slug, status: projectTriggerExecutions.status, lastError: projectTriggerExecutions.lastError })
      .from(projectTriggerExecutions)
      .where(eq(projectTriggerExecutions.projectId, paused.project_id));
    const bySlug = Object.fromEntries(rows.map((row) => [row.slug, row]));
    expect(bySlug['held-nightly']).toMatchObject({ status: 'skipped', lastError: 'project triggers are paused' });
    // The exempt slot went on to fire (the stubbed session create fails it); no pause held it.
    expect(bySlug['exempt-nightly']?.status).not.toBe('skipped');
    expect([ACCOUNT_AUTOMATIONS_PAUSED_REASON, 'project triggers are paused']).not.toContain(bySlug['exempt-nightly']?.lastError ?? '');

    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, paused.project_id));
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
  });
});

describe('an exemption does not outlive its pause', () => {
  const exemptAt = async (slug: string) => {
    const [row] = await db
      .select({ at: projectTriggerRuntime.pauseExemptAt, by: projectTriggerRuntime.pauseExemptBy })
      .from(projectTriggerRuntime)
      .where(and(eq(projectTriggerRuntime.projectId, paused.project_id), eq(projectTriggerRuntime.slug, slug)));
    return row;
  };
  const exempt = (slug: string) =>
    db
      .update(projectTriggerRuntime)
      .set({ pauseExemptAt: new Date(), pauseExemptBy: PERSON })
      .where(and(eq(projectTriggerRuntime.projectId, paused.project_id), eq(projectTriggerRuntime.slug, slug)));
  const claimedHere = async () =>
    (await claimDueScheduleSlots({ now: new Date(), limit: 50 }))
      .filter(({ execution }) => execution.projectId === paused.project_id)
      .map(({ execution }) => execution.slug);

  test('account: pause → exempt → resume → pause again clears it, and the slot is not claimed', async () => {
    await db.delete(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, paused.project_id));
    await db.delete(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, paused.project_id));
    await seedDueCron(paused, 'exempt-once');
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    await exempt('exempt-once');
    // Pausing an account that is already paused keeps the exemption.
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    expect((await exemptAt('exempt-once'))?.at).toBeInstanceOf(Date);

    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
    expect((await exemptAt('exempt-once'))?.at).toBeInstanceOf(Date);
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    expect(await exemptAt('exempt-once')).toEqual({ at: null, by: null });
    expect(await claimedHere()).toEqual([]);

    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
  });

  test('project: pause → exempt → resume → pause again clears it, and the slot is not claimed', async () => {
    await db.delete(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, paused.project_id));
    await db.delete(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, paused.project_id));
    await seedDueCron(paused, 'exempt-project');
    await setProjectTriggersPaused(paused.project_id, true);
    await exempt('exempt-project');
    await setProjectTriggersPaused(paused.project_id, true);
    expect((await exemptAt('exempt-project'))?.at).toBeInstanceOf(Date);

    await setProjectTriggersPaused(paused.project_id, false);
    expect((await exemptAt('exempt-project'))?.at).toBeInstanceOf(Date);
    const row = await setProjectTriggersPaused(paused.project_id, true);
    expect((row?.metadata as Record<string, unknown>).triggers_paused).toBe(true);
    expect(await exemptAt('exempt-project')).toEqual({ at: null, by: null });
    expect(await claimedHere()).toEqual([]);

    await setProjectTriggersPaused(paused.project_id, false);
    // Resumed: the missed slot is claimed once.
    expect(await claimedHere()).toEqual(['exempt-project']);
  });
});

describe('setting an exemption ("Run just this one")', () => {
  const rowOf = async (slug: string) => {
    const [row] = await db
      .select()
      .from(projectTriggerRuntime)
      .where(and(eq(projectTriggerRuntime.projectId, paused.project_id), eq(projectTriggerRuntime.slug, slug)));
    return row!;
  };
  const exemptOnce = async (slug: string, refusal?: Parameters<typeof setTriggerPauseExempt>[4]) =>
    setTriggerPauseExempt(await rowOf(slug), true, PERSON, new Date(), refusal);

  test('no pause on: refused pause_exempt_not_paused, and the row stays unexempt', async () => {
    await db.delete(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, paused.project_id));
    await seedDueCron(paused, 'set-exempt');
    expect(await exemptOnce('set-exempt')).toEqual({ ok: false, code: 'pause_exempt_not_paused' });
    expect((await rowOf('set-exempt')).pauseExemptAt).toBeNull();
  });

  test('a pause on: set, with the switches read under lock; a caller the refusal names is refused', async () => {
    await setProjectTriggersPaused(paused.project_id, true);
    const refused = await exemptOnce('set-exempt', (switches) => (switches.projectPaused ? 'no right' : null));
    expect(refused).toEqual({ ok: false, code: 'pause_exempt_forbidden', message: 'no right' });
    const written = await exemptOnce('set-exempt');
    expect(written.ok && written.switches).toEqual({ accountPaused: false, projectPaused: true });
    expect((await rowOf('set-exempt')).pauseExemptBy).toBe(PERSON);
    await setProjectTriggersPaused(paused.project_id, false);
  });

  test('a disabled or auto-paused row: refused pause_exempt_row_inactive', async () => {
    await setProjectTriggersPaused(paused.project_id, true);
    await seedDueCron(paused, 'off-exempt');
    const where = and(eq(projectTriggerRuntime.projectId, paused.project_id), eq(projectTriggerRuntime.slug, 'off-exempt'));
    await db.update(projectTriggerRuntime).set({ enabled: false }).where(where);
    expect(await exemptOnce('off-exempt')).toEqual({ ok: false, code: 'pause_exempt_row_inactive' });
    await db.update(projectTriggerRuntime).set({ enabled: true, autoPausedAt: new Date() }).where(where);
    expect(await exemptOnce('off-exempt')).toEqual({ ok: false, code: 'pause_exempt_row_inactive' });
    expect((await rowOf('off-exempt')).pauseExemptAt).toBeNull();
    await setProjectTriggersPaused(paused.project_id, false);
  });

  test('a closed workspace: refused pause_exempt_workspace_closed', async () => {
    await setAccountAutomationsPaused({ accountId: paused.account_id, paused: true, userId: PERSON });
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.projectId, paused.project_id));
    try {
      expect(await exemptOnce('off-exempt')).toEqual({ ok: false, code: 'pause_exempt_workspace_closed' });
    } finally {
      await db.update(projects).set({ status: 'active' }).where(eq(projects.projectId, paused.project_id));
      await setAccountAutomationsPaused({ accountId: paused.account_id, paused: false, userId: PERSON });
    }
  });
});
