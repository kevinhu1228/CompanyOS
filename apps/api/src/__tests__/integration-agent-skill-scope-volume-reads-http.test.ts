/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream, Platinum faked at `fetch`): on a workspace served from its config
 * volume, a read at a version (`vc_…`) hides an agent's or a skill's files at
 * the paths the manifest of that version names, as a git read at a commit does.
 *
 * Version V1 holds the `writer` agent's prompt at `prompts/writer.md` and the
 * `notes` skill at `lib/skills/notes/`; V2 moves them to `agents/writer.md`
 * and `skills/notes/`. The head config names the V2 paths only. One member
 * (IN) is granted both; another (OUT) is scoped out of both.
 * - `files/content`, `files/raw`, `files` and `files/search` at V1 leave out,
 *   or answer as missing, the V1 paths.
 * - V4 and V5 hold V1's files, and their manifest also imports a file: V4
 *   does not hold it, V5 holds it as text that is not YAML. `files/content`
 *   at either still answers the V1 paths as missing: the root names them, as
 *   the head config reads a root whose imports fail.
 * - V6 holds V1's files, and its manifest is not YAML. `files/content` at V6
 *   still answers the V1 paths as missing: V5, the newest earlier version
 *   whose root is YAML, names them, as the head config reads a head that is
 *   not YAML.
 * - V7 holds V1's files; its root names only `editor` and imports
 *   `shared/team.yaml`, which declares `writer` and `notes` at the V1 paths.
 *   V8 does not hold the imported file, V9 holds it as text that is not YAML.
 *   `files/content` at V8 and V9 answers the V1 paths as missing: V7, the
 *   newest earlier version whose imports resolve, names them.
 * - `commits/:sha`, `commits/:sha/diff` (V2 against V1) and `version-diff`
 *   leave out the V1 paths, which V2 deletes.
 * - `files/archive` at V1 refuses (403) a folder that holds the V1 paths, as
 *   the git archive refuses one: a zip cannot leave a file out.
 * - A read with no `ref` serves the volume head (V3, where `writer`'s prompt
 *   moved to `private/writer.md`, a path the git branch never names): it hides
 *   the paths the V3 manifest names.
 * - The in-scope member and the owner see every file.
 * - The owner's reads load no config and read no parent version.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { upsertResourceGrant } = await import('../iam/resource-grants');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const configSummary = await import('../projects/config-summary/service');
const resourceConfigAt = await import('../projects/lib/resource-config-at');
const volumeFiles = await import('../projects/lib/config-volume-files');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const V1 = V(1);
const V2 = V(2);
const skillFile = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;
const OLD_PROMPT = 'You write. Old private prompt.\n';
const NOTES = skillFile('notes', 'Keep private notes.');
const V1_FILES = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  writer:\n    prompt_file: prompts/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: lib/skills/notes\n',
  'prompts/writer.md': OLD_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'lib/skills/notes/SKILL.md': NOTES,
  'docs/guide.md': 'A guide.\n',
};
const V2_FILES = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n',
  'agents/writer.md': 'You write. New private prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': NOTES,
  'docs/guide.md': 'A guide.\nA new line.\n',
};
const V3 = V(3);
/** The volume head: `writer`'s prompt moves to a path only this version's manifest names. */
const V3_FILES = {
  ...Object.fromEntries(Object.entries(V2_FILES).filter(([path]) => path !== 'agents/writer.md')),
  'kortix.yaml': V2_FILES['kortix.yaml'].replace('prompt_file: agents/writer.md', 'prompt_file: private/writer.md'),
  'private/writer.md': 'You write. Head private prompt.\n',
};
/** The files of V1 that only the V1 manifest names as `writer`'s and `notes`'s. */
const OLD_PATHS = ['lib/skills/notes/SKILL.md', 'prompts/writer.md'];
/** V1's files, with a manifest that also imports a file this version does not hold. */
const V4 = V(4);
const V4_FILES = { ...V1_FILES, 'kortix.yaml': `${V1_FILES['kortix.yaml']}imports:\n  - shared/team.yaml\n` };
/** V4's files, with the imported file present and not YAML. */
const V5 = V(5);
const V5_FILES = { ...V4_FILES, 'shared/team.yaml': 'agents: [unclosed\n' };
/** V1's files, with a manifest that is not YAML. */
const V6 = V(6);
const V6_FILES = { ...V1_FILES, 'kortix.yaml': 'agents: [unclosed\n' };
/** V1's files, with a root that names only `editor` and an imported file that declares `writer` and `notes` at the V1 paths. */
const V7 = V(7);
const V7_FILES = {
  ...V1_FILES,
  'kortix.yaml': 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n',
  'shared/team.yaml': 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n',
};
/** V7's files without the imported file. */
const V8 = V(8);
const V8_FILES = Object.fromEntries(Object.entries(V7_FILES).filter(([path]) => path !== 'shared/team.yaml'));
/** V7's files, with the imported file as text that is not YAML. */
const V9 = V(9);
const V9_FILES = { ...V7_FILES, 'shared/team.yaml': 'agents: [unclosed\n' };

