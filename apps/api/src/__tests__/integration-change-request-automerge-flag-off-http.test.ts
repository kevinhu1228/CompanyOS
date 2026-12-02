/**
 * With the project flag `change_request_automerge` off, giving an agent
 * `project.config.automerge` asks nothing more than before the auto-merge pull
 * request: the action does nothing there. Both call sites: the agent config
 * save and a change request merge. The flag-on side is in
 * integration-change-request-automerge-who-http.test.ts.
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

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-flag-off');
  await world.setFlag(false);
});

afterAll(async () => {
  await world.remove();
});

test('flag off: a person without the action saves an agent with *, which adds it → 200', async () => {
  const editor = await world.personToken(world.EDITOR);
  const res = await world.put(`${base()}/agents/reviewer/config`, editor, { kortix_permissions: '*' });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toBe('*');
  // Back to push only: taking it away always works.
  const back = await world.put(`${base()}/agents/reviewer/config`, editor, { kortix_permissions: ['project.gitops.push'] });
  expect(back.status, await back.clone().text()).toBe(200);
});

test('flag off: a person without the action merges a change request that gives it to an agent → 200', async () => {
  const next = manifestOnMain();
  expect(next.agents.reviewer!.kortix_permissions).toEqual(['project.gitops.push']);
  next.agents.reviewer!.kortix_permissions = ['project.gitops.push', 'project.config.automerge'];
  const branch = `grant-${crypto.randomUUID().slice(0, 8)}`;
  world.pushBranch(branch, { 'kortix.yaml': stringify(next) });
  const editor = await world.personToken(world.EDITOR);
  const opened = await world.post(`${base()}/change-requests`, editor, { title: 'Grant', head_ref: branch });
  expect(opened.status).toBe(201);
  const { number } = (await opened.json()) as { number: number };

  const merged = await world.post(`${base()}/change-requests/${number}/merge`, editor, {});
  expect(merged.status, await merged.clone().text()).toBe(200);
  expect((await world.row(number)).status).toBe('merged');
  expect(manifestOnMain().agents.reviewer!.kortix_permissions).toContain('project.config.automerge');
});
