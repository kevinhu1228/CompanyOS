/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): the agent and skill scope of the file
 * routes (`resourceDenierForRequest` → `loadConfigWithFiles`) comes from the
 * store that serves the workspace (Config Volume Plan P3.7).
 *
 * Git's manifest registers no skill. The config volume's newest version
 * registers `notes` (`skills/notes/SKILL.md`, in both stores). The skill
 * `notes` has a grant to the owner only, so a project manager who is an
 * account member is scoped out of it.
 * - Flag on: the volume head decides. The member gets 404 on the file, its
 *   history and its commits, and 403 on the archive of its folder; the owner
 *   gets 200.
 * - Flag off: git's manifest decides. No skill to deny: the member gets 200.
 * - A save that registers `notes`: the member is denied on the next read.
 *   The denier reads the config on every request (no memo), and the volume
 *   head is one query.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { git } = await import('./helpers/config-volume-write-refusal');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { upsertResourceGrant } = await import('../iam');
const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { resetConfigSourceWarnings } = await import('../projects/config-source');

const V1 = `vc_${'1'.padStart(26, '0')}`;
const V2 = `vc_${'2'.padStart(26, '0')}`;
const SKILL = 'skills/notes/SKILL.md';

/** Git's config, and the volume's first version: an agent, and a skill folder no manifest registers. */
const UNREGISTERED: Record<string, string> = {
  'kortix.yaml': 'default_agent: writer\nagents:\n  writer:\n    prompt_file: prompts/writer.md\n',
  'prompts/writer.md': 'Synthetic.\n',
  [SKILL]: '---\nname: notes\ndescription: Synthetic notes.\n---\n\nSynthetic.\n',
};
/** The volume's newest version: the same files, and `notes` registered. */
const REGISTERED: Record<string, string> = {
  ...UNREGISTERED,
  'kortix.yaml': `${UNREGISTERED['kortix.yaml']}skills:\n  notes: skills/notes\n`,
};

/** The reads of one path: its content, its history, and the commits that touch it. */
const READS = [
  `files/content?path=${SKILL}`,
  `files/history?path=${SKILL}`,
  `commits?path=${SKILL}`,
];
/** The archive of the folder that holds it: refused (403) when it would include a denied file. */
const ARCHIVE = 'files/archive?path=skills';

const fake = fakePlatinum();
const root = mkdtempSync(join(tmpdir(), 'kortix-cv-scope-'));
const previousCache = process.env.KORTIX_GIT_CACHE_DIR;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-resource-scope');
  fake.install();
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
});
afterAll(() => {
  if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
  fake.uninstall();
  rmSync(root, { recursive: true, force: true });
});

let labels = 0;

/**
 * A person of the workspace's account with an account token: the owner, or a
 * project manager (file read; an account member, so the agent and skill
 * scope applies).
 */
async function person(accountId: string, projectId: string, role: 'owner' | 'member') {
  const userId = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${`cvs-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: role });
  if (role === 'member') await insertIntoView(db, projectMembers, { accountId, projectId, userId, projectRole: 'manager' });
  const token = (await createAccountToken({ accountId, userId, name: 'synthetic-scope' })).secretKey;
  return { userId, token };
}

/**
 * A workspace whose git holds `UNREGISTERED` and whose config volume holds
 * `versions` (the last one is the head), with the flag on or off. `notes` is
 * granted to the owner only.
 */
async function workspace(flag: 'on' | 'off', versions: Record<string, Record<string, string>>) {
  const label = `cvs-${flag}-${++labels}`;
  const bare = join(root, `${label}.git`);
  const work = join(root, `${label}-work`);
  git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
  git(root, 'init', '-q', '--initial-branch=main', work);
  for (const [path, content] of Object.entries(UNREGISTERED)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'seed');
  git(work, 'push', '-q', bare, 'main');
  const { projectId } = await workspaceWithVolume(fake, label, versions);
  await db
    .update(projects)
    .set({ repoUrl: bare, metadata: { experimental: { config_volume: flag === 'on' } } })
    .where(eq(projects.projectId, projectId));
  resetConfigSourceWarnings();
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const owner = await person(accountId, projectId, 'owner');
  const member = await person(accountId, projectId, 'member');
  await upsertResourceGrant({
    accountId,
    projectId,
    resourceType: 'skill',
    resourceId: 'notes',
    principalType: 'member',
    principalId: owner.userId,
    grantedBy: owner.userId,
  });
  return { projectId, owner, member };
}

/** The status of each read of `SKILL`, as `who`. */
async function statuses(projectId: string, who: { token: string }): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const read of [...READS, ARCHIVE]) {
    const res = await app.request(`/v1/projects/${projectId}/${read}`, { headers: { Authorization: `Bearer ${who.token}` } });
    out[read] = res.status;
    await res.arrayBuffer();
  }
  return out;
}

/** Every read answers 200. */
const allowed = () => Object.fromEntries([...READS, ARCHIVE].map((read) => [read, 200]));
/** Each read of the path answers 404, as a missing file; the archive answers 403. */
const denied = () => ({ ...Object.fromEntries(READS.map((read) => [read, 404])), [ARCHIVE]: 403 });

describe('the file routes scope agents and skills from the store that serves the workspace', () => {
  test('flag on: the volume head registers notes, so the member gets 404 on its file, history and commits and 403 on the archive; the owner gets 200', async () => {
    const w = await workspace('on', { [V1]: UNREGISTERED, [V2]: REGISTERED });
    expect(await statuses(w.projectId, w.member)).toEqual(denied());
    expect(await statuses(w.projectId, w.owner)).toEqual(allowed());
  });

  test("flag off: git's manifest registers no skill, so nothing is denied and the member gets 200", async () => {
    const w = await workspace('off', { [V1]: UNREGISTERED, [V2]: REGISTERED });
    expect(await statuses(w.projectId, w.member)).toEqual(allowed());
  });

  test('flag on: a save that registers notes denies the member on the next read, without waiting for a cache', async () => {
    const w = await workspace('on', { [V1]: UNREGISTERED });
    expect(await statuses(w.projectId, w.member)).toEqual(allowed());
    // The save: a new version that registers `notes` becomes the head.
    const volumeId = `vol_${`cvs-on-${labels}`.replace(/[^a-z0-9]/g, '')}`;
    fake.volumes.get(volumeId)!.set(V2, new Map(Object.entries(REGISTERED)));
    expect(await moveConfigVolumeHead(w.projectId, V1, V2)).toBe(true);
    expect(await statuses(w.projectId, w.member)).toEqual(denied());
    expect(await statuses(w.projectId, w.owner)).toEqual(allowed());
  });
});
