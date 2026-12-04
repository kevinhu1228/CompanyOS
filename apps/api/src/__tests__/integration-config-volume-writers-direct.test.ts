/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the config writers that write their own
 * files save to the config volume on a workspace served from it (flag
 * `config_volume` on and a volume head), through `applyConfigChange`
 * (Config Volume Plan P4.2). Git is never written. Each answer keeps the
 * shape the writer answers today:
 *
 * - the default agent (`PUT /default-agent`), with the grant ceiling of a
 *   governed agent session in both flag states;
 * - the agent config (`PUT /agents/:name/config`);
 * - skill create and removal (`POST /skills`, `POST /skills/remove`);
 * - the file editor (`PUT /files/content`): a save, a path that is no config
 *   path, a stale revision, a session branch, a writer the volume's section
 *   rights refuse, a secret, an invalid manifest, a busy volume and a save
 *   whose outcome is not known;
 * - a concurrent write that declares the same agent in an imported file.
 *
 * The manifest writers (`commitManifest`) have their own file:
 * `integration-config-volume-writers-manifest.test.ts`. With the flag off,
 * the flows cover each writer (tests/spec/end-to-end.md).
 */
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, SERVED, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { and, eq } = await import('drizzle-orm');
const { configVersionPaths, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { createAccountToken } = await import('../repositories/account-tokens');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-direct');
const { tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-direct-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-direct');
  fake.install();
  // The git writer pushes to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const fileAtHead = (w: Workspace, path: string) => {
  const content = volumeOf(w).get(headOf(w))!.get(path);
  return typeof content === 'string' ? content : content === undefined ? null : new TextDecoder().decode(content);
};
const as = (w: Workspace, token: string): Workspace => ({ ...w, token });
const blobSha = (content: string) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
};
const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
const plansSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'plan');
/** The author the path index recorded for `versionId`. */
async function authorOf(w: Workspace, versionId: string) {
  const rows = await db
    .select({ kind: configVersionPaths.authorKind, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return rows[0] ?? null;
}
async function metadataOf(w: Workspace) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

/** Three agents: `worker` (the governed session's agent), `narrow` (less) and `wide` (also `project.skill.write`). */
const ROSTER = [
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write]',
  '    connectors: []',
  '    secrets: []',
  '  wide:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write, project.skill.write]',
  '    connectors: []',
  '    secrets: []',
  '  narrow:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write]',
  '    connectors: []',
  '    secrets: []',
  '',
].join('\n');

describe('the default agent', () => {
  test('flag on: a person sets it: 200, saved on the volume with the person as author, the metadata mirror follows, git unchanged', async () => {
    const w = await workspace('on', { main: { 'kortix.yaml': ROSTER }, volume: { 'kortix.yaml': ROSTER } });
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, default_agent: 'narrow' } });
    expect(headOf(w)).not.toBe(base);
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'person', message: 'chore: set default agent to narrow' });
    expect((await metadataOf(w)).default_agent).toBe('narrow');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  for (const flag of ['on', 'off'] as const) {
    test(`flag ${flag}: a governed agent session points it at an agent with a grant it lacks: 403 agent_grant_escalation naming project.skill.write, nothing saved; at a narrower agent: 200; a person may: 200`, async () => {
      const w = await workspace(flag, { main: { 'kortix.yaml': ROSTER }, volume: { 'kortix.yaml': ROSTER } });
      const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvwd');
      const agent = as(w, writers.agentToken);
      const gitBefore = tipOf(w.bare);
      const volumeBefore = flag === 'on' ? headOf(w) : null;

      const refused = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' });
      expect(refused).toMatchObject({ status: 403, body: { code: 'agent_grant_escalation', action: 'project.skill.write' } });
      expect(tipOf(w.bare)).toBe(gitBefore);
      if (flag === 'on') expect(headOf(w)).toBe(volumeBefore!);
      expect((await metadataOf(w)).default_agent).toBeUndefined();

      const narrow = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
      expect(narrow).toMatchObject({ status: 200, body: { default_agent: 'narrow' } });
      const wide = await call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' });
      expect(wide).toMatchObject({ status: 200, body: { default_agent: 'wide' } });
      if (flag === 'on') {
        expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
        expect(tipOf(w.bare)).toBe(gitBefore);
      } else {
        expect(fileAt(w.bare, 'kortix.yaml')).toContain('default_agent: wide');
      }
    });
  }
});

describe('the agent config', () => {
  test('flag on: the GET block sent back with an edit: 200, kortix.yaml saved on the volume, git unchanged', async () => {
    const w = await workspace('on');
    const gitBefore = tipOf(w.bare);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    expect(read.status).toBe(200);
    const block = read.body.block as Record<string, unknown>;
    const saved = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...block, connectors: 'none' });
    expect(saved.status).toBe(200);
    const yaml = fileAtHead(w, 'kortix.yaml')!;
    expect(yaml).not.toBe(MANIFEST);
    expect(yaml).not.toContain('connectors: [side-conn]');
    expect((await authorOf(w, headOf(w)))?.kind).toBe('person');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });
});

