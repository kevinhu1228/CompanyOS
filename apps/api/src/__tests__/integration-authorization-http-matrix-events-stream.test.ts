import { expect } from 'bun:test';
import { setKortixAgentClockForTests } from '../connectors/kortix-agent/server';
import { appendEvent } from '../events/log';
import { TAILS_PER_WORKSPACE, takeTailSlot } from '../projects/routes/events';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const operation = 'events.stream';

// The `kortix` connector's stream window ends at once: an approved replay reads what is queued, then closes the tail.
setKortixAgentClockForTests(null, async () => {});

async function seed(cell: AuthorizationMatrixCell) {
  const before = await appendEvent(cell.projectId, { type: 'matrix.fixture.recorded', source: 'matrix', data: { marker: 'before' } });
  const marker = crypto.randomUUID();
  const seeded = await appendEvent(cell.projectId, { type: 'matrix.fixture.recorded', source: 'matrix', data: { marker } });
  if (!before.event || !seeded.event) throw new Error('The fixture events were deduped');
  return { after: before.event.cursor, cursor: seeded.event.cursor, marker };
}

/** Every tail of the workspace is closed: all of its slots are free. */
function expectNoOpenTail(projectId: string) {
  const slots = Array.from({ length: TAILS_PER_WORKSPACE }, () => takeTailSlot(projectId, crypto.randomUUID()));
  for (const release of slots) release?.();
  expect(slots.every(Boolean)).toBe(true);
}

/** A direct SSE client: read until the seeded frame arrives, then disconnect. */
async function readFrame(response: Response, cursor: string, marker: string) {
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  if (!response.body) throw new Error('The live tail has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes(`id: ${cursor}\n`)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('The live tail ended before the seeded frame');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  expect(text).toContain(`id: ${cursor}\ndata: `);
  expect(text).toContain(`"marker":"${marker}"`);
}

/** The `kortix` connector answers this window of the tail: its data, its cursor. */
async function connectorWindow(cell: AuthorizationMatrixCell, after: string) {
  const response = await cell.request('connectors.call', { body: { connector: 'kortix', action: operation, args: { workspaceId: cell.projectId, after } } });
  expect(response.status).toBe(200);
  const result: { data: string; stream: { last_event_id: string | null } } = (await response.json()).data?.result?.structuredContent;
  expect(result).toMatchObject({ status: 200, stream: { complete: false } });
  return result;
}

/**
 * A legal event whose frame alone passes the connector's 256,000-character cap
 * answers whole, and its cursor reads on to the next event.
 */
async function readsOnPastLargeEvent(cell: AuthorizationMatrixCell) {
  const marker = crypto.randomUUID();
  const append = (data: Record<string, unknown>) => appendEvent(cell.projectId, { type: 'matrix.fixture.recorded', source: 'matrix', data });
  const anchor = await append({ marker: `${marker}-anchor` });
  const large = await append({ marker, pad: 'x'.repeat(256_100) });
  const next = await append({ marker: `${marker}-next` });
  if (!anchor.event || !large.event || !next.event) throw new Error('The fixture events were deduped');
  // A real window: the route's first page reaches the connector before it ends.
  setKortixAgentClockForTests(null, () => Bun.sleep(500));
  try {
    const first = await connectorWindow(cell, anchor.event.cursor);
    expect(first.stream.last_event_id).toBe(large.event.cursor);
    // The large frame is whole: all of its data, then the frame end.
    expect(first.data).toContain(`id: ${large.event.cursor}\ndata: `);
    expect(first.data).toContain(`"pad":"${'x'.repeat(256_100)}"`);
    expect(first.data).toEndWith('\n\n');
    const second = await connectorWindow(cell, first.stream.last_event_id ?? '');
    expect(second.stream.last_event_id).toBe(next.event.cursor);
    expect(second.data).toContain(`"marker":"${marker}-next"`);
  } finally {
    setKortixAgentClockForTests(null, async () => {});
  }
}

registerAuthorizationMatrix('events-stream', {
  [operation]: async (cell) => {
    const { after, cursor, marker } = await seed(cell);
    const response = await cell.request(operation, { query: { after } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({ code: 'policy_block', operation });
      expect(body).not.toContain(marker);
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response.clone(), operation);
      expect(await response.text()).not.toContain(marker);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        // The real held-call worker, through the `kortix` connector and the real tail: it must settle by itself.
        await cell.runHeldCall(id);
        const result = await cell.held(id);
        if (cell.decision === 'deny') expect(result).toMatchObject({ state: 'cancelled' });
        else {
          expect(result).toMatchObject({ state: 'ok' });
          const outcome = result?.outcome;
          if (!outcome || typeof outcome !== 'object' || !('output_preview' in outcome) || typeof outcome.output_preview !== 'string') throw new Error('Missing replay output');
          expect(JSON.parse(outcome.output_preview)).toMatchObject({ status: 200, stream: { complete: false } });
        }
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        await readFrame(response, cursor, marker);
        if (cell.sessionCaller) await readsOnPastLargeEvent(cell);
      } else {
        const body = await response.text();
        const refusal = JSON.parse(body);
        expect(refusal.message ?? refusal.error).toBe('You do not have access to this workspace');
        expect(body).not.toContain(marker);
      }
    }
    expectNoOpenTail(cell.projectId);
  },
});
