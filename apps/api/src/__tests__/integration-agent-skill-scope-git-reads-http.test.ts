/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the git reads that show a version's or a commit's files apply
 * the agent and skill scope the file routes apply. The workspace:
 * `helpers/agent-skill-scope-workspace.ts`.
 * - `GET commits?path=`, `GET commits/:sha`, `GET commits/:sha/diff` and
 *   `GET version-diff` leave out an agent's or a skill's files outside the
 *   caller's scope.
 * - A commit that replaces a kept file (`skills`) with a hidden skill folder
 *   below it keeps the hidden file out of the diff, and so does a hidden file
 *   whose name, or the name it moves to, is not UTF-8.
 * - An in-scope member and the owner see every file.
 * - The owner's reads load no config and read no parent commit: the scope
 *   returns before any of them for a caller who sees every object.
 * - The config at a commit is its manifest alone: no SKILL.md is read there.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ODD_TEXT, scopedWorkspace, type ScopedWorkspace, type Who } from './helpers/agent-skill-scope-workspace';

const configSummary = await import('../projects/config-summary/service');
const resourceConfigAt = await import('../projects/lib/resource-config-at');
const commits = await import('../projects/git/commits');
const repoFiles = await import('../projects/git/files');

let w: ScopedWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-git-reads-http');
  w = await scopedWorkspace('agent-skill-scope-git-reads');
});

afterAll(async () => {
  await w?.remove();
});

