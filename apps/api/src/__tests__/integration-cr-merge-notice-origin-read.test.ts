/**
 * Integration test (real PostgreSQL): the merge notices when the read of the
 * merged requests' origins fails (Config Volume P1.9 follow-up).
 *
 * `emitChangeRequestsMerged` reads each request's origin session, its creator
 * and its event audience in one query. The merge hands over the origin of
 * every row it holds (the merged request and each carried one), so their
 * notices need no read. When the one read fails, the merge's events are not
 * written (their audience is unknown), every notice whose origin the caller
 * gave still goes out, and one warning names the project and how many
 * requests the read covered: never a session, a request or a title.
 *
 * The read fails for real: one carried entry names an id that is not a UUID,
 * and PostgreSQL refuses the query (22P02).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountMembers, changeRequests, projects, projectSessions, sessionLifecycleCommands, workspaceEvents } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { emitChangeRequestsMerged } from '../projects/lib/change-request-triggers';
import { setNoticeBatchHoldForTests } from '../projects/session-notice-batch';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const OWNER = crypto.randomUUID();
let seeded: SeededProject;

async function sourcesOf(sessionId: string): Promise<string[]> {
  const rows = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  return rows.map((row) => row.source);
}

beforeAll(async () => {
  setNoticeBatchHoldForTests(60_000);
  seeded = await seedProject('cr-merge-notice-origin-read');
  await insertIntoView(db, accountMembers, { accountId: seeded.account_id, userId: OWNER, accountRole: 'owner' });
});

afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, seeded.project_id));
  await db.delete(changeRequests).where(eq(changeRequests.projectId, seeded.project_id));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, seeded.project_id));
  await removeSeeded([seeded]);
});

describe('the origin read of a merge fails', () => {
  test("the merged request's own notice still goes out, and one warning names the project and the count", async () => {
    const origin = await seedSession(seeded, OWNER);
    const [row] = await db
      .insert(changeRequests)
      .values({
        accountId: seeded.account_id,
        projectId: seeded.project_id,
        number: 1,
        title: 'Synthetic merged request',
        baseRef: 'main',
        headRef: 'head-1',
        originSessionId: origin,
        createdBy: OWNER,
      })
      .returning();
    const [project] = await db.select().from(projects).where(eq(projects.projectId, seeded.project_id));
    const warn = spyOn(logger, 'warn');
    try {
      await emitChangeRequestsMerged(
        project!,
        [
          {
            cr_id: row!.crId,
            number: 1,
            title: row!.title,
            base_ref: 'main',
            merge_commit_sha: 'a'.repeat(40),
            origin: { session_id: origin, created_by: OWNER },
          },
          // A carried entry the read cannot take: PostgreSQL refuses the query.
          { cr_id: 'not-a-uuid', number: 2, base_ref: 'main', merge_commit_sha: 'a'.repeat(40) },
        ],
        origin,
      );
      expect(await sourcesOf(origin)).toEqual(['system:cr-merged']);
      const warned = warn.mock.calls.filter((call) => call[0] === '[cr-merge] could not read the origins of the merged change requests');
      expect(warned.map((call) => call[1])).toEqual([{ projectId: seeded.project_id, count: 2, error: expect.any(String) }]);
      // No session, request or title in it.
      expect(JSON.stringify(warned)).not.toContain(origin);
      expect(JSON.stringify(warned)).not.toContain('Synthetic merged request');
      // The events were not written: their audience could not be read.
      expect(await db.select().from(workspaceEvents).where(eq(workspaceEvents.projectId, seeded.project_id))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
