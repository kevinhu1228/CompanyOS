/**
 * Integration test (real PostgreSQL): a merged change request's notice to its
 * origin session waits at most a few seconds for the triggers the merge fires,
 * and a trigger that prompted the origin stays its one merge prompt (KRTX-5211).
 *
 * A trigger into another session can start a sandbox, so its fire is held here
 * at the `fireGitTrigger` boundary past the notice's wait. Every query and
 * every other fire is real. Proves: the origin hears of the merge while the
 * other fire is still held; a trigger into the origin, pinned or a reused or
 * keyed session that is the origin, stays the one prompt there; a trigger
 * pinned to a live session elsewhere, whose reuse fallback is the origin,
 * neither delays the notice nor replaces it; a trigger into the origin that
 * lands after the notice adds no second one; a full pool of such checks
 * still enqueues (each on its own lock transaction).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, changeRequests, projectSessions, projects, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { extractTriggers, parseManifestString } from '../projects/triggers';
import { reconcileProjectTriggerRuntime } from '../projects/trigger-runtime-catalog';
import { newRuntimeTriggerId, parseRuntimeTriggerBody, runtimeTriggerSpec } from '../projects/lib/runtime-triggers';
import { insertSessionReminder } from '../projects/lib/session-reminders';
import { DEFAULT_DB_POOL_MAX } from '@kortix/db/connection-defaults';
import { enqueueSessionNotice, enqueueUnlessNoticed, setNoticeBatchHoldForTests } from '../projects/session-notice-batch';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const realTriggerFire = await import('../projects/lib/trigger-fire');
const realFireGitTrigger = realTriggerFire.fireGitTrigger;
const held = new Map<string, Promise<void>>();
mock.module('../projects/lib/trigger-fire', () => ({
  ...realTriggerFire,
  fireGitTrigger: async (input: Parameters<typeof realFireGitTrigger>[0]) => {
    await held.get(input.spec.slug);
    return realFireGitTrigger(input);
  },
}));
const { emitChangeRequestsMerged } = await import('../projects/lib/change-request-triggers');

const OWNER = crypto.randomUUID();
let seeded: SeededProject;

/** Hold every fire of `slug` until the returned release runs. */
function hold(slug: string): () => void {
  let release = () => {};
  held.set(slug, new Promise<void>((resolve) => { release = resolve; }));
  return release;
}

/** A one-time `change_request` trigger into `sessionId`, held until the returned release runs. */
async function heldTrigger(sessionId: string, crId: string, isHeld: boolean): Promise<{ slug: string; release: () => void }> {
  const now = new Date();
  const parsed = parseRuntimeTriggerBody({ prompt: 'merged', source: { type: 'change_request', cr_id: crId }, target: { session_id: sessionId } }, now);
  if ('error' in parsed) throw new Error(parsed.error);
  const spec = runtimeTriggerSpec({ id: newRuntimeTriggerId(), body: parsed, agent: 'kortix', now });
  if ('error' in spec) throw new Error(spec.error);
  await insertSessionReminder({ projectId: seeded.project_id, spec, createdBy: OWNER, firstFireAt: null, now });
  return { slug: spec.slug, release: isHeld ? hold(spec.slug) : () => {} };
}

/** A kortix.yaml `change_request` trigger on `base` whose earlier fire made `sessionId` its session. */
async function declaredTriggerOwning(sessionId: string, base: string, mode: string[]): Promise<void> {
  const slug = `merged-${base}`;
  const manifest = parseManifestString(
    ['triggers:', `  - slug: ${slug}`, '    type: change_request', `    filter: { base: ${base} }`, '    agent: kortix', ...mode.map((line) => `    ${line}`), '    prompt: merged'].join('\n'),
  );
  const { specs, errors } = extractTriggers(manifest);
  if (errors.length > 0) throw new Error(JSON.stringify(errors));
  await reconcileProjectTriggerRuntime(seeded.project_id, specs);
  await db.update(projectSessions).set({ metadata: { trigger_slug: slug, trigger_kind: 'git', trigger_session_key: 'feature' } }).where(eq(projectSessions.sessionId, sessionId));
}

