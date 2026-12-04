/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read of an older version decides the hidden paths from the
 * head config and from the config of the version read. The workspace:
 * `helpers/agent-skill-scope-workspace.ts`: at its first commit the `writer`
 * prompt is `prompts/writer.md` and the `notes` skill is `lib/skills/notes/`;
 * both moved since.
 * - At the first commit, a member outside both scopes gets neither old path
 *   from `files/archive`, `files/content`, `files/raw`, `files/search`,
 *   `files` (the list), `files/history`, `commits?path=`, `commits/:sha` or
 *   `commits/:sha/diff`.
 * - A folder page whose cursor names the first commit leaves them out too,
 *   whatever `ref` the request names.
 * - An in-scope member and the owner read them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { scopedWorkspace, type ScopedWorkspace } from './helpers/agent-skill-scope-workspace';
import { encodeDirectoryCursor } from '../projects/git/files';

let w: ScopedWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-history-reads-http');
  w = await scopedWorkspace('agent-skill-scope-history-reads');
});

afterAll(async () => {
  await w?.remove();
});

const OLD_PATHS = ['prompts/writer.md', 'lib/skills/notes/SKILL.md'];

describe('GET files/archive at an older version', () => {
  test("a hidden skill's and a hidden agent's old folders are refused to the scoped-out member", async () => {
    for (const path of ['lib/skills/notes', 'lib', 'prompts']) {
      const res = await w.as('OUT', `/files/archive?ref=${w.oldSha}&path=${path}`);
      expect([path, res.status]).toEqual([path, 403]);
    }
    // A folder that holds no hidden file, in that version or at the head, still archives.
    const open = await w.as('OUT', `/files/archive?ref=${w.oldSha}&path=docs`);
    expect(open.status).toBe(200);
    await open.arrayBuffer();
  });

  test('an in-scope member and the owner archive the old folders', async () => {
    for (const who of ['IN', 'OWNER'] as const) {
      for (const path of ['lib/skills/notes', 'prompts']) {
        const res = await w.as(who, `/files/archive?ref=${w.oldSha}&path=${path}`);
        expect([who, path, res.status]).toEqual([who, path, 200]);
        expect(res.headers.get('content-type')).toBe('application/zip');
        await res.arrayBuffer();
      }
    }
  });
});

describe('file reads at an older version', () => {
  test('files/content and files/raw answer an old hidden path as a missing file', async () => {
    for (const route of ['content', 'raw']) {
      for (const path of OLD_PATHS) {
        const res = await w.as('OUT', `/files/${route}?path=${path}&ref=${w.oldSha}`);
        expect([route, path, res.status]).toEqual([route, path, 404]);
        expect(await res.json()).toEqual({ error: 'File not found' });
        for (const who of ['IN', 'OWNER'] as const) {
          const ok = await w.as(who, `/files/${route}?path=${path}&ref=${w.oldSha}`);
          expect([who, route, path, ok.status]).toEqual([who, route, path, 200]);
          await ok.arrayBuffer();
        }
      }
    }
  });

  test('files/search, the file list and files/history leave the old hidden paths out', async () => {
    const search = await w.jsonAs('OUT', `/files/search?q=private&content=1&ref=${w.oldSha}`);
    expect(search.status).toBe(200);
    expect(search.body.results).toEqual([]);
    const names = await w.jsonAs('OUT', `/files/search?q=writer&ref=${w.oldSha}`);
    expect(names.body.results.map((r: { path: string }) => r.path)).not.toContain('prompts/writer.md');
    const list = await w.jsonAs('OUT', `/files?ref=${w.oldSha}`);
    expect(list.status).toBe(200);
    const listed = list.body.map((f: { path: string }) => f.path);
    expect(listed).toContain('docs/guide.md');
    for (const path of OLD_PATHS) expect(listed).not.toContain(path);
    for (const path of OLD_PATHS) {
      const history = await w.jsonAs('OUT', `/files/history?path=${path}&ref=old`);
      expect([path, history.status]).toEqual([path, 404]);
      const commits = await w.jsonAs('OUT', `/commits?path=${path}&ref=old`);
      expect([path, commits.status]).toEqual([path, 404]);
    }
    const inSearch = await w.jsonAs('IN', `/files/search?q=private&content=1&ref=${w.oldSha}`);
    expect(inSearch.body.results.map((r: { path: string }) => r.path).sort()).toEqual(['lib/skills/notes/SKILL.md', 'prompts/writer.md']);
    const inList = (await w.jsonAs('IN', `/files?ref=${w.oldSha}`)).body.map((f: { path: string }) => f.path);
    for (const path of OLD_PATHS) expect(inList).toContain(path);
    expect((await w.jsonAs('IN', `/files/history?path=prompts/writer.md&ref=old`)).status).toBe(200);
  });

  test('a folder page whose cursor names the first commit leaves the old hidden paths out, at the head ref', async () => {
    // The cursor's key sorts before every entry, so the page holds the whole folder at the first commit.
    const page = (who: 'IN' | 'OUT' | 'OWNER', folder: string) =>
      w.jsonAs(who, `/files?depth=1&path=${folder}&ref=main&cursor=${encodeDirectoryCursor(w.oldSha, folder, `${folder}/!`)}`);
    for (const folder of ['prompts', 'lib/skills/notes']) {
      const out = await page('OUT', folder);
      expect([folder, out.status, out.body.entries]).toEqual([folder, 200, []]);
    }
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await page(who, 'prompts')).body.entries.map((e: { path: string }) => e.path)).toEqual(['prompts/writer.md']);
      expect((await page(who, 'lib/skills/notes')).body.entries.map((e: { path: string }) => e.path)).toEqual(['lib/skills/notes/SKILL.md']);
    }
  });

  test('the first commit and its diff leave the old hidden paths out', async () => {
    const detail = await w.jsonAs('OUT', `/commits/${w.oldSha}`);
    expect(detail.status).toBe(200);
    const files = detail.body.files.map((f: { path: string }) => f.path);
    expect(files).toContain('agents/editor.md');
    for (const path of OLD_PATHS) expect(files).not.toContain(path);
    const diff = await w.jsonAs('OUT', `/commits/${w.oldSha}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.patch).toContain('agents/editor.md');
    expect(diff.body.patch).not.toContain('Old private prompt');
    expect(diff.body.patch).not.toContain('Keep private notes.');
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await w.jsonAs(who, `/commits/${w.oldSha}/diff`)).body.patch).toContain('Old private prompt');
    }
  });
});