type Who = 'OWNER' | 'IN' | 'OUT';
const fake = fakePlatinum();
const upstream = createLocalGitUpstream('agent-skill-scope-volume-reads', V2_FILES);
let projectId = '';
const secrets = {} as Record<Who, string>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-volume-reads-http');
  fake.install();
  // The head is the last version: V3.
  const w = await workspaceWithVolume(fake, 'agent-skill-scope-volume-reads', {
    [V1]: V1_FILES,
    [V2]: V2_FILES,
    [V4]: V4_FILES,
    [V5]: V5_FILES,
    [V6]: V6_FILES,
    [V7]: V7_FILES,
    [V8]: V8_FILES,
    [V9]: V9_FILES,
    [V3]: V3_FILES,
  });
  projectId = w.projectId;
  await db
    .update(projects)
    .set({ repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } })
    .where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const users: Record<Who, string> = { OWNER: crypto.randomUUID(), IN: crypto.randomUUID(), OUT: crypto.randomUUID() };
  await insertIntoView(db, accountMembers, [
    { userId: users.OWNER, accountId, accountRole: 'owner', isSuperAdmin: false },
    { userId: users.IN, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: users.OUT, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, Object.values(users).map((userId) => ({ accountId, projectId, userId, projectRole: 'manager' })));
  for (const who of Object.keys(users) as Who[]) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `agent-skill-scope-volume-reads-${who}`, agentGrant: null as any })).secretKey;
  }
  for (const [resourceType, resourceId] of [['agent', 'writer'], ['skill', 'notes']] as const) {
    await upsertResourceGrant({ accountId, projectId, resourceType, resourceId, principalType: 'member', principalId: users.IN, grantedBy: users.OWNER });
  }
});

afterAll(async () => {
  fake.uninstall();
  if (projectId) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
  upstream.remove();
});

const as = (who: Who, path: string) => app.request(`/v1/projects/${projectId}${path}`, { headers: { Authorization: `Bearer ${secrets[who]}` } });
const jsonAs = async (who: Who, path: string) => {
  const res = await as(who, path);
  return { status: res.status, body: (await res.json()) as any };
};
const paths = (entries: Array<{ path: string }>) => entries.map((e) => e.path).sort();

