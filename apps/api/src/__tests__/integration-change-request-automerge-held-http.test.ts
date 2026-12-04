/**
 * Auto-merge runs every check of a person's merge. A check that needs a person
 * keeps the request open, names the check in `auto_merge.code`, and moves
 * nothing on the base branch: section permissions, the grant ceiling, the
 * secret scan, kortix.yaml validation, and a conflict with the base.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Each case asserts the stored row and
 * the base branch tip.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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
  world = await createAutomergeWorld('cr-automerge-held');
});

afterAll(async () => {
  await world.remove();
});

beforeEach(async () => {
  await world.setFlag(true);
});

describe('a check that needs a person keeps the request open and names the check', () => {
  async function heldBy(files: Record<string, string>, prepare?: (branch: string) => void) {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    await world.pushBranch(builder.branch, files);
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
      world.providerPush('main', { 'README.md': 'the base version\n' });
    });
    expect(held.code).toBe('MERGE_CONFLICT');
  });
});
