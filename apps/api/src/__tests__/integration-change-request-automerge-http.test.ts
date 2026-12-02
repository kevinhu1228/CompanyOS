/**
 * Auto-merge: a change request an agent session opens merges by itself, with
 * no merge call, when the project flag `change_request_automerge` is on and
 * the agent holds `project.config.automerge`. Every check of a person's merge
 * still runs; one that needs a person keeps the request open and names why.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Each case asserts the stored row and
 * the base branch tip.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { autoMergeAfterPush } from '../projects/change-request-automerge';
import { loadProjectRow } from '../projects/lib/project-access';
import { readStoredAgentGrant, accountTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAutomergeWorld, FAKE_GITHUB_TOKEN, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;

interface CrBody {
  number: number;
  status: string;
  merged_by: string | null;
  merge_mode?: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; agent: string | null };
  metadata: Record<string, unknown>;
}

async function open(token: string, branch: string): Promise<CrBody> {
  const res = await world.post(crs(), token, { title: `Change on ${branch}`, head_ref: branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge');
});

afterAll(async () => {
  await world.remove();
});

beforeEach(async () => {
  await world.setFlag(true);
});

describe('auto-merge on create', () => {
  test('flag on, the agent holds the action: merged at create, no merge call, merged_by is the agent, mode auto', async () => {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    const serviceAccountId = builder.credential.kind === 'agent_session' ? builder.credential.serviceAccountId : '';
    const head = world.pushBranch(builder.branch, { 'notes/builder.md': 'from builder\n' });

    const body = await open(builder.secret, builder.branch);
    expect(body.status).toBe('merged');
    expect(body.merge_mode).toBe('auto');
    expect(body.merged_by).toBe(serviceAccountId);
    expect(body.auto_merge).toMatchObject({ status: 'merged', code: null, reason: null, agent: 'builder' });

    const row = await world.row(body.number);
    expect(row.status).toBe('merged');
    expect(row.mergedBy).toBe(serviceAccountId);
    expect(row.headCommitSha).toBe(head);
    expect((row.metadata as { auto_merge?: { status?: string } }).auto_merge?.status).toBe('merged');
    expect(world.tip('main')).toBe(row.mergeCommitSha!);
    expect(world.fileOnMain('notes/builder.md')).toBe('from builder\n');
  });

  test('flag on, an explicit grant without the action: stays open, the reason names the permission', async () => {
    const reviewer = await world.session('reviewer', world.MANAGER);
    world.pushBranch(reviewer.branch, { 'notes/reviewer.md': 'from reviewer\n' });
    const mainBefore = world.tip('main');

    const body = await open(reviewer.secret, reviewer.branch);
    expect(body.status).toBe('open');
    expect(body.merge_mode).toBeUndefined();
    expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', agent: 'reviewer' });
    expect(body.auto_merge!.reason).toContain('project.config.automerge');

    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
  });

  test('flag off, the agent holds the action: stays open exactly as today, no auto-merge field', async () => {
    await world.setFlag(false);
    const builder = await world.session('builder', world.MANAGER);
    world.pushBranch(builder.branch, { 'notes/flag-off.md': 'flag off\n' });
    const mainBefore = world.tip('main');

    const body = await open(builder.secret, builder.branch);
    expect(body.status).toBe('open');
    expect(Object.keys(body)).not.toContain('auto_merge');
    expect(Object.keys(body)).not.toContain('merge_mode');
    expect(body.metadata).toEqual({});

    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
  });

  test('a person outside a session: stays open, auto-merge never runs', async () => {
    const branch = `person-${crypto.randomUUID().slice(0, 8)}`;
    world.pushBranch(branch, { 'notes/person.md': 'from a person\n' });
    const mainBefore = world.tip('main');

    const body = await open(await world.personToken(world.MANAGER), branch);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toBeUndefined();
    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
  });
});

describe('a check that needs a person keeps the request open and names the check', () => {
  async function heldBy(files: Record<string, string>, prepare?: (branch: string) => void) {
    const builder = await world.session('builder', world.MANAGER);
    world.pushBranch(builder.branch, files);
    prepare?.(builder.branch);
    const mainBefore = world.tip('main');
    const body = await open(builder.secret, builder.branch);
    expect(body.status, JSON.stringify(body.auto_merge)).toBe('open');
    expect((await world.row(body.number)).status).toBe('open');
    expect(world.tip('main')).toBe(mainBefore);
    return body.auto_merge!;
  }

  test('section permission: adding a trigger needs project.trigger.create, which the agent lacks', async () => {
    const held = await heldBy({
      'kortix.yaml': `${MANIFEST}triggers:\n  - slug: hourly\n    type: cron\n    cron: "0 0 * * * *"\n    prompt: run\n`,
    });
    expect(held.status).toBe('held');
    expect(held.code).toBe('agent_scope_insufficient');
    expect(held.reason).toContain('trigger');
  });

  test('grant ceiling: giving another agent a permission the agent does not hold', async () => {
    const held = await heldBy({
      'kortix.yaml': MANIFEST.replace('kortix_permissions: [project.gitops.push]\n', 'kortix_permissions: [project.gitops.push, project.secret.write]\n'),
    });
    expect(held.code).toBe('agent_grant_escalation');
    expect(held.reason).toContain('project.secret.write');
  });

  test('secret scan: a token the change adds', async () => {
    const held = await heldBy({ 'config.ts': `export const TOKEN = '${FAKE_GITHUB_TOKEN}';\n` });
    expect(held.code).toBe('CR_SECRET_DETECTED');
    expect(held.reason).toContain('config.ts');
    expect(JSON.stringify(held)).not.toContain(FAKE_GITHUB_TOKEN);
  });

  test('invalid kortix.yaml', async () => {
    const held = await heldBy({ 'kortix.yaml': MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n') });
    expect(held.code).toBe('MANIFEST_INVALID');
  });

  test('a conflict with the base branch', async () => {
    const held = await heldBy({ 'README.md': 'the branch version\n' }, () => {
      world.pushBranch('main', { 'README.md': 'the base version\n' });
    });
    expect(held.code).toBe('MERGE_CONFLICT');
  });
});

describe('auto-merge after a push', () => {
  test('a push to a request that is open: merged after the push', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const broken = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');
    world.pushBranch(builder.branch, { 'kortix.yaml': broken, 'notes/fixed.md': 'fixed later\n' });
    const body = await open(builder.secret, builder.branch);
    expect(body.auto_merge?.code).toBe('MANIFEST_INVALID');
    const mainBefore = world.tip('main');

    // The agent fixes kortix.yaml and pushes again. The git proxy calls
    // autoMergeAfterPush with the pushing session's credential after the push.
    const fixed = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);
    const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, builder.tokenId));
    const rows = await autoMergeAfterPush({
      project: (await loadProjectRow(world.project.project_id))!,
      sessionId: builder.sessionId,
      userId: token!.userId,
      tokenId: builder.tokenId,
      agentGrant: readStoredAgentGrant(token!.agentGrant),
      updates: [{ ref: `refs/heads/${builder.branch}`, newSha: fixed }],
    });
    expect(rows.map((r) => r.status)).toEqual(['merged']);

    const row = await world.row(body.number);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(fixed);
    expect((row.metadata as { auto_merge?: { status?: string } }).auto_merge?.status).toBe('merged');
    expect(world.tip('main')).not.toBe(mainBefore);
    expect(world.fileOnMain('notes/fixed.md')).toBe('fixed later\n');
  });

  test('a push by a session that did not open the request runs nothing', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const other = await world.session('builder', world.MANAGER);
    world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n') });
    const body = await open(builder.secret, builder.branch);
    const fixed = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);
    const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, other.tokenId));
    const rows = await autoMergeAfterPush({
      project: (await loadProjectRow(world.project.project_id))!,
      sessionId: other.sessionId,
      userId: token!.userId,
      tokenId: other.tokenId,
      agentGrant: readStoredAgentGrant(token!.agentGrant),
      updates: [{ ref: `refs/heads/${builder.branch}`, newSha: fixed }],
    });
    expect(rows).toEqual([]);
    expect((await world.row(body.number)).status).toBe('open');
  });
});