describe('skills', () => {
  const REGISTERED = {
    'kortix.yaml': `${MANIFEST}skills:\n  side-skill: skills/side-skill\n`,
    'skills/side-skill/SKILL.md': '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n',
  };

  test('flag on: create: 201, the SKILL.md and its registration saved on the volume in one version, git unchanged', async () => {
    const w = await workspace('on');
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'Side Two', description: 'synthetic' });
    expect(r.status).toBe(201);
    const path = String(r.body.path);
    expect(path.startsWith('skills/')).toBe(true);
    expect(volumeOf(w).size).toBe(2);
    expect(headOf(w)).not.toBe(base);
    expect(fileAtHead(w, path)).toContain('synthetic');
    expect(fileAtHead(w, 'kortix.yaml')).toContain(`${String(r.body.slug)}: skills/${String(r.body.slug)}`);
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test('flag on: removal: 200 with the new version as commitSha, the files gone from the volume, git unchanged', async () => {
    const w = await workspace('on', { volume: REGISTERED });
    const gitBefore = tipOf(w.bare);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/side-skill', confirm: true });
    expect(r).toMatchObject({ status: 200, body: { ok: true, commitSha: headOf(w), removed: ['skills/side-skill/SKILL.md'] } });
    expect(String(r.body.commitSha)).toMatch(/^vc_/);
    expect(fileAtHead(w, 'skills/side-skill/SKILL.md')).toBeNull();
    expect(fileAtHead(w, 'kortix.yaml')).not.toContain('side-skill');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });
});

describe('skills: the refusals of the volume path', () => {
  test('flag on: create where the skill folder already holds an unregistered SKILL.md: 409 skill_exists, the file unchanged, nothing saved', async () => {
    const EXISTING = '---\nname: side-two\ndescription: someone else\n---\n\n# side-two\n';
    const w = await workspace('on', { volume: { 'skills/side-two/SKILL.md': EXISTING } });
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'Side Two', description: 'synthetic' });
    expect(r).toEqual({ status: 409, body: { error: 'A skill named "side-two" already exists', code: 'skill_exists' } });
    expect(fileAtHead(w, 'skills/side-two/SKILL.md')).toBe(EXISTING);
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
  });

  test('flag on: removal of a skill folder that holds a file kortix.yaml imports: 409, nothing saved', async () => {
    const w = await workspace('on', {
      volume: {
        'kortix.yaml': `${MANIFEST}imports:\n  - skills/side-skill/agents.yaml\nskills:\n  side-skill: skills/side-skill\n`,
        'skills/side-skill/SKILL.md': '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n',
        'skills/side-skill/agents.yaml': 'agents:\n  helper:\n    tools: "*"\n',
      },
    });
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/side-skill', confirm: true });
    expect(r).toEqual({ status: 409, body: { error: 'Skill folder contains manifest configuration' } });
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
  });
});