let nextNumber = 21;
/**
 * The merged request's row: OWNER opened it. The notice goes only to a
 * session the request's creator may prompt, so every merged request here has
 * a row. Its origin is the one `emitChangeRequestsMerged` is given; the row
 * names none, so the event's audience stays the readers of the repository.
 */
async function opened(_origin: string, cr: { title: string; base_ref: string; head_ref?: string }) {
  const number = nextNumber++;
  const [row] = await db.insert(changeRequests).values({
    accountId: seeded.account_id,
    projectId: seeded.project_id,
    number,
    title: cr.title,
    baseRef: cr.base_ref,
    headRef: cr.head_ref ?? `head-${number}`,
    createdBy: OWNER,
  }).returning({ crId: changeRequests.crId });
  return { cr_id: row!.crId, number, ...cr };
}

async function projectRow() {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, seeded.project_id));
  return row!;
}

async function sourcesOf(sessionId: string): Promise<string[]> {
  const rows = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  return rows.map((row) => row.source);
}

/** The notice keys every command of `sessionId` carries. */
async function noticeKeysOf(sessionId: string): Promise<unknown[]> {
  const rows = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  return rows.flatMap((row) => (row.payload as { noticeKeys?: unknown[] }).noticeKeys ?? []);
}

/** The commands `sessionId` holds once it holds `count`, or after 10 s. */
async function awaitSources(sessionId: string, count: number): Promise<string[]> {
  for (let waited = 0; waited < 10_000; waited += 100) {
    const sources = await sourcesOf(sessionId);
    if (sources.length >= count) return sources;
    await Bun.sleep(100);
  }
  return sourcesOf(sessionId);
}

beforeAll(async () => {
  // A merge notice stays queued for the assertions: no delivery kick during the test.
  setNoticeBatchHoldForTests(60_000);
  seeded = await seedProject('cr-merge-notice-order', { metadata: { experimental: { reminders: true } } });
  await insertIntoView(db, accountMembers, { accountId: seeded.account_id, userId: OWNER, accountRole: 'owner' });
});

afterAll(async () => {
  await db.delete(changeRequests).where(eq(changeRequests.projectId, seeded.project_id));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, seeded.project_id));
  await removeSeeded([seeded]);
});

/** Past the notice's 5 s wait for the fires. */
const PAST_THE_WAIT_MS = 5_500;

