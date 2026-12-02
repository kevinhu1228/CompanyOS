/**
 * The git ConfigSource returns exactly what the git functions it wraps return,
 * on a real local upstream; options reach those functions; a bad version id
 * never reads anything; and git auth is resolved lazily, once.
 */
import { manifestCandidatePaths } from '@kortix/manifest-schema';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { RepoFileNotFoundError, listRepoFiles, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import type { GitBackedProject } from '../git/types';
import type { ProjectRow } from '../lib/serializers';
import { readManifest } from '../manifest-io';
import { upstreamTip, useGitStoreFixtures } from './__tests__/git-store-fixture';
import { gitConfigSource, gitConfigWriter } from './git';
import { ConfigVersionInvalidError, configSourceFor, configWriterFor } from './index';

const { fixture } = useGitStoreFixtures();

/** A projects-view row for `project`; `authed: false` drops the resolved git auth fields. */
function rowFor(project: GitBackedProject, authed: boolean): ProjectRow {
  const { gitAuthToken, gitAuthHeaders, ...bare } = project;
  const auth = authed ? { gitAuthToken: gitAuthToken ?? null, gitAuthHeaders: gitAuthHeaders ?? {} } : {};
  return { ...bare, ...auth, accountId: 'account-synthetic', metadata: {} } as unknown as ProjectRow;
}

describe('git ConfigSource reads what the wrapped functions read', () => {
  test('head is the default-branch commit resolveCommitSha returns', async () => {
    const f = await fixture();
    await f.push({ 'agents/worker.md': 'You are the worker, v2.\n' }, 'edit worker');
    const source = configSourceFor(f.project);
    expect(await source.head()).toBe(await upstreamTip(f));
    expect(await source.head()).toBe(await resolveCommitSha(f.project));
  });

  test('readFile at head and at an older version returns what readRepoFile returns', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'agents/worker.md': 'You are the worker, v2.\n' }, 'edit worker');
    const source = configSourceFor(f.project);

    expect(await source.readFile('agents/worker.md')).toBe(await readRepoFile(f.project, 'agents/worker.md'));
    expect(await source.readFile('agents/worker.md')).toBe('You are the worker, v2.\n');
    expect(await source.readFile('agents/worker.md', { at: first })).toBe(await readRepoFile(f.project, 'agents/worker.md', first));
    expect(await source.readFile('agents/worker.md', { at: first })).toBe('You are the worker.\n');
    await expect(source.readFile('agents/missing.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);
  });

  test('readTree returns what listRepoFiles returns; prefix names a directory, never a partial name', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'agents/reviewer.md': 'You review.\n', 'skills/notes/SKILL.md': null }, 'add reviewer, drop notes');
    const source = configSourceFor(f.project);
    const paths = async (opts?: { at?: string; prefix?: string }) => (await source.readTree(opts)).map((e) => e.path).sort();

    expect(await source.readTree()).toEqual(await listRepoFiles(f.project));
    expect(await paths()).toEqual(['agents/reviewer.md', 'agents/worker.md', 'kortix.yaml']);
    expect(await source.readTree({ at: first })).toEqual(await listRepoFiles(f.project, first));
    expect(await paths({ at: first })).toEqual(['agents/worker.md', 'kortix.yaml', 'skills/notes/SKILL.md']);
    expect(await paths({ prefix: 'agents' })).toEqual(['agents/reviewer.md', 'agents/worker.md']);
    expect(await paths({ prefix: 'agents/' })).toEqual(['agents/reviewer.md', 'agents/worker.md']);
    expect(await paths({ prefix: 'agent' })).toEqual([]);
    expect(await source.readTree({ at: first, prefix: 'skills' })).toEqual(await listRepoFiles(f.project, first, 'skills'));
  });

  test('readManifest returns what readManifest returns, and rethrowReadErrors reaches it', async () => {
    const f = await fixture();
    await f.push({ 'kortix.yaml': 'connectors: []\ndefault_agent: worker\n' }, 'set default agent');
    const viaSeam = await configSourceFor(f.project).readManifest();
    expect(viaSeam).toEqual(await readManifest(f.project));
    expect(viaSeam?.commit).toBe(await upstreamTip(f));

    const unreachable = { ...f.project, projectId: `${f.project.projectId}-gone`, repoUrl: join(f.root, 'missing.git') };
    expect(await readManifest(unreachable)).toBeNull();
    expect(await configSourceFor(unreachable).readManifest()).toBeNull();
    await expect(readManifest(unreachable, { rethrowReadErrors: true })).rejects.toThrow();
    await expect(configSourceFor(unreachable).readManifest({ rethrowReadErrors: true })).rejects.toThrow();
  });

  test('readManifestAt returns what readManifestFromRepo returns, and strictRef reaches it', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'kortix.yaml': 'connectors: []\ndefault_agent: worker\n' }, 'set default agent');
    const source = configSourceFor(f.project);
    const candidates = manifestCandidatePaths(f.project.manifestPath);

    const older = await source.readManifestAt(first);
    expect(older).toEqual(await readManifestFromRepo(f.project, candidates, first));
    expect(older?.content).toBe('connectors: []\n');
    expect(older?.commit).toBe(first);

    // A full sha that names no commit (the manifest's own blob): the tree read
    // fails, which strictRef turns from "absent" into a thrown error.
    const notACommit = await f.upstreamBlob('kortix.yaml');
    expect(await readManifestFromRepo(f.project, candidates, notACommit)).toBeNull();
    expect(await source.readManifestAt(notACommit)).toBeNull();
    await expect(readManifestFromRepo(f.project, candidates, notACommit, { strictRef: true })).rejects.toThrow(`git ls-tree ${notACommit} failed`);
    await expect(source.readManifestAt(notACommit, { strictRef: true })).rejects.toThrow(`git ls-tree ${notACommit} failed`);
  });
});

