/**
 * With the project flag `change_request_automerge` off, giving an agent
 * `project.config.automerge` still needs a caller who holds it: the grant
 * outlives the flag's value, so the rule cannot wait for the flag. Both call
 * sites: the agent config save and a change request merge. The flag-on side is
 * in integration-change-request-automerge-who-http.test.ts.
 *
 * Real HTTP routes, real PostgreSQL and a real local git upstream.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { parse, stringify } from 'yaml';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const base = () => `/v1/projects/${world.project.project_id}`;
type Manifest = { agents: Record<string, { kortix_permissions?: unknown }> };
const manifestOnMain = () => parse(world.fileOnMain('kortix.yaml') ?? '') as Manifest;
const save = (token: string, body: unknown) => world.put(`${base()}/agents/reviewer/config`, token, body);

/** The reviewer's grant as `GET /agents/reviewer/config` returns it. */
async function readBack(token: string): Promise<unknown> {
  const body = (await world.get(`${base()}/agents/reviewer/config`, token)) as { agent?: string; block?: { kortix_permissions?: unknown } };
  expect(body.agent, JSON.stringify(body)).toBe('reviewer');
  return body.block?.kortix_permissions;
}

/** Pushes a branch whose kortix.yaml gives the reviewer the action, and opens a change request for it. */
async function openGrantRequest(token: string): Promise<number> {
  const next = manifestOnMain();
  expect(next.agents.reviewer!.kortix_permissions).toEqual(['project.gitops.push']);
  next.agents.reviewer!.kortix_permissions = ['project.gitops.push', 'project.config.automerge'];
  const branch = `grant-${crypto.randomUUID().slice(0, 8)}`;
  await world.pushBranch(branch, { 'kortix.yaml': stringify(next) });
  const opened = await world.post(`${base()}/change-requests`, token, { title: 'Grant', head_ref: branch });
  expect(opened.status, await opened.clone().text()).toBe(201);
  return ((await opened.json()) as { number: number }).number;
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-flag-off');
  await world.setFlag(false);
});

afterAll(async () => {
  await world.remove();
});

test('flag off: a person without the action saves an agent with * → 403, nothing written', async () => {
  const editor = await world.personToken(world.EDITOR);
  const before = world.tip('main');
  const res = await save(editor, { kortix_permissions: '*' });
  const body = (await res.json()) as { action?: string };
  expect(res.status, JSON.stringify(body)).toBe(403);
  expect(body.action).toBe('project.config.automerge');
  expect(world.tip('main')).toBe(before);
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toEqual(['project.gitops.push']);
  expect(await readBack(editor)).toEqual(['project.gitops.push']);
});

test('flag off: a person without the action merges a change request that gives it to an agent → refused, stays open', async () => {
  const editor = await world.personToken(world.EDITOR);
  const number = await openGrantRequest(editor);
  const before = world.tip('main');

  const refused = await world.post(`${base()}/change-requests/${number}/merge`, editor, {});
  const body = (await refused.json()) as { action?: string };
  expect(refused.status, JSON.stringify(body)).toBe(403);
  expect(body.action).toBe('project.config.automerge');
  expect((await world.row(number)).status).toBe('open');
  expect(world.tip('main')).toBe(before);
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toEqual(['project.gitops.push']);

  // The manager holds the action and merges the same request.
  const manager = await world.personToken(world.MANAGER);
  const merged = await world.post(`${base()}/change-requests/${number}/merge`, manager, {});
  expect(merged.status, await merged.clone().text()).toBe(200);
  expect((await world.row(number)).status).toBe('merged');
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toContain('project.config.automerge');
});

test('flag off: the manager, who holds the action, saves an agent with * → 200', async () => {
  const manager = await world.personToken(world.MANAGER);
  // Back to push only first: taking the action away needs nothing.
  const editor = await world.personToken(world.EDITOR);
  const back = await save(editor, { kortix_permissions: ['project.gitops.push'] });
  expect(back.status, await back.clone().text()).toBe(200);
  expect(await readBack(manager)).toEqual(['project.gitops.push']);

  const res = await save(manager, { kortix_permissions: '*' });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toBe('*');
  // The read view writes `*` as `all`.
  expect(await readBack(manager)).toBe('all');
});
