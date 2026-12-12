import { afterAll, expect, spyOn } from 'bun:test';
import { apps, appVolumes, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import * as platinum from '../shared/platinum';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const operation = 'apps.volumes.snapshots.list';
const tags = [
  { name: 'daily-20261210', commit_id: 'fixture-daily', created_at: '2026-12-10T09:00:00Z' },
  { name: 'not-a-snapshot', commit_id: 'fixture-excluded', created_at: '2026-12-11T12:00:00Z' },
  { name: 'manual-20261211-090000', commit_id: 'fixture-manual', created_at: '2026-12-11T09:00:00Z' },
];
const body = { snapshots: [
  { snapshot_id: 'manual-20261211-090000', kind: 'manual', commit_id: 'fixture-manual', created_at: '2026-12-11T09:00:00Z' },
  { snapshot_id: 'daily-20261210', kind: 'daily', commit_id: 'fixture-daily', created_at: '2026-12-10T09:00:00Z' },
] };
// The only storage response is a canned tag list. Unmatched calls never leave this process.
const provider = spyOn(platinum, 'platinumFetch').mockRejectedValue(new Error('Unexpected provider request'));
afterAll(() => provider.mockRestore());

registerAuthorizationMatrix('apps-volume-snapshots', {
  [operation]: async cell => {
    const { accountId, projectId, userId } = cell;
    const appId = crypto.randomUUID();
    const volumeId = crypto.randomUUID();
    const externalId = `local-${volumeId}`;
    const expectedPath = `/v1/volumes/${externalId}/tags`;
    const providerPaths: string[] = [];
    provider.mockImplementation(async (path, init) => {
      providerPaths.push(path);
      if (path !== expectedPath || (init?.method ?? 'GET') !== 'GET') throw new Error('Unexpected provider request');
      return Response.json({ tags });
    });
    await db.insert(apps).values({ appId, accountId, projectId, slug: `local-${appId}`, name: 'Snapshot fixture', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', createdBy: userId });
    await db.insert(appVolumes).values({ volumeId, appId, accountId, name: 'data', externalId, sizeGb: 1, status: 'ready' });
    const readVolume = () => db.select().from(appVolumes).where(eq(appVolumes.volumeId, volumeId));
    const before = await readVolume();
    expect(before).toHaveLength(1);
    const allowed = cell.caller !== 'service-account' && cell.role !== 'none'
      && (cell.role !== 'member' || (cell.sessionCaller && cell.caller !== 'my-kortix'));
    const response = await cell.request(operation, { params: { appId, volumeId } });
    let read = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(providerPaths).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const settled = await cell.held(id);
        read = allowed && cell.decision === 'approve';
        if (read) {
          expect(settled).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          const preview = settled?.outcome?.output_preview;
          if (typeof preview !== 'string') throw new Error('Missing local snapshot replay output');
          // The persisted preview masks arrays; the direct HTTP case checks their contents.
          expect(JSON.parse(preview)).toEqual({ status: 200, data: { snapshots: '[array]' } });
        } else {
          expect(settled).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        }
        const resume = await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status })
          .from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`));
        expect(resume).toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued' }] : []);
      }
    } else {
      expect(response.status, `${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
      const result = await response.json();
      if (allowed) {
        read = true;
        expect(result).toEqual(body);
      } else {
        expect(result.message ?? result.error).toEqual(expect.any(String));
      }
    }
    expect(providerPaths).toEqual(read ? [expectedPath] : []);
    expect(await readVolume()).toEqual(before);
  },
});