describe('merge notice order', () => {
  test('the origin hears of its merge while a trigger into another session is still firing', async () => {
    const origin = await seedSession(seeded, OWNER);
    const other = await seedSession(seeded, OWNER);
    const cr = await opened(origin, { title: 'Ship it', base_ref: 'dev' });
    const slow = await heldTrigger(other, cr.cr_id, true);
    const started = Date.now();

    const firing = emitChangeRequestsMerged(await projectRow(), [cr], origin);

    expect(await awaitSources(origin, 1)).toEqual(['system:cr-merged']);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await sourcesOf(other)).toEqual([]);
    slow.release();
    expect(await firing).toBe(1);
    expect(await sourcesOf(other)).toEqual(['trigger:reminder']);
    expect(await sourcesOf(origin)).toEqual(['system:cr-merged']);
  }, 20_000);

  test('a trigger into the origin stays its one prompt while another trigger is held past the wait', async () => {
    const origin = await seedSession(seeded, OWNER);
    const other = await seedSession(seeded, OWNER);
    const cr = await opened(origin, { title: 'Fix it', base_ref: 'dev' });
    const slow = await heldTrigger(other, cr.cr_id, true);
    await heldTrigger(origin, cr.cr_id, false);

    const firing = emitChangeRequestsMerged(await projectRow(), [cr], origin);

    await Bun.sleep(PAST_THE_WAIT_MS);
    expect(await sourcesOf(origin)).toEqual(['trigger:reminder']);
    slow.release();
    expect(await firing).toBe(2);
    expect(await sourcesOf(origin)).toEqual(['trigger:reminder']);
    expect(await sourcesOf(other)).toEqual(['trigger:reminder']);
  }, 20_000);

  for (const riding of [false, true]) {
    test(`a trigger into the origin that lands after the notice adds no second one${riding ? ', the notice riding in another notice row' : ''}`, async () => {
      const origin = await seedSession(seeded, OWNER);
      const cr = await opened(origin, { title: 'Late', base_ref: 'dev' });
      const first = riding ? 'system:subagent-finished' : 'system:cr-merged';
      if (riding) {
        await enqueueSessionNotice({ source: first, projectId: seeded.project_id, accountId: seeded.account_id, sessionId: origin, actorUserId: OWNER, text: 'a subagent finished', key: `earlier:${cr.cr_id}` });
      }
      const late = await heldTrigger(origin, cr.cr_id, true);

      const firing = emitChangeRequestsMerged(await projectRow(), [cr], origin);

      await Bun.sleep(PAST_THE_WAIT_MS);
      expect(await noticeKeysOf(origin)).toContain(`cr-merged:${cr.cr_id}`);
      late.release();
      expect(await firing).toBe(1);
      expect(await sourcesOf(origin)).toEqual([first]);
    }, 20_000);
  }

  for (const [mode, base] of [[['session_mode: reuse'], 'reuse'], [['session_key: "{{ change_request.head_ref }}"'], 'keyed']] as const) {
    test(`a ${base} trigger whose session is the origin stays its one prompt while another trigger is held past the wait`, async () => {
      const origin = await seedSession(seeded, OWNER);
      const other = await seedSession(seeded, OWNER);
      const cr = await opened(origin, { title: 'Reuse it', base_ref: base, head_ref: 'feature' });
      await declaredTriggerOwning(origin, base, [...mode]);
      const slow = await heldTrigger(other, cr.cr_id, true);

      const firing = emitChangeRequestsMerged(await projectRow(), [cr], origin);

      await Bun.sleep(PAST_THE_WAIT_MS);
      expect(await sourcesOf(origin)).toEqual(['trigger:change_request']);
      slow.release();
      expect(await firing).toBe(2);
      expect(await sourcesOf(origin)).toEqual(['trigger:change_request']);
      expect(await sourcesOf(other)).toEqual(['trigger:reminder']);
    }, 20_000);
  }

  test('a trigger pinned to a live session elsewhere, whose reuse fallback is the origin, neither delays nor replaces the notice', async () => {
    const origin = await seedSession(seeded, OWNER);
    const other = await seedSession(seeded, OWNER);
    const cr = await opened(origin, { title: 'Pin it', base_ref: 'pinned' });
    await declaredTriggerOwning(origin, 'pinned', ['session_mode: pinned', `session_id: ${other}`]);
    const release = hold('merged-pinned');
    const started = Date.now();

    const firing = emitChangeRequestsMerged(await projectRow(), [cr], origin);

    expect(await awaitSources(origin, 1)).toEqual(['system:cr-merged']);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await sourcesOf(other)).toEqual([]);
    release();
    expect(await firing).toBe(1);
    expect(await sourcesOf(other)).toEqual(['trigger:change_request']);
    expect(await sourcesOf(origin)).toEqual(['system:cr-merged']);
  }, 20_000);

  test('a full pool of trigger prompts checking for the notice at once all enqueue', async () => {
    const pool = Number(process.env.DB_POOL_MAX) || DEFAULT_DB_POOL_MAX;
    let arrived = 0;
    let allArrived = () => {};
    const barrier = new Promise<void>((resolve) => { allArrived = resolve; });
    // Every check holds its lock transaction until the whole pool is inside one; then each enqueues.
    const enqueued = Array.from({ length: pool }, () =>
      enqueueUnlessNoticed(crypto.randomUUID(), `cr-merged:${crypto.randomUUID()}`, async () => {
        if (++arrived === pool) allArrived();
        await barrier;
        await db.execute(sql`select 1`);
        return 'queued';
      }),
    );
    const outcome = await Promise.race([Promise.all(enqueued), Bun.sleep(10_000).then(() => 'stalled')]);
    expect(outcome).toEqual(Array.from({ length: pool }, () => 'queued'));
  }, 20_000);
});
