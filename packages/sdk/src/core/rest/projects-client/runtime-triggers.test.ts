import { beforeEach, expect, mock, test } from 'bun:test';
import { createKortix } from '../../client/kortix';
import { configureKortix } from '../../http/config';
import type { UnifiedTrigger } from './runtime-triggers';
import {
  createRuntimeTrigger,
  deleteRuntimeTrigger,
  getRuntimeTrigger,
  listUnifiedTriggers,
  runRuntimeTrigger,
  updateRuntimeTrigger,
} from './runtime-triggers';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextBody: unknown = {};
let nextStatus = 200;

beforeEach(() => {
  calls = [];
  nextBody = {};
  nextStatus = 200;
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextBody), { status: nextStatus, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

const WOKEN: UnifiedTrigger = {
  id: 'trigger.0123456789ab',
  origin: 'runtime',
  name: null,
  prompt: 'Build {{ body.ref }}',
  agent: 'kortix',
  state: 'active',
  source: { type: 'webhook', secret_env: 'CI_SECRET', webhook_url: 'http://x/v1/webhooks/projects/p1/trigger.0123456789ab' },
  target: { kind: 'session', session_id: 's1', session_name: 'Fix the build' },
  next_fire_at: null,
  last_fired_at: null,
  last_status: null,
  last_error: null,
};

test('listUnifiedTriggers GETs kortix.yaml and runtime triggers together', async () => {
  nextBody = { triggers: [WOKEN], triggers_paused: false, account_automations_paused: false, errors: [] };
  const result = await listUnifiedTriggers('p1');
  expect(last()).toMatchObject({ method: 'GET', url: 'http://test.local/workspaces/p1/triggers/all' });
  expect(result.triggers[0]?.target).toEqual({ kind: 'session', session_id: 's1', session_name: 'Fix the build' });
});

test('createRuntimeTrigger POSTs a source and a target', async () => {
  nextBody = WOKEN;
  await createRuntimeTrigger('p1', {
    prompt: 'CR merged',
    source: { type: 'change_request', cr_id: 'cr1' },
    target: { session_id: 's1' },
  });
  expect(last()).toMatchObject({
    method: 'POST',
    url: 'http://test.local/workspaces/p1/triggers/runtime',
    body: { prompt: 'CR merged', source: { type: 'change_request', cr_id: 'cr1' }, target: { session_id: 's1' } },
  });
});

test('an App source into a session carries expect_event_within: the watcher\'s silence alert', async () => {
  nextBody = WOKEN;
  await createRuntimeTrigger('p1', {
    prompt: 'GitHub status changed: {{ event.data.status }}',
    source: { type: 'app', app: 'github-status', expect_event_within: '1h' },
    target: { session_id: 's1' },
  });
  expect(last()).toMatchObject({
    method: 'POST',
    url: 'http://test.local/workspaces/p1/triggers/runtime',
    body: { source: { type: 'app', app: 'github-status', expect_event_within: '1h' }, target: { session_id: 's1' } },
  });
});

test("an Event source on one App's events carries its silence alert, and a filter narrows a merge to one branch", async () => {
  nextBody = WOKEN;
  await createRuntimeTrigger('p1', { prompt: 'Handle {{ event.type }}', source: { type: 'log', event: 'app.inbox.*', expect_event_within: '30m' }, target: { agent: 'kortix' } });
  expect(last().body).toEqual({ prompt: 'Handle {{ event.type }}', source: { type: 'log', event: 'app.inbox.*', expect_event_within: '30m' }, target: { agent: 'kortix' } });
  await createRuntimeTrigger('p1', { prompt: 'Merged', source: { type: 'log', event: 'change_request.merged', filter: { 'event.data.base_ref': 'main' } }, target: { agent: 'kortix' } });
  expect((last().body as { source: unknown }).source).toEqual({ type: 'log', event: 'change_request.merged', filter: { 'event.data.base_ref': 'main' } });
});

test('a handler with an App target runs code on an event: no prompt, the App route', async () => {
  nextBody = { ...WOKEN, target: { kind: 'app', app: 'orders' }, created_by_session: 's-agent' };
  const created = await createRuntimeTrigger('p1', {
    source: { type: 'log', event: 'order.*' },
    target: { app: 'orders', path: '/placed', method: 'POST' },
  });
  expect(last().body).toEqual({ source: { type: 'log', event: 'order.*' }, target: { app: 'orders', path: '/placed', method: 'POST' } });
  expect(created.target).toEqual({ kind: 'app', app: 'orders' });
  expect(created.created_by_session).toBe('s-agent');
});

test('update, run and delete address one runtime trigger by id', async () => {
  await updateRuntimeTrigger('p1', 'trigger.0123456789ab', { enabled: false });
  expect(last()).toMatchObject({ method: 'PATCH', url: 'http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab', body: { enabled: false } });
  await runRuntimeTrigger('p1', 'trigger.0123456789ab');
  expect(last()).toMatchObject({ method: 'POST', url: 'http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab/run' });
  await deleteRuntimeTrigger('p1', 'trigger.0123456789ab');
  expect(last()).toMatchObject({ method: 'DELETE', url: 'http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab' });
});

test('getRuntimeTrigger GETs one runtime row, a loop included; a removed one reads null', async () => {
  nextBody = { ...WOKEN, enabled: true, pause_exempt: false };
  expect(await getRuntimeTrigger('p1', 'reminder.0123456789ab')).toMatchObject({ id: WOKEN.id, enabled: true, pause_exempt: false });
  expect(last()).toMatchObject({ method: 'GET', url: 'http://test.local/workspaces/p1/triggers/runtime/reminder.0123456789ab' });
  nextStatus = 404;
  nextBody = { error: 'Not a runtime trigger' };
  expect(await getRuntimeTrigger('p1', 'trigger.0123456789ab')).toBeNull();
  nextStatus = 403;
  nextBody = { error: 'forbidden' };
  await expect(getRuntimeTrigger('p1', 'trigger.0123456789ab')).rejects.toBeDefined();
});

test('the facade binds the project: kortix.project(id).triggers', async () => {
  const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  nextBody = { triggers: [] };
  await kortix.project('p1').triggers.all();
  expect(last().url).toBe('http://test.local/workspaces/p1/triggers/all');
  await kortix.project('p1').triggers.createRuntime({ prompt: 'x', source: { type: 'schedule', every: '1h' }, target: { agent: 'default' } });
  expect(last()).toMatchObject({ method: 'POST', url: 'http://test.local/workspaces/p1/triggers/runtime' });
  nextBody = WOKEN;
  await kortix.project('p1').triggers.getRuntime('trigger.0123456789ab');
  expect(last()).toMatchObject({ method: 'GET', url: 'http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab' });
  await kortix.project('p1').triggers.runRuntime('trigger.0123456789ab');
  expect(last()).toMatchObject({ method: 'POST', url: 'http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab/run' });
});