describe('reads at a config volume version', () => {
  test('files/content and files/raw at V1 answer the V1 paths of a hidden agent or skill as missing files', async () => {
    for (const path of OLD_PATHS) {
      expect([path, await jsonAs('OUT', `/files/content?path=${path}&ref=${V1}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
      expect([path, (await as('OUT', `/files/raw?path=${path}&ref=${V1}`)).status]).toEqual([path, 404]);
    }
    expect((await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${V1}`)).status).toBe(200);
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await jsonAs(who, `/files/content?path=prompts/writer.md&ref=${V1}`)).body.content).toBe(OLD_PROMPT);
      expect(await (await as(who, `/files/raw?path=lib/skills/notes/SKILL.md&ref=${V1}`)).text()).toBe(NOTES);
    }
  });

  test('at a version whose import is missing or not YAML, files/content hides the paths its root names', async () => {
    for (const version of [V4, V5]) {
      for (const path of OLD_PATHS) {
        expect([version, path, await jsonAs('OUT', `/files/content?path=${path}&ref=${version}`)]).toEqual([version, path, { status: 404, body: { error: 'File not found' } }]);
      }
      expect([version, (await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${version}`)).status]).toEqual([version, 200]);
      for (const who of ['IN', 'OWNER'] as const) {
        expect([version, who, (await jsonAs(who, `/files/content?path=prompts/writer.md&ref=${version}`)).body.content]).toEqual([version, who, OLD_PROMPT]);
        expect([version, who, (await jsonAs(who, `/files/content?path=lib/skills/notes/SKILL.md&ref=${version}`)).body.content]).toEqual([version, who, NOTES]);
      }
    }
  });

  test('at a version whose root is not YAML, files/content hides the paths the newest earlier version with a YAML root names', async () => {
    for (const path of OLD_PATHS) {
      expect([path, await jsonAs('OUT', `/files/content?path=${path}&ref=${V6}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    }
    expect((await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${V6}`)).status).toBe(200);
    for (const who of ['IN', 'OWNER'] as const) {
      expect([who, (await jsonAs(who, `/files/content?path=prompts/writer.md&ref=${V6}`)).body.content]).toEqual([who, OLD_PROMPT]);
      expect([who, (await jsonAs(who, `/files/content?path=lib/skills/notes/SKILL.md&ref=${V6}`)).body.content]).toEqual([who, NOTES]);
    }
  });

  test('at a version whose imports fail, files/content hides the paths the newest earlier version whose imports resolve names', async () => {
    for (const version of [V8, V9]) {
      for (const path of OLD_PATHS) {
        expect([version, path, await jsonAs('OUT', `/files/content?path=${path}&ref=${version}`)]).toEqual([version, path, { status: 404, body: { error: 'File not found' } }]);
      }
      expect([version, (await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${version}`)).status]).toEqual([version, 200]);
      for (const who of ['IN', 'OWNER'] as const) {
        expect([version, who, (await jsonAs(who, `/files/content?path=prompts/writer.md&ref=${version}`)).body.content]).toEqual([version, who, OLD_PROMPT]);
        expect([version, who, (await jsonAs(who, `/files/content?path=lib/skills/notes/SKILL.md&ref=${version}`)).body.content]).toEqual([version, who, NOTES]);
      }
    }
  });

  test('a read with no ref hides the paths the volume head names, not the git branch', async () => {
    expect(await jsonAs('OUT', '/files/content?path=private/writer.md')).toEqual({ status: 404, body: { error: 'File not found' } });
    expect((await as('OUT', '/files/raw?path=private/writer.md')).status).toBe(404);
    expect((await jsonAs('OUT', '/files/history?path=private/writer.md')).status).toBe(404);
    expect((await jsonAs('OUT', '/commits?path=private/writer.md')).status).toBe(404);
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await jsonAs(who, '/files/content?path=private/writer.md')).body.content).toBe('You write. Head private prompt.\n');
      expect((await jsonAs(who, '/files/history?path=private/writer.md')).status).toBe(200);
    }
  });

  test('files and files/search at V1 leave out the V1 paths of a hidden agent or skill', async () => {
    const out = paths((await jsonAs('OUT', `/files?ref=${V1}`)).body);
    expect(out).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect((await jsonAs('OUT', `/files/search?q=private&content=1&ref=${V1}`)).body.results).toEqual([]);
    expect((await jsonAs('OUT', `/files/search?q=SKILL&ref=${V1}`)).body.results).toEqual([]);
    for (const who of ['IN', 'OWNER'] as const) {
      expect(paths((await jsonAs(who, `/files?ref=${V1}`)).body)).toEqual([...out, ...OLD_PATHS].sort());
      expect(paths((await jsonAs(who, `/files/search?q=private&content=1&ref=${V1}`)).body.results)).toEqual(OLD_PATHS);
    }
  });

  test('files/archive at V1 refuses a folder that holds the V1 paths of a hidden agent or skill; with no ref, a folder the volume head names', async () => {
    for (const folder of ['lib/skills/notes', 'prompts']) {
      expect([folder, (await jsonAs('OUT', `/files/archive?path=${folder}&ref=${V1}`)).status]).toEqual([folder, 403]);
    }
    expect((await jsonAs('OUT', '/files/archive?path=private')).status).toBe(403);
    const docs = await as('OUT', `/files/archive?path=docs&ref=${V1}`);
    expect(docs.status).toBe(200);
    expect(Buffer.from(await docs.arrayBuffer()).includes('guide.md')).toBe(true);
    for (const who of ['IN', 'OWNER'] as const) {
      const notes = await as(who, `/files/archive?path=lib/skills/notes&ref=${V1}`);
      expect([who, notes.status, notes.headers.get('Content-Type')]).toEqual([who, 200, 'application/zip']);
      expect(Buffer.from(await notes.arrayBuffer()).includes('SKILL.md')).toBe(true);
    }
  });

  test('a version\'s files and diff, and version-diff, leave out the files its parent version names as hidden', async () => {
    const detail = await jsonAs('OUT', `/commits/${V2}`);
    expect(detail.status).toBe(200);
    expect(paths(detail.body.files)).toEqual(['docs/guide.md', 'kortix.yaml']);
    const diff = await jsonAs('OUT', `/commits/${V2}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.patch).toContain('+A new line.');
    expect(diff.body.patch).not.toContain('private');
    expect(await jsonAs('OUT', `/commits/${V2}/diff?path=prompts/writer.md`)).toEqual({ status: 404, body: { error: 'File not found' } });
    expect((await jsonAs('OUT', `/version-diff?from=${V2}&into=${V1}`)).body).toMatchObject({ files_changed: 2 });
    for (const who of ['IN', 'OWNER'] as const) {
      expect(paths((await jsonAs(who, `/commits/${V2}`)).body.files)).toEqual(['agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'lib/skills/notes/SKILL.md', 'prompts/writer.md', 'skills/notes/SKILL.md']);
      expect((await jsonAs(who, `/commits/${V2}/diff`)).body.patch).toContain('-You write. Old private prompt.');
      expect((await jsonAs(who, `/version-diff?from=${V2}&into=${V1}`)).body).toMatchObject({ files_changed: 6 });
    }
  });
});

describe('a caller who sees every object', () => {
  test("the owner's version diff, version-diff and files/content at a version load no config and read no parent version", async () => {
    const seams = {
      headConfig: spyOn(configSummary, 'savedProjectConfig'),
      versionConfig: spyOn(resourceConfigAt, 'declaredResourcesAt'),
      parents: spyOn(volumeFiles, 'volumeVersionParent'),
    };
    const reads = async (who: Who) => {
      for (const seam of Object.values(seams)) seam.mockClear();
      for (const path of [`/commits/${V2}/diff`, `/version-diff?from=${V2}&into=${V1}`, `/files/content?path=docs/guide.md&ref=${V1}`]) {
        const res = await as(who, path);
        expect([who, path, res.status]).toEqual([who, path, 200]);
        await res.arrayBuffer();
      }
      return Object.fromEntries(Object.entries(seams).map(([name, seam]) => [name, seam.mock.calls.length > 0]));
    };
    try {
      expect(await reads('OWNER')).toEqual({ headConfig: false, versionConfig: false, parents: false });
      // The same reads by a scoped-out member pass every seam: the counters see the loads.
      expect(await reads('OUT')).toEqual({ headConfig: true, versionConfig: true, parents: true });
    } finally {
      for (const seam of Object.values(seams)) seam.mockRestore();
    }
  });
});
