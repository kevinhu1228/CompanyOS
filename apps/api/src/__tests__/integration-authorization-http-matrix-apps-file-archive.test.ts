import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configVolumes, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { fakePlatinum } from './helpers/fake-config-volume';
// eslint-disable-next-line kortix-api/projects-surface -- Fixture-only insertion of the isolated config-volume pointer.
import { insertConfigVolumeRow } from '../projects/config-volume/rows';

// Keep actual settlement and the durable resume write; never deliver to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const fake = fakePlatinum();
beforeAll(() => fake.install());
afterAll(() => fake.uninstall());

const operation = 'files.archive.get';
const version = `vc_${'1'.padStart(26, '0')}`;
const files = { 'readme.md': '# Synthetic release\n', 'notes/summary.txt': 'Verified local example\n' };
registerAuthorizationMatrix('apps-file-archive', {
  [operation]: async cell => {
    const { projectId, sessionId } = cell;
    const volumeId = `vol_${projectId}`;
    const entries = new Map([
      ['kortix.yaml', 'agents: {}\n'], ['guides/draft.txt', 'Not in the requested folder\n'],
      ...Object.entries(files).map(([name, text]): [string, string] => [`release/${name}`, text]),
    ]);
    const expected = [...entries];
    fake.volumes.set(volumeId, new Map([[version, entries]]));
    await insertConfigVolumeRow({ projectId, volumeId, headVersionId: version, region: null });
    const read = () => db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId));
    const before = await read();
    const writes = fake.writes.length;
    const reads = fake.reads.length;
    const dataReads = () => fake.reads.slice(reads).filter(item => item.route === 'content' && item.path !== '/kortix.yaml');
    const response = await cell.request(operation, { query: { path: 'release' } });
    const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
    const allowed = cell.role !== 'none' && (governed || (!cell.sessionCaller || cell.caller === 'my-kortix') && cell.caller !== 'service-account'
      && (cell.role === 'owner' || cell.role === 'manager'));
    let readArchive = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(dataReads()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        readArchive = allowed && cell.decision === 'approve';
        const settled = await cell.held(id);
        if (readArchive) {
          expect(settled).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          const preview = settled?.outcome?.output_preview;
          if (typeof preview !== 'string') throw new Error('Missing local ZIP replay preview');
          expect(JSON.parse(preview)).toMatchObject({ status: 200, data: expect.stringContaining('PK') });
        } else expect(settled).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
          .toEqual(cell.decision === 'approve' ? [{ sessionId, status: 'queued', attempts: 0 }] : []);
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        readArchive = true;
        expect(response.headers.get('content-type')).toBe('application/zip');
        expect(response.headers.get('content-disposition')).toBe('attachment; filename="release.zip"');
        const archive = new Uint8Array(await response.arrayBuffer());
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        const dir = mkdtempSync(join(tmpdir(), 'kortix-auth-archive-'));
        try {
          const path = join(dir, 'release.zip');
          writeFileSync(path, archive);
          const names = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' }).trim().split('\n');
          expect(names.sort()).toEqual(Object.keys(files).sort());
          for (const [name, text] of Object.entries(files)) expect(execFileSync('unzip', ['-p', path, name], { encoding: 'utf8' })).toBe(text);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      } else {
        const body = await response.json();
        expect(body.message ?? body.error).toEqual(expect.any(String));
      }
    }
    expect(dataReads().sort((a, b) => a.path.localeCompare(b.path))).toEqual(readArchive
      ? Object.keys(files).sort().map(name => ({ route: 'content', path: `/release/${name}`, at: version })) : []);
    expect(await read()).toEqual(before);
    expect(fake.writes).toHaveLength(writes);
    expect([...(fake.volumes.get(volumeId)?.get(version) ?? [])]).toEqual(expected);
  },
}, { metadata: { experimental: { config_volume: true } } });