describe('git commit routes', () => {
  test("commits?path= answers a hidden agent's or skill's path as a missing file", async () => {
    for (const path of ['agents/writer.md', 'skills/notes', 'skills/notes/SKILL.md']) {
      const res = await w.jsonAs('OUT', `/commits?path=${path}`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    const open = await w.jsonAs('OUT', '/commits?path=agents/editor.md');
    expect(open.status).toBe(200);
    expect(open.body.commits.length).toBe(2);
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, '/commits?path=agents/writer.md');
      expect(res.status).toBe(200);
      expect(res.body.commits.map((c: { hash: string }) => c.hash)).toEqual([w.headSha, w.oldSha]);
    }
  });

  test("a commit's files leave out a hidden agent's or skill's files, under the new or the old name", async () => {
    const files = async (who: Who) => {
      const res = await w.jsonAs(who, `/commits/${w.headSha}`);
      expect(res.status).toBe(200);
      return (res.body.files as Array<{ path: string }>).map((f) => f.path).sort();
    };
    expect(await files('OUT')).toEqual(['agents/editor.md', 'kortix.yaml', 'skills/pdf/SKILL.md']);
    const every = ['agents/editor.md', 'agents/writer.md', 'kortix.yaml', 'skills/notes/SKILL.md', 'skills/pdf/SKILL.md'];
    expect(await files('IN')).toEqual(every);
    expect(await files('OWNER')).toEqual(every);
  });

  test("a commit's diff leaves out a hidden agent's or skill's files, and a hidden path is a missing file", async () => {
    const out = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
    expect(out.status).toBe(200);
    expect(out.body.patch).toContain('agents/editor.md');
    expect(out.body.patch).toContain('skills/pdf/SKILL.md');
    // kortix.yaml is not hidden and names both paths: only the hidden files' own patches must be absent.
    for (const hidden of ['b/agents/writer.md', 'prompts/writer.md b/', 'skills/notes/SKILL.md', 'private']) expect(out.body.patch).not.toContain(hidden);
    for (const path of ['agents/writer.md', 'skills/notes']) {
      const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff?path=${path}`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, `/commits/${w.headSha}/diff`);
      expect(res.body.patch).toContain('New private line.');
      expect(res.body.patch).toContain('skills/notes/SKILL.md');
    }
  });

  test('version-diff leaves a hidden agent\'s or skill\'s files out of every count', async () => {
    const counts = async (who: Who) => {
      const res = await w.jsonAs(who, '/version-diff?from=main&into=old');
      expect(res.status).toBe(200);
      return [res.body.files_changed, res.body.additions, res.body.deletions];
    };
    // kortix.yaml (+3 -2), agents/editor.md (+1), skills/pdf/SKILL.md (+5); agents/writer.md (renamed, +1) and skills/notes/SKILL.md (renamed) are left out.
    expect(await counts('OUT')).toEqual([3, 9, 2]);
    expect(await counts('IN')).toEqual([5, 10, 2]);
    expect(await counts('OWNER')).toEqual([5, 10, 2]);
  });
  test("a commit's diff keeps a hidden file out when a kept path it replaced names its parent folder", async () => {
    const out = await w.jsonAs('OUT', `/commits/${w.swapSha}/diff`);
    expect(out.status).toBe(200);
    expect(out.body.patch).toContain('diff --git a/skills b/skills');
    expect(out.body.patch).not.toContain('skills/notes/SKILL.md');
    expect(out.body.patch).not.toContain('Keep private notes.');
    const detail = await w.jsonAs('OUT', `/commits/${w.swapSha}`);
    expect(detail.body.files.map((f: { path: string }) => f.path)).toEqual(['skills']);
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, `/commits/${w.swapSha}/diff`);
      expect(res.body.patch).toContain('Keep private notes.');
    }
  });

  test("a commit's diff keeps a hidden file out when its name, or the name it moves to, is not UTF-8", async () => {
    const out = await w.jsonAs('OUT', `/commits/${w.oddSha}/diff`);
    expect(out.status).toBe(200);
    expect(out.body.patch).toContain('+A new line.');
    for (const hidden of ['Private text under an odd name.', 'New private line.', 'skills/notes', 'agents/writer.md', 'drafts/']) expect(out.body.patch).not.toContain(hidden);
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, `/commits/${w.oddSha}/diff`);
      expect(res.body.patch).toContain(ODD_TEXT.trim());
      expect(res.body.patch).toContain('rename from agents/writer.md');
    }
  });
});

describe('a caller who sees every object', () => {
  test("the owner's commit diff, version-diff, files/content at a ref and model-defaults load no config and read no parent", async () => {
    const seams = {
      headConfig: spyOn(configSummary, 'savedProjectConfig'),
      versionConfig: spyOn(resourceConfigAt, 'declaredResourcesAt'),
      parents: spyOn(commits, 'commitParents'),
    };
    const reads = async (who: Who) => {
      for (const seam of Object.values(seams)) seam.mockClear();
      for (const path of [`/commits/${w.headSha}/diff`, '/version-diff?from=main&into=old', `/files/content?path=kortix.yaml&ref=${w.oldSha}`, '/model-defaults']) {
        const res = await w.as(who, path);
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

describe('the config at a commit', () => {
  test("a scoped-out member's commit diff reads each commit's manifest and no SKILL.md at a commit", async () => {
    const versionConfig = spyOn(resourceConfigAt, 'declaredResourcesAt');
    const read = spyOn(repoFiles, 'readRepoFile');
    const prefetched = spyOn(repoFiles, 'prefetchRepoFiles');
    try {
      const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
      expect(res.status).toBe(200);
      expect(versionConfig.mock.calls.map((call) => call[1]).sort()).toEqual([w.headSha, w.oldSha].sort());
      // The head config reads at the branch; a read at either commit is a version config's.
      const atCommit = (ref: unknown) => ref === w.headSha || ref === w.oldSha;
      const skillReads = [
        ...read.mock.calls.filter((call) => atCommit(call[2]) && String(call[1]).endsWith('SKILL.md')).map((call) => call[1]),
        ...prefetched.mock.calls.filter((call) => atCommit(call[2])).flatMap((call) => [...(call[1] as string[])].filter((path) => path.endsWith('SKILL.md'))),
      ];
      expect(skillReads).toEqual([]);
    } finally {
      versionConfig.mockRestore();
      read.mockRestore();
      prefetched.mockRestore();
    }
  });
});
