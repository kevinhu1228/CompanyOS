/**
 * Who may auto-merge, and who may give an agent `project.config.automerge`.
 *
 *   - A governed agent is judged on its own grant, whoever started it: a
 *     platform super admin's session of an agent without the action stays open.
 *   - A My Kortix session acts as the person who started it: it merges when
 *     that person's role holds the action, and stays open when it does not.
 *   - The agent config save and a change request merge that newly give an
 *     agent the action need a caller who holds it. A save that leaves what the
 *     agent holds unchanged is not blocked.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { parse, stringify } from 'yaml';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const base = () => `/v1/projects/${world.project.project_id}`;

interface CrBody {
  number: number;
  status: string;
  merged_by: string | null;
  merge_mode?: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; agent: string | null };
}

async function open(token: string, branch: string): Promise<CrBody> {
  const res = await world.post(`${base()}/change-requests`, token, { title: `Change on ${branch}`, head_ref: branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

type Manifest = { agents: Record<string, { kortix_permissions?: unknown }> };
const manifestOnMain = () => parse(world.fileOnMain('kortix.yaml') ?? '') as Manifest;
const permissionsOf = (agent: string) => manifestOnMain().agents[agent]?.kortix_permissions;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-who');
  await world.setFlag(true);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.platform_user_roles where account_id = ${world.OWNER}::uuid`);
  await world.remove();
});

describe('who auto-merges', () => {
  test('a governed agent without the action, in a session a platform super admin started: stays open', async () => {
    await db.execute(sql`insert into kortix.platform_user_roles (account_id, role) values (${world.OWNER}::uuid, 'super_admin')`);
    clearAuthorizeCaches();
    const reviewer = await world.session('reviewer', world.OWNER);
    expect(reviewer.credential).toMatchObject({ kind: 'agent_session', agentPrincipal: true });
    await world.pushBranch(reviewer.branch, { 'notes/admin-reviewer.md': 'reviewer\n' });
    const mainBefore = world.tip('main');

    const body = await open(reviewer.secret, reviewer.branch);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', agent: 'reviewer' });
    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
  });

  test("My Kortix, the person's role holds the action: merged, merged_by is the person", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    // The production mint: grant `all`, no service account, so it acts as the person.
    expect(mine.credential.kind).toBe('pat');
    await world.pushBranch(mine.branch, { 'notes/my-kortix.md': 'asked in chat\n' });

    const body = await open(mine.secret, mine.branch);
    expect(body.status).toBe('merged');
    expect(body.merge_mode).toBe('auto');
    expect(body.merged_by).toBe(world.MANAGER);
    const row = await world.row(body.number);
    expect(row.status).toBe('merged');
    expect(row.mergedBy).toBe(world.MANAGER);
    expect(world.tip('main')).toBe(row.mergeCommitSha!);
    expect(world.fileOnMain('notes/my-kortix.md')).toBe('asked in chat\n');
  });

  test("My Kortix, the person's role lacks the action: stays open", async () => {
    const mine = await world.session('mykortix', world.EDITOR);
    expect(mine.credential.kind).toBe('pat');
    await world.pushBranch(mine.branch, { 'notes/editor.md': 'editor\n' });
    const mainBefore = world.tip('main');

    const body = await open(mine.secret, mine.branch);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED' });
    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
  });
});

describe('who may give an agent project.config.automerge', () => {
  const save = (token: string, agent: string, body: unknown) => world.put(`${base()}/agents/${agent}/config`, token, body);

  test('the agent config save: a person without the action cannot add it, explicitly or as *', async () => {
    const editor = await world.personToken(world.EDITOR);
    const before = world.tip('main');
    for (const grant of [['project.gitops.push', 'project.config.automerge'], '*']) {
      const res = await save(editor, 'reviewer', { kortix_permissions: grant });
      const body = (await res.json()) as { action?: string };
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(body.action).toBe('project.config.automerge');
    }
    expect(world.tip('main')).toBe(before);
    expect(permissionsOf('reviewer')).toEqual(['project.gitops.push']);
  });

  test('the agent config save: the same person may save an agent whose holding does not change', async () => {
    const editor = await world.personToken(world.EDITOR);
    const res = await save(editor, 'builder', {
      kortix_permissions: ['project.gitops.push', 'project.config.automerge', 'project.agent.write'],
      title: 'Builder',
    });
    expect(res.status, await res.text()).toBe(200);
    expect(world.fileOnMain('kortix.yaml')).toContain('title: Builder');
  });

  test('the agent config save: a person who holds the action may add it', async () => {
    const manager = await world.personToken(world.MANAGER);
    const res = await save(manager, 'reviewer', { kortix_permissions: ['project.gitops.push', 'project.config.automerge'] });
    expect(res.status, await res.text()).toBe(200);
    expect(permissionsOf('reviewer')).toContain('project.config.automerge');
    // Taking it away needs nothing.
    const editor = await world.personToken(world.EDITOR);
    const back = await save(editor, 'reviewer', { kortix_permissions: ['project.gitops.push'] });
    expect(back.status, await back.text()).toBe(200);
    expect(permissionsOf('reviewer')).not.toContain('project.config.automerge');
  });

  test('a change request merge that gives an agent the action needs a merger who holds it', async () => {
    const branch = `grant-${crypto.randomUUID().slice(0, 8)}`;
    const next = manifestOnMain();
    expect(next.agents.reviewer!.kortix_permissions).toEqual(['project.gitops.push']);
    next.agents.reviewer!.kortix_permissions = ['project.gitops.push', 'project.config.automerge'];
    await world.pushBranch(branch, { 'kortix.yaml': stringify(next) });
    const editor = await world.personToken(world.EDITOR);
    const cr = await open(editor, branch);
    const before = world.tip('main');

    const refused = await world.post(`${base()}/change-requests/${cr.number}/merge`, editor, {});
    const refusedBody = (await refused.json()) as { action?: string };
    expect(refused.status, JSON.stringify(refusedBody)).toBe(403);
    expect(refusedBody.action).toBe('project.config.automerge');
    expect((await world.row(cr.number)).status).toBe('open');
    expect(world.tip('main')).toBe(before);

    const manager = await world.personToken(world.MANAGER);
    const merged = await world.post(`${base()}/change-requests/${cr.number}/merge`, manager, {});
    expect(merged.status, await merged.text()).toBe(200);
    expect((await world.row(cr.number)).status).toBe('merged');
    expect(permissionsOf('reviewer')).toContain('project.config.automerge');
  });
});
