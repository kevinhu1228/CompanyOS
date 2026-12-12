import { afterAll, beforeAll, expect } from 'bun:test';
import { connectorCalls, connectorHeldCalls, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, openVolumeFor } from '../drives/service';
import { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } from './helpers/config-import';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Storage is synthetic. The registered HTTP app, authentication, rules and durable approval state are real.
beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

registerAuthorizationMatrix('apps-drive-upload', {
  'drives.files.content.set': async cell => {
    const operation = 'drives.files.content.set';
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    const folder = await ensurePersonalFolder(drive, cell.userId);
    await openVolumeFor(drive);
    const volume = platinum.volumes.get(drive.platinumVolumeName);
    if (!volume) throw new Error('Missing local Drive volume');
    const path = `${folder}/synthetic-${crypto.randomUUID()}.txt`;
    const original = Buffer.from('Original synthetic Drive content');
    const replacement = Buffer.from('Replacement synthetic bytes\u0000\u00e9');
    putFakeFile(drive.platinumVolumeName, path, original);
    const state = async () => ({
      held: await db.select().from(connectorHeldCalls).where(eq(connectorHeldCalls.projectId, cell.projectId)),
      pending: (await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId)))
        .filter(row => row.status === 'pending_approval'),
      lifecycle: await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, cell.projectId)),
      requests: [...platinum.requests],
      head: headOf(volume).id,
      bytes: headOf(volume).files.get(path)?.bytes,
    });
    const before = await state();
    const input = { params: { driveId: drive.driveId }, query: { path }, rawBody: replacement,
      headers: { 'content-type': 'application/octet-stream' } };
    expect((await cell.request(operation, { ...input, credential: '' })).status).toBe(401);
    const response = await cell.request(operation, input);
    const auditRows = await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId));
    expect(JSON.stringify(auditRows)).not.toContain('Replacement synthetic bytes');
    if (cell.sessionCaller && cell.policy !== 'allow') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ operation,
        code: cell.policy === 'deny' ? 'policy_block' : 'approval_replay_unsupported' });
      const connector = await cell.request('connectors.call', { body: {
        connector: 'kortix', action: operation, args: { driveId: drive.driveId, path },
      } });
      expect(connector.status).toBe(403);
      expect(await connector.json()).toMatchObject(cell.caller === 'my-kortix' && cell.role === 'none'
        ? { code: 'workspace_access_denied' }
        : { reason: cell.policy === 'deny' ? 'policy_block' : 'approval_replay_unsupported' });
      expect(await state()).toEqual(before);
    } else if (cell.role !== 'none' && cell.caller !== 'cron' && cell.caller !== 'service-account') {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ path, size: replacement.byteLength });
      expect(headOf(volume).files.get(path)?.bytes).toEqual(new Uint8Array(replacement));
      expect(headOf(volume).id).not.toBe(before.head);
      const after = await state();
      expect(after.held).toEqual(before.held);
      expect(after.pending).toEqual(before.pending);
      expect(after.lifecycle).toEqual(before.lifecycle);
    } else {
      expect(response.status).toBe(404);
      expect(await state()).toEqual(before);
    }
  },
}, { metadata: { experimental: { shared_drives: false, path_access: false } } });
