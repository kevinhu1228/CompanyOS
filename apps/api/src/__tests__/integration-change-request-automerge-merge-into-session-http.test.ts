/**
 * A change-request merge into a session's own branch counts like a push
 * (P1.3): merged by the session itself it is recorded as its own move, merged
 * by anyone else it marks the session, so its requests hold for a person.
 * Flag off, it writes nothing on the session. (The other server path that
 * moves a session's branch, a commit through `PUT /files/content`:
 * integration-change-request-automerge-file-commit-http.test.ts.)
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and My Kortix
 * session tokens minted by the production mint.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const TIP_KEY = 'auto_merge_pushed_tip';
const MARK_KEY = 'auto_merge_foreign_push';

interface AutoMerge {
  status: string;
  code: string | null;
  reason: string | null;
  retryable?: boolean;
  head_commit_sha?: string | null;
}
interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  auto_merge?: AutoMerge;
}

async function open(session: MintedSession): Promise<CrBody> {
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

async function sessionMetadata(sessionId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

/** A My Kortix session whose own push through Kortix put `path` on its branch. */
async function sessionWithFile(path: string): Promise<{ mine: MintedSession; own: string }> {
  const mine = await world.session('mykortix', world.MANAGER);
  const own = await world.pushBranch(mine.branch, { [path]: 'pushed by the session\n' });
  return { mine, own };
}

/** A person opens a request into the session's branch, from a branch written past Kortix. Returns its id. */
async function requestInto(mine: MintedSession, person: string): Promise<string> {
  const feature = `feature-${crypto.randomUUID().slice(0, 8)}`;
  world.providerPush(feature, { [`notes/${feature}.md`]: 'from another branch\n' }, mine.branch);
  const res = await world.post(crs(), person, { title: 'Into the session branch', head_ref: feature, base_ref: mine.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.cr_id;
}

async function merge(token: string, crId: string): Promise<void> {
  const res = await world.post(`${crs()}/${crId}/merge`, token, {});
  expect(res.status, await res.clone().text()).toBe(200);
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-merge-into-session');
});

afterAll(async () => {
  await world.remove();
});

beforeEach(async () => {
  await world.setFlag(true);
});

describe("a change-request merge into a session's own branch", () => {
  test('by a person: the session is marked, and its request holds for a person', async () => {
    const { mine, own } = await sessionWithFile('notes/merge-person.md');
    const person = await world.personToken(world.MANAGER);
    await merge(person, await requestInto(mine, person));
    expect(world.tip(mine.branch)).not.toBe(own);
    const metadata = await sessionMetadata(mine.sessionId);
    expect(metadata[MARK_KEY]).toEqual({ at: expect.any(String) });
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(own);
    const mainBefore = world.tip('main');

    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_FOREIGN_PUSH', retryable: false, head_commit_sha: null });
    expect(cr.auto_merge!.reason).toBe(`Branch "${mine.branch}" moved outside this session's own pushes through Kortix.`);
    expect(world.tip('main')).toBe(mainBefore);
  });

  test('by the session itself: recorded as its own move, and its request merges', async () => {
    const { mine } = await sessionWithFile('notes/merge-own.md');
    await merge(mine.secret, await requestInto(mine, await world.personToken(world.MANAGER)));
    const tip = world.tip(mine.branch);
    const metadata = await sessionMetadata(mine.sessionId);
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(tip);
    expect(metadata[MARK_KEY]).toBeUndefined();

    const cr = await open(mine);
    expect(cr.status, JSON.stringify(cr.auto_merge)).toBe('merged');
    expect((await world.row(cr.number)).headCommitSha).toBe(tip);
  });

  test('T7 flag off: a merge by a person writes nothing on the session', async () => {
    await world.setFlag(false);
    const { mine, own } = await sessionWithFile('notes/merge-off.md');
    const person = await world.personToken(world.MANAGER);
    await merge(person, await requestInto(mine, person));
    expect(world.tip(mine.branch)).not.toBe(own);
    expect(await sessionMetadata(mine.sessionId)).toEqual({});
  });
});