describe('the file editor', () => {
  const edit = (w: Workspace, path: string, content: string, expected: string, ref = 'main') =>
    call(w, 'PUT', `/v1/projects/${w.projectId}/files/content`, { path, ref, content, expected_revision: expected });
  const EDITED = `${MANIFEST}# synthetic edit\n`;

  test('flag on: a config file: 200 with the new version as commit_sha, saved on the volume, git unchanged', async () => {
    const w = await workspace('on');
    const gitBefore = tipOf(w.bare);
    const r = await edit(w, 'kortix.yaml', EDITED, blobSha(MANIFEST));
    expect(r).toMatchObject({ status: 200, body: { commit_sha: headOf(w) } });
    expect(String(r.body.commit_sha)).toMatch(/^vc_/);
    expect(fileAtHead(w, 'kortix.yaml')).toBe(EDITED);
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'person', message: 'Edit kortix.yaml' });
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test(`flag on: a path that is no config path: 409 ${SERVED}; a stale revision: 409 the git revision conflict; nothing saved`, async () => {
    const w = await workspace('on');
    const base = headOf(w);
    const mark = fake.writes.length;
    expect(await edit(w, 'README.md', '# edited\n', blobSha('# synthetic\n'))).toMatchObject({ status: 409, body: { code: SERVED } });
    expect(await edit(w, 'kortix.yaml', EDITED, blobSha('stale\n'))).toMatchObject({
      status: 409,
      body: { error: 'File "kortix.yaml" changed since it was read' },
    });
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
  });

  test(`flag on: an edit to a branch that is not the default branch (a session's): 409 ${SERVED}, nothing saved`, async () => {
    const w = await workspace('on', { branches: { 'session-synthetic': { 'notes.md': 'synthetic\n' } } });
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await edit(w, 'kortix.yaml', EDITED, blobSha(MANIFEST), 'session-synthetic');
    expect(r).toMatchObject({ status: 409, body: { code: SERVED } });
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
  });

  test('a member without project.agent.write edits the agents of kortix.yaml: flag on 403 (the volume\'s section rights), nothing saved; flag off 200 (git checks project.file.write only)', async () => {
    const changed = MANIFEST.replace('    secrets: [SIDE_KEY]\n', '    secrets: []\n');
    const on = await workspace('on');
    const onWriters = await seedConfigWriters(on.projectId, on.accountId, 'cvwd');
    const onFiler = (await createAccountToken({ accountId: on.accountId, userId: onWriters.filerId, name: 'synthetic-filer' })).secretKey;
    const base = headOf(on);
    const refused = await edit(as(on, onFiler), 'kortix.yaml', changed, blobSha(MANIFEST));
    // The route's own permission answer (`buildDenialError`): the action the filer lacks, by its workspace name.
    expect(refused).toMatchObject({ status: 403, body: { error: true, action: 'project.agent.write', workspace_action: expect.any(String) } });
    expect(headOf(on)).toBe(base);

    const off = await workspace('off');
    const offWriters = await seedConfigWriters(off.projectId, off.accountId, 'cvwd');
    const offFiler = (await createAccountToken({ accountId: off.accountId, userId: offWriters.filerId, name: 'synthetic-filer' })).secretKey;
    expect((await edit(as(off, offFiler), 'kortix.yaml', changed, blobSha(MANIFEST))).status).toBe(200);
    // `fileAt` trims the file's last newline.
    expect(fileAt(off.bare, 'kortix.yaml')).toBe(changed.trimEnd());
  });

  test('flag on: a secret in the file: 422 config_secret_detected, nothing saved', async () => {
    const w = await workspace('on');
    // Synthetic, assembled at runtime: no literal a secret scanner flags.
    const token = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await edit(w, 'kortix.yaml', `${MANIFEST}# ${token}\n`, blobSha(MANIFEST));
    expect(r).toMatchObject({ status: 422, body: { code: 'config_secret_detected' } });
    expect(headOf(w)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);
  });

  test('flag on: valid YAML that is no valid manifest: 409 manifest_invalid with the issues (today\'s write refusal), nothing saved', async () => {
    const w = await workspace('on');
    const base = headOf(w);
    const r = await edit(w, 'kortix.yaml', 'agents: 5\n', blobSha(MANIFEST));
    expect(r).toMatchObject({ status: 409, body: { code: 'manifest_invalid' } });
    expect(Array.isArray(r.body.issues)).toBe(true);
    expect(headOf(w)).toBe(base);
  });

  test('flag on: another writer lands before every commit: 503 config_busy after three saves, nothing of this edit saved', async () => {
    const w = await workspace('on');
    let others = 0;
    fake.beforeCommit = (volumeId) => {
      others++;
      fake.land(volumeId, { [`agents/other-${others}.md`]: 'Another writer.\n' });
    };
    const mark = fake.writes.length;
    const r = await edit(w, 'kortix.yaml', EDITED, blobSha(MANIFEST));
    expect(r).toMatchObject({ status: 503, body: { code: 'config_busy' } });
    expect(plansSince(mark).length).toBe(3);
    expect(fileAtHead(w, 'kortix.yaml')).toBe(MANIFEST);
  });

  test('flag on: every commit call answers 503: 503 config_save_unknown, the save is not sent again', async () => {
    const w = await workspace('on');
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await edit(w, 'kortix.yaml', EDITED, blobSha(MANIFEST));
    expect(r).toMatchObject({ status: 503, body: { code: 'config_save_unknown' } });
    // One save: one plan, its three commit calls (P4.1's own repeats), nothing more.
    expect(plansSince(mark).length).toBe(1);
    expect(commitsSince(mark).length).toBe(3);
  });
});

describe('imports', () => {
  test('flag on: a concurrent write declares in an imported file the agent this edit adds to kortix.yaml, both on the same base: 409 manifest_invalid, nothing of this edit saved', async () => {
    const IMPORTING = `${MANIFEST}imports:\n  - team/helper.yaml\n`;
    const HELPER = 'agents:\n  helper:\n    tools: "*"\n';
    const w = await workspace('on', { volume: { 'kortix.yaml': IMPORTING, 'team/helper.yaml': HELPER } });
    const withDup = IMPORTING.replace('agents:\n', 'agents:\n  twin:\n    tools: "*"\n');
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'team/helper.yaml': `${HELPER}  twin:\n    tools: "*"\n` });
    };
    const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/files/content`, {
      path: 'kortix.yaml',
      ref: 'main',
      content: withDup,
      expected_revision: blobSha(IMPORTING),
    });
    expect(other).not.toBeNull();
    expect(r).toMatchObject({ status: 409, body: { code: 'manifest_invalid' } });
    expect(headOf(w)).toBe(other!);
    expect(fileAtHead(w, 'kortix.yaml')).toBe(IMPORTING);
  });
});