describe('git ConfigSource version ids', () => {
  test('an empty id, a branch name or a short sha is refused before any read or write', async () => {
    const f = await fixture();
    const source = configSourceFor(f.project);
    const writer = configWriterFor(f.project);
    const tip = await upstreamTip(f);
    for (const bad of ['', 'main', tip.slice(0, 12), tip.toUpperCase()]) {
      await expect(source.readFile('kortix.yaml', { at: bad })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(source.readTree({ at: bad })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(source.readManifestAt(bad)).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(writer.applyChange({
        files: [{ path: 'kortix.yaml', content: 'connectors: []\ndefault_agent: worker\n' }],
        removes: [],
        base: bad,
        author: { kind: 'system', id: null, label: 'Kortix' },
        message: 'refused',
      })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    }
    expect(await upstreamTip(f)).toBe(tip);
  });

  test('readManifestAt with no version is refused, never read at the head', async () => {
    const f = await fixture();
    const missing = undefined as unknown as string;
    await expect(configSourceFor(f.project).readManifestAt(missing)).rejects.toBeInstanceOf(ConfigVersionInvalidError);
  });
});

describe('git auth', () => {
  test('a row without git auth is authed on the first method call, once, and the factory does no I/O', async () => {
    const f = await fixture();
    let calls = 0;
    const resolveAuth = async () => {
      calls += 1;
      return f.project;
    };
    const source = gitConfigSource(rowFor(f.project, false), resolveAuth);
    expect(calls).toBe(0);
    await Promise.all([source.head(), source.readFile('kortix.yaml'), source.readTree()]);
    await source.readManifest();
    expect(calls).toBe(1);
  });

  test('a failed auth resolution is not kept: the next call resolves again', async () => {
    const f = await fixture();
    let calls = 0;
    const resolveAuth = async () => {
      calls += 1;
      if (calls === 1) throw new Error('installation token unavailable');
      return f.project;
    };
    const source = gitConfigSource(rowFor(f.project, false), resolveAuth);
    await expect(source.head()).rejects.toThrow('installation token unavailable');
    expect(await source.head()).toBe(await upstreamTip(f));
    await source.readFile('kortix.yaml');
    expect(calls).toBe(2);
  });

  test('a row with git auth, and a bare GitBackedProject, are used as is', async () => {
    const f = await fixture();
    const refuse = async (): Promise<GitBackedProject> => {
      throw new Error('a second auth round');
    };
    expect(await gitConfigSource(rowFor(f.project, true), refuse).readFile('kortix.yaml')).toBe('connectors: []\n');
    expect(await gitConfigSource(f.project, refuse).readFile('kortix.yaml')).toBe('connectors: []\n');
    const write = gitConfigWriter(rowFor(f.project, true), refuse).applyChange({
      files: [{ path: 'agents/worker.md', content: 'Authed once.\n' }],
      removes: [],
      base: await upstreamTip(f),
      author: { kind: 'system', id: null, label: 'Kortix' },
      message: 'authed row',
    });
    expect((await write).status).toBe('applied');
  });
});
