/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the volume half of the config import of Config Volume
 * Plan P3.2.
 *
 * - The first import saves ONE version whose tree equals the git config tree:
 *   same paths, same bytes (a binary and a zero-byte file included), the
 *   executable bit as mode 0o755, a symlink as the bytes of its file, no file
 *   outside the config paths; author `Import`, message `Import from git <sha>`;
 *   one audit event with counts and no path.
 * - A second import makes zero Platinum writes and answers `already_imported`.
 * - A change of the same size, and a change of the mode alone, save exactly
 *   that file.
 * - A push between `tip()` and `read()` does not reach the version.
 * - A read-back that differs from git fails the import.
 * - Each version the import saves is recorded in the path index with the
 *   paths it changed, author `Import` and its message.
 * The refusals of the volume half are `integration-config-import-refusals.test.ts`;
 * an unindexed head and a workspace with no manifest are
 * `integration-config-import-index.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

const { and, eq } = await import('drizzle-orm');
const { auditEvents, configVersionPaths } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { configVolumeName, findConfigVolume, readConfigTree, readConfigFileBytes } = await import('../projects/config-volume');
const { gitConfigImportReader } = await import('../projects/config-source');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { resolveCommitSha } = await import('../projects/git');
const { withProjectGitAuth } = await import('../projects/lib/git');
const { importWorkspaceConfigFromGit, configTreeHash, ConfigImportVerifyError, CONFIG_IMPORT_SCRIPT, CONFIG_IMPORT_AUDIT_ACTION } = await import('../projects/config-volume/import');
const { listVersionsOfPath } = await import('../projects/config-volume/paths');
const { cleanupFixtures, headOf, installFakePlatinum, platinum, pushRaw, refusalOf, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-volume-import');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

/** Bytes that are not valid UTF-8: a text round trip would change them. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0x9f]);

const CONFIG_FILES: Record<string, string | Buffer> = {
  'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: guides/prompts/writer.md\n',
  'guides/prompts/writer.md': 'You write.\n',
  'skills/notes/SKILL.md': '# Notes\n',
  'skills/notes/logo.png': PNG,
  'skills/notes/empty.md': '',
  'workflows/nightly.yaml': 'steps: []\n',
  'tools/run.sh': '#!/bin/sh\necho run\n',
  'triggers/daily.yaml': 'triggers: []\n',
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`agents/agent-${i}.md`, `Agent ${i}.\n`])),
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`skills/notes/ref-${i}.md`, `Reference ${i}.\n`])),
};
const OTHER_FILES: Record<string, string> = {
  'README.md': '# Workspace\n',
  'memory/notes.md': 'remember\n',
  'apps/site/index.html': '<p>site</p>\n',
  'guides/agents.md': '# Agents, through a link\n',
};

/** The workspace: CONFIG_FILES, OTHER_FILES, `tools/run.sh` executable, and `AGENTS.md` a symlink to `guides/agents.md`. */
async function linkedWorkspace(label: string, metadata?: Record<string, unknown>) {
  const ws = await workspace(label, { ...CONFIG_FILES, ...OTHER_FILES }, metadata ? { metadata } : {});
  pushRaw(ws.repo, [
    ['chmod', '+x', 'tools/run.sh'],
    ['ln', '-s', 'guides/agents.md', 'AGENTS.md'],
  ]);
  return ws;
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const EXPECTED: Record<string, Buffer> = {
  ...Object.fromEntries(Object.entries(CONFIG_FILES).map(([p, c]) => [p, typeof c === 'string' ? Buffer.from(c) : c])),
  'AGENTS.md': Buffer.from(OTHER_FILES['guides/agents.md']!),
};
const expectedTree = () =>
  Object.entries(EXPECTED).map(([path, bytes]) => ({ path, size: bytes.byteLength, mode: path === 'tools/run.sh' ? 0o755 : 0o644, sha256: sha256(bytes) }));

const indexOf = (projectId: string) =>
  db.select().from(configVersionPaths).where(eq(configVersionPaths.projectId, projectId)).orderBy(configVersionPaths.versionId, configVersionPaths.path);

async function volumeFiles(projectId: string): Promise<Record<string, Buffer>> {
  const cv = (await findConfigVolume(projectId))!;
  const out: Record<string, Buffer> = {};
  for (const e of await readConfigTree(cv)) out[e.path] = Buffer.from(await readConfigFileBytes(cv, e.path));
  return out;
}

describe('config import into the volume', () => {
  test('the first import saves one version equal to the git config tree; a re-run writes nothing; a same-size change and a mode change save one file each', async () => {
    const { projectId, accountId, repo } = await linkedWorkspace('config-import-main');
    platinum.reset();

    const first = await importWorkspaceConfigFromGit(projectId, { actor: { via: 'operator', userId: null } });
    const tip = tipSha(repo);
    const vol = platinum.volumes.get(configVolumeName(projectId))!;
    const files = Object.keys(EXPECTED).length;
    expect(first).toMatchObject({
      status: 'imported',
      git_sha: tip,
      files,
      changed_files: files,
      version_id: headOf(vol).id,
      manifest_path: 'kortix.yaml',
      links: 1,
      content_links: 0,
      executables: 1,
      modes_unconfirmed: 0,
    });
    expect(first.classes).toEqual({ manifest: 1, convention: files - 2, reference: 1, closure: 0 });
    expect(first.tree_sha256).toBe(configTreeHash(expectedTree()));
    // ONE version on top of the volume's creation, with author, message and the executable bit.
    expect(vol.commits).toHaveLength(2);
    expect(platinum.plans).toHaveLength(1);
    expect(platinum.plans[0]).toMatchObject({ on_behalf_of: { kind: 'system', id: 'import', label: 'Import' }, message: `Import from git ${tip}` });
    expect(platinum.plans[0]!.files.filter((f) => f.mode === 0o755).map((f) => f.path)).toEqual(['/tools/run.sh']);
    // Same paths, same bytes (binary, zero-byte, the link's file), and nothing outside the config paths.
    const onVolume = await volumeFiles(projectId);
    expect(Object.keys(onVolume).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [path, bytes] of Object.entries(EXPECTED)) expect(onVolume[path]!.equals(bytes)).toBe(true);
    expect((await findConfigVolume(projectId))!.head).toBe(first.version_id);
    // One audit event: counts and the version, no file path.
    const events = await db.select().from(auditEvents).where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.action, CONFIG_IMPORT_AUDIT_ACTION)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ accountId, resourceId: projectId, after: { git_sha: tip, version_id: first.version_id, files, changed_files: files, links: 1, executables: 1 } });
    expect(JSON.stringify(events[0]!.after)).not.toContain('agents/');
    // The path index: every file, by Import, with the version's message.
    const indexed = await indexOf(projectId);
    expect(indexed.map((r) => r.path).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(new Set(indexed.map((r) => `${r.versionId} ${r.authorKind} ${r.authorId} ${r.authorLabel} ${r.message}`))).toEqual(
      new Set([`${first.version_id} system import Import Import from git ${tip}`]),
    );

    platinum.reset();
    const second = await importWorkspaceConfigFromGit(projectId);
    expect(second).toMatchObject({ status: 'already_imported', version_id: first.version_id, changed_files: 0, tree_sha256: first.tree_sha256, modes_unconfirmed: 0 });
    expect(platinum.writes()).toEqual([]);

    // The same size, other bytes: a size comparison alone would miss it.
    await repo.push({ 'agents/agent-3.md': 'Agent X.\n', 'README.md': '# Changed, not config\n' });
    platinum.reset();
    const third = await importWorkspaceConfigFromGit(projectId);
    expect(third).toMatchObject({ status: 'imported', files, changed_files: 1, changed_bytes: 'Agent X.\n'.length });
    expect(platinum.plans.map((p) => p.files.map((f) => f.path))).toEqual([['/agents/agent-3.md']]);
    expect((await volumeFiles(projectId))['agents/agent-3.md']!.toString()).toBe('Agent X.\n');
    // Only the file the version changed.
    expect((await indexOf(projectId)).filter((r) => r.versionId === third.version_id).map((r) => r.path)).toEqual(['agents/agent-3.md']);
    expect((await listVersionsOfPath(projectId, 'agents/agent-3.md')).map((c) => c.versionId)).toEqual([third.version_id!, first.version_id!]);

    // The executable bit alone.
    pushRaw(repo, [['chmod', '-x', 'tools/run.sh']]);
    platinum.reset();
    const fourth = await importWorkspaceConfigFromGit(projectId);
    expect(fourth).toMatchObject({ status: 'imported', changed_files: 1, executables: 0 });
    expect(platinum.plans[0]!.files).toMatchObject([{ path: '/tools/run.sh', mode: 0o644 }]);
    expect(vol.commits).toHaveLength(4);
  });

  test('a push between tip() and read() does not reach the version: every file is read at the pinned commit', async () => {
    const { projectId, repo } = await workspace('config-import-race', { ...CONFIG_FILES });
    const row = (await loadProjectRow(projectId))!;
    const real = gitConfigImportReader(row);
    let pushed = '';
    const reader = {
      tip: () => real.tip(),
      read: async (tip: Parameters<typeof real.read>[0]) => {
        pushed = await repo.push({ 'agents/agent-1.md': 'Agent 1, pushed during the import.\n' });
        // The replica's mirror fetches the push too: the branch name now names the new commit.
        expect(await resolveCommitSha(await withProjectGitAuth(row), undefined, true)).toBe(pushed);
        return real.read(tip);
      },
    };
    const before = tipSha(repo);
    const result = await importWorkspaceConfigFromGit(projectId, { reader });
    expect(pushed).not.toBe(before);
    expect(result.git_sha).toBe(before);
    expect((await volumeFiles(projectId))['agents/agent-1.md']!.toString()).toBe('Agent 1.\n');
  });

  test('a read-back that differs from git fails the import with the version and the path', async () => {
    const { projectId } = await workspace('config-import-verify', { ...CONFIG_FILES });
    platinum.reset();
    platinum.tamper = '/agents/agent-2.md';
    const err = await refusalOf(importWorkspaceConfigFromGit(projectId));
    platinum.tamper = null;
    expect(err).toBeInstanceOf(ConfigImportVerifyError);
    expect(err!.paths).toEqual(['agents/agent-2.md']);
  });
});
