import { expect, mock } from 'bun:test';
import { accountMembers, accountMemberships, personDeletionRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { insertIntoView } from './helpers/compat-views';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Synthetic external storage/auth seam only. The deletion planner and all
// application DB reads and cleanup remain real. The harness cleans GoTrue's
// own browser users at suite teardown, so the double records that last step.
const supabase = await import('../shared/supabase');
const deleted: string[] = [];
const listed: { path: string; limit: number; search?: string }[] = [];
mock.module('../shared/supabase', () => ({ ...supabase, getSupabase: () => ({
  auth: { admin: { deleteUser: async (id: string) => { deleted.push(id); return { error: null }; } } },
  storage: { from: () => ({ list: async (path: string, options: { limit: number; search?: string }) => {
    listed.push({ path, ...options });
    return { data: [], error: null };
  } }) },
}) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const remove = 'account.delete';
const marker = (id: string) => db.select().from(personDeletionRequests).where(eq(personDeletionRequests.userId, id));
const memberships = (cell: AuthorizationMatrixCell) => db.select({ id: accountMemberships.userId }).from(accountMemberships)
  .where(eq(accountMemberships.accountId, cell.accountId));

registerAuthorizationMatrix('browser-identity-immediate-delete', {
  [remove]: async cell => {
    const browser = cell.browserSession;
    const deletedBefore = deleted.length;
    const listedBefore = listed.length;
    await db.insert(personDeletionRequests).values({ userId: cell.userId, scheduledFor: new Date(Date.now() + 86_400_000), status: 'pending' });
    const before = await marker(cell.userId);
    try {
      if (!browser) {
        expect((await cell.request(remove)).status).toBe(403);
        expect(await marker(cell.userId)).toEqual(before);
      } else if (cell.role !== 'none') {
        // Put a second synthetic member in an owner's workspace so that the
        // real shared-workspace blocker is exercised, never a workspace erase.
        await insertIntoView(db, accountMembers, {
          accountId: cell.accountId,
          userId: crypto.randomUUID(),
          accountRole: cell.role === 'owner' ? 'member' : 'owner',
        });
        const membersBefore = await memberships(cell);
        const result = await cell.request(remove, { credential: browser.token });
        if (cell.role === 'owner') {
          expect(result.status).toBe(409);
          expect(await result.json()).toMatchObject({ code: 'sole_owner_of_shared_workspace', workspaces: [{ workspace_id: cell.projectId, member_count: 2 }] });
          expect(await memberships(cell)).toEqual(membersBefore);
          expect(await marker(cell.userId)).toEqual(before);
        } else {
          expect(result.status).toBe(200);
          expect(await result.json()).toMatchObject({ success: true, delete_workspaces: [], leave_workspaces: [cell.projectId], blockers: [] });
          expect(await memberships(cell)).toEqual(membersBefore.filter(({ id }) => id !== cell.userId));
          expect(await marker(cell.userId)).toEqual([expect.objectContaining({ status: 'completed', completedAt: expect.any(Date) })]);
        }
      } else {
        // A genuine browser with no workspace deletes only its own login, not
        // the synthetic near-neighbor workspace seeded by the matrix.
        const result = await cell.request(remove, { credential: browser.token });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ success: true, delete_workspaces: [], leave_workspaces: [], blockers: [] });
        expect(await marker(cell.userId)).toEqual([expect.objectContaining({ status: 'completed', completedAt: expect.any(Date) })]);
        expect(await db.select({ id: projectsView.projectId }).from(projectsView).where(eq(projectsView.projectId, cell.projectId)))
          .toEqual([{ id: cell.projectId }]);
      }
      const deletesLogin = Boolean(browser && cell.role !== 'owner');
      expect(deleted.slice(deletedBefore)).toEqual(deletesLogin ? [cell.userId] : []);
      expect(listed.slice(listedBefore)).toEqual(deletesLogin ? [
        { path: cell.userId, limit: 100 },
        { path: '', search: cell.userId + '-', limit: 1 },
      ] : []);
    } finally {
      await db.delete(personDeletionRequests).where(eq(personDeletionRequests.userId, cell.userId));
    }
  },
}, { browserAuth: true });
