import { afterAll, expect } from 'bun:test';
import { connectorCalls, connectorHeldCalls, promptAttachments, serviceAccounts, sessionLifecycleCommands, sessionToolApprovals } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Only the scoped Storage transport is synthetic. The registered HTTP route,
// authentication, policy gate and upload metadata use the real isolated DB.
// replica-local: synthetic chunk objects belong to this suite process.
const objects = new Map<string, Uint8Array>();
const writes: string[] = [];
const originalFetch = globalThis.fetch;
const previous = { mode: config.PROMPT_ATTACHMENT_UPLOAD_MODE, bytes: config.PROMPT_ATTACHMENT_CHUNK_BYTES };
config.PROMPT_ATTACHMENT_UPLOAD_MODE = 'chunked';
config.PROMPT_ATTACHMENT_CHUNK_BYTES = 4;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const prefix = '/storage/v1/object/staged-files/';
  if (url.origin !== new URL(config.SUPABASE_URL).origin || !['localhost', '127.0.0.1'].includes(url.hostname)
    || request.method !== 'POST' || !url.pathname.startsWith(prefix)) {
    throw new Error('Only local synthetic chunk Storage writes are permitted');
  }
  const path = decodeURIComponent(url.pathname.slice(prefix.length));
  if (!objects.has(path.replace(/\/chunks\/1$/, '/chunks/0')) || !path.endsWith('/chunks/1')) {
    throw new Error('Unexpected chunk Storage path');
  }
  expect(request.headers.get('content-type')).toBe('application/octet-stream');
  writes.push(path);
  objects.set(path, new Uint8Array(await request.arrayBuffer()));
  return Response.json({ Key: path });
}, { preconnect: originalFetch.preconnect });
afterAll(() => {
  globalThis.fetch = originalFetch;
  config.PROMPT_ATTACHMENT_UPLOAD_MODE = previous.mode;
  config.PROMPT_ATTACHMENT_CHUNK_BYTES = previous.bytes;
});

registerAuthorizationMatrix('attachment-chunks', {
  'attachments.chunks.upload': async cell => {
    const operation = 'attachments.chunks.upload';
    let authorId = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(
        eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service'),
      ));
      if (!service) throw new Error('Missing standalone service account');
      authorId = service.serviceAccountId;
    }
    const attachmentId = crypto.randomUUID();
    const objectPath = `prompt-attachments/${cell.projectId}/${attachmentId}`;
    const first = new Uint8Array([8, 7, 6, 5]);
    const bytes = new Uint8Array([0, 255, 13, 10]);
    await db.insert(promptAttachments).values({ attachmentId, accountId: cell.accountId, projectId: cell.projectId,
      userId: authorId, objectPath, filename: 'synthetic.bin', mime: 'application/octet-stream', sizeBytes: 8,
      receivedBytes: 4, expiresAt: new Date(Date.now() + 60_000) });
    objects.set(`${objectPath}/chunks/0`, first);
    const rows = () => db.select().from(promptAttachments).where(eq(promptAttachments.projectId, cell.projectId));
    const before = await rows();
    const writesBefore = writes.length;
    const input = { params: { attachmentId, index: '1' }, rawBody: bytes, headers: { 'content-type': 'application/octet-stream' } };
    expect((await cell.request(operation, { ...input, credential: '' })).status).toBe(401);
    expect(await rows()).toEqual(before);
    expect(writes).toHaveLength(writesBefore);
    const response = await cell.request(operation, input);
    let uploaded = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'approval_replay_unsupported', operation });
      // The connector adapter must refuse too, rather than hold parameters that
      // cannot carry the raw body. A machine never borrows the approver's access.
      const connector = await cell.request('connectors.call', { body: {
        connector: 'kortix', action: operation, args: { workspaceId: cell.projectId, attachmentId, index: '1' },
      } });
      expect(connector.status).toBe(403);
      expect(await connector.json()).toMatchObject(cell.caller === 'my-kortix' && cell.role === 'none'
        ? { code: 'workspace_access_denied' } : { reason: 'approval_replay_unsupported' });
    } else if (cell.role !== 'none' || cell.caller === 'service-account') {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ received_bytes: 8, size: 8 });
      uploaded = true;
      expect(writes.slice(writesBefore)).toEqual([`${objectPath}/chunks/1`]);
      expect(objects.get(`${objectPath}/chunks/1`)).toEqual(bytes);
      expect(await rows()).toEqual([expect.objectContaining({ ...before[0], receivedBytes: 8,
        expiresAt: expect.any(Date), updatedAt: expect.any(Date) })]);
      // A retry is acknowledged without a second write. An out-of-order chunk
      // and a missing handle cannot change the stored bytes or metadata.
      expect((await cell.request(operation, input)).status).toBe(200);
      expect((await cell.request(operation, { ...input, params: { attachmentId, index: '2' } })).status).toBe(400);
      expect((await cell.request(operation, { ...input, params: { attachmentId: crypto.randomUUID(), index: '1' } })).status).toBe(404);
    } else {
      expect(response.status).toBe(403);
    }
    if (!uploaded) {
      expect(await rows()).toEqual(before);
      expect(objects.has(`${objectPath}/chunks/1`)).toBe(false);
    }
    const calls = await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId));
    expect(calls.every(call => call.status === 'denied' && call.approvedBy === null)).toBe(true);
    if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      expect(calls).toContainEqual(expect.objectContaining({ actionPath: `kortix.${operation}`, status: 'denied',
        resultSummary: { reason: 'approval_replay_unsupported' } }));
    }
    expect(writes).toHaveLength(writesBefore + Number(uploaded));
    expect(objects.get(`${objectPath}/chunks/0`)).toEqual(first);
    expect(objects.get(`${objectPath}/chunks/1`)).toEqual(uploaded ? bytes : undefined);
    for (const table of [connectorHeldCalls, sessionLifecycleCommands, sessionToolApprovals]) {
      expect(await db.select().from(table).where(eq(table.projectId, cell.projectId))).toEqual([]);
    }
  },
});
