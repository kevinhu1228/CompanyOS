/**
 * A commit through `PUT /files/content` to a session's own branch counts like
 * a push (P1.3): by the session itself it is recorded as its own move, by
 * anyone else it marks the session, so its requests hold for a person. Flag
 * off, it writes nothing on the session. (The other server path that moves a
 * session's branch, a change-request merge into it:
 * integration-change-request-automerge-merge-into-session-http.test.ts.)
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and My Kortix
 * session tokens minted by the production mint, on a branch named by the
 * session id as in production (the file route lets a session write only that
 * ref).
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
  const mine = await world.session('mykortix', world.MANAGER, { branchIsSessionId: true });
  const own = await world.pushBranch(mine.branch, { [path]: 'pushed by the session\n' });
  return { mine, own };
}

/** Commits `content` to `path` on `branch` through `PUT /files/content`, as `token`. Returns the commit. */
async function commitFile(token: string, branch: string, path: string, content: string): Promise<string> {
  const res = await world.put(`/v1/projects/${world.project.project_id}/files/content`, token, {
    path,
    ref: branch,
    content,
    expected_revision: world.tip(`${branch}:${path}`),
  });
  const body = (await res.json()) as { commit_sha?: string };
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(world.tip(branch)).toBe(body.commit_sha!);
  return body.commit_sha!;
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-file-commit');
});

afterAll(async () => {
  await world.remove();
});

beforeEach(async () => {
  await world.setFlag(true);
});

describe("a commit through PUT /files/content to a session's own branch", () => {
  test('T6: by the session itself: recorded as its own move, and its request merges', async () => {
    const { mine } = await sessionWithFile('notes/t6-own.md');
    const commit = await commitFile(mine.secret, mine.branch, 'notes/t6-own.md', 'edited by the session\n');
    const metadata = await sessionMetadata(mine.sessionId);
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(commit);
    expect(metadata[MARK_KEY]).toBeUndefined();

    const cr = await open(mine);
    expect(cr.status, JSON.stringify(cr.auto_merge)).toBe('merged');
    const row = await world.row(cr.number);
    expect(row.headCommitSha).toBe(commit);
    expect(row.mergedBy).toBe(world.MANAGER);
    expect(world.fileOnMain('notes/t6-own.md')).toBe('edited by the session\n');
  });

  test('T6: by a person: the session is marked, and its request holds for a person', async () => {
    const { mine, own } = await sessionWithFile('notes/t6-person.md');
    const commit = await commitFile(await world.personToken(world.MANAGER), mine.branch, 'notes/t6-person.md', 'edited by a person\n');
    const metadata = await sessionMetadata(mine.sessionId);
    expect(metadata[MARK_KEY]).toEqual({ at: expect.any(String) });
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(own);
    const mainBefore = world.tip('main');

    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_FOREIGN_PUSH', retryable: false, head_commit_sha: null });
    expect(cr.auto_merge!.reason).toBe(`Branch "${mine.branch}" moved outside this session's own pushes through Kortix.`);
    for (const sha of [own, commit]) expect(JSON.stringify(cr.auto_merge)).not.toContain(sha.slice(0, 7));
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/t6-person.md')).toBeNull();
  });

  test('T7 flag off: a commit by the session, then one by a person, write nothing on the session', async () => {
    await world.setFlag(false);
    const { mine } = await sessionWithFile('notes/off.md');
    await commitFile(mine.secret, mine.branch, 'notes/off.md', 'edited by the session\n');
    await commitFile(await world.personToken(world.MANAGER), mine.branch, 'notes/off.md', 'edited by a person\n');
    expect(await sessionMetadata(mine.sessionId)).toEqual({});
  });
});
