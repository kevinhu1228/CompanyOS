/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a workspace served from its config
 * volume (flag `config_volume` on and a volume head) refuses a change-request
 * merge (`mergeBranches`) into its default branch that changes a config
 * path, with 409 `served_from_config_volume`, until plan task P4 writes to
 * the volume. The answer names at most five paths. A merge that changes only
 * paths that are not config lands.
 *
 * It fails closed: a served manifest that cannot be read makes every path
 * that is not content a config path. With the flag off the merge lands as
 * before. The commit writer and the git proxy have their own files:
 * `integration-config-volume-write-refusal.test.ts` and
 * `integration-config-volume-push-refusal.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, SERVED, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { changeRequests } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');

const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-volume-merge-refusal');
const { tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-merge-refusal-' });

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-merge-refusal');
  fake.install();
});
afterAll(() => {
  fake.uninstall();
  cache.remove();
  remove();
});

describe('the merge: a change request into the default branch', () => {
  /** A change request of `branch` into `main`, opened by the workspace owner. */
  async function openCr(w: Workspace, branch: string, number: number) {
    await db.insert(changeRequests).values({
      accountId: w.accountId,
      projectId: w.projectId,
      number,
      title: `synthetic ${branch}`,
      baseRef: 'main',
      headRef: branch,
      status: 'open',
      createdBy: w.owner,
    });
    return call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${number}/merge`, {});
  }
  const plain = { 'cr-plain': { 'notes/plain.txt': 'synthetic\n' } };
  const branches = { 'cr-config': { 'kortix.yaml': `${MANIFEST}# synthetic change\n` }, ...plain };
  /** Six config paths (convention files): the answer names the first five, as its message does. */
  const SIX_CONFIG_PATHS = ['AGENTS.md', 'agents/a.md', 'commands/c.md', 'prompts/p.md', 'skills/s/SKILL.md', 'tools/t.ts'];

  test(`flag on: a merge that changes kortix.yaml or six config paths answers 409 ${SERVED} naming at most five; one that changes only a plain file merges`, async () => {
    const w = await workspace('on', {
      branches: { ...branches, 'cr-six': Object.fromEntries(SIX_CONFIG_PATHS.map((path) => [path, 'synthetic\n'])) },
    });
    const before = tipOf(w.bare);
    const refused = await openCr(w, 'cr-config', 1);
    expect(refused).toMatchObject({ status: 409, body: { code: SERVED, paths: ['kortix.yaml'] } });
    expect(tipOf(w.bare)).toBe(before);
    const many = await openCr(w, 'cr-six', 3);
    expect(many).toMatchObject({ status: 409, body: { code: SERVED } });
    expect(many.body.paths).toEqual(SIX_CONFIG_PATHS.slice(0, 5));
    expect(tipOf(w.bare)).toBe(before);
    const merged = await openCr(w, 'cr-plain', 2);
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic');
  });

  test(`flag on, the served manifest unreadable: a merge that changes only a plain file answers 409 ${SERVED}; once it reads, the same merge lands`, async () => {
    const w = await workspace('on', { branches: plain });
    const before = tipOf(w.bare);
    // Every Platinum read of the served manifest fails: the rule cannot name
    // the config paths, so every path that is not content is one.
    fake.inject(/kortix\.yaml/, 500, 'internal', 10);
    const refused = await openCr(w, 'cr-plain', 1).finally(() => fake.clearFaults());
    expect(refused).toMatchObject({ status: 409, body: { code: SERVED, paths: ['notes/plain.txt'] } });
    expect(tipOf(w.bare)).toBe(before);
    const merged = await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/1/merge`, {});
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic');
  });

  test('flag off: the merge that changes kortix.yaml lands', async () => {
    const w = await workspace('off', { branches });
    const merged = await openCr(w, 'cr-config', 1);
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('# synthetic change');
  });
});
