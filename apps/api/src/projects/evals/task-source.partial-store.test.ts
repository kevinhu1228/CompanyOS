import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalGitUpstream } from '../../__tests__/helpers/local-git-upstream';
import { createPartialStoreFixture, type PartialStoreFixture } from '../git/__tests__/partial-store-fixture';
import { discoverTasks, gitTree, projectTree } from './task-source';
import { ConfigVersionInvalidError, configSourceFor } from '../config-source';

let fixture: PartialStoreFixture | null = null;
afterEach(async () => { await fixture?.cleanup(); fixture = null; });

/** Add one git config entry for every git this process starts, after any already set. Returns the undo. */
function gitConfigEnv(key: string, value: string): () => void {
  const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  process.env[`GIT_CONFIG_KEY_${index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${index}`] = value;
  process.env.GIT_CONFIG_COUNT = String(index + 1);
  return () => {
    delete process.env[`GIT_CONFIG_KEY_${index}`];
    delete process.env[`GIT_CONFIG_VALUE_${index}`];
    if (index === 0) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = String(index);
  };
}

test('a git task folder named like a pathspec (`:(top)evals`) is listed and discovered as named, never as the root folder git would read', async () => {
  const upstream = createLocalGitUpstream('task-source-pathspec', {
    ':(top)evals/named/task.toml': 'version = "1.0"\n',
    ':(top)evals/named/instruction.md': 'Solve the task in the folder named like a pathspec.',
    ':(top)evals/named/tests/test.sh': 'echo 1',
    'evals/root/task.toml': 'version = "1.0"\n',
    'evals/root/instruction.md': 'Solve the task in the root folder.',
    'evals/root/tests/test.sh': 'echo 1',
  });
  // git reads the public https URL from the local repository: the tree's own fetch runs, with no network.
  const url = `https://github.com/example/eval-tasks-${crypto.randomUUID()}.git`;
  const sha = execFileSync('git', ['rev-parse', 'main'], { cwd: upstream.repoUrl }).toString().trim();
  const restore = gitConfigEnv(`url.file://${upstream.repoUrl}.insteadOf`, url);
  try {
    const tree = gitTree(url, sha);
    const named = [':(top)evals/named/instruction.md', ':(top)evals/named/task.toml', ':(top)evals/named/tests/test.sh'];
    expect(await tree.list(':(top)evals')).toEqual(named);
    expect((await tree.listSized(':(top)evals')).map((entry) => entry.path)).toEqual(named);
    const tasks = await discoverTasks(tree, ':(top)evals', (path) => ({ kind: 'git', git_url: url, commit: sha, path }));
    expect(tasks.map((task) => [task.ref, task.task?.instruction, task.error])).toEqual([
      [{ kind: 'git', git_url: url, commit: sha, path: ':(top)evals/named' }, 'Solve the task in the folder named like a pathspec.', null],
    ]);
  } finally {
    restore();
    // The tree's cache entry for this URL and commit.
    await rm(join(tmpdir(), 'kortix-evals-git', createHash('sha256').update(`${url}\n${sha}`).digest('hex').slice(0, 32)), { recursive: true, force: true });
    upstream.remove();
  }
});

test('cold repo task discovery batches metadata fetches without downloading task payloads', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 8; i++) {
    files[`evals/task-${i}/task.toml`] = `version = "1.0"\n[metadata]\nindex = ${i}\n`;
    files[`evals/task-${i}/instruction.md`] = `Solve synthetic task ${i}.`;
    files[`evals/task-${i}/tests/test.sh`] = 'echo 1 > /logs/verifier/reward.txt';
    files[`evals/task-${i}/data.bin`] = 'payload not needed for planning';
  }
  fixture = await createPartialStoreFixture(files);
  const tasks = await discoverTasks(projectTree(fixture.project, 'main'), 'evals', path => ({ kind: 'repo', path }));
  expect(tasks).toHaveLength(8);
  expect(tasks.every(task => task.task?.instruction.startsWith('Solve synthetic task'))).toBe(true);
  expect(tasks.every(task => task.error === null)).toBe(true);
  expect(await fixture.storeHas(await fixture.upstreamBlob('evals/task-0/data.bin'))).toBe(false);
  expect(await fixture.storeHas(await fixture.upstreamBlob('evals/task-0/tests/test.sh'))).toBe(false);
  const packs = (await readdir(join(fixture.storePath(), 'objects/pack'))).filter(name => name.endsWith('.pack'));
  expect(packs.length).toBeLessThanOrEqual(4);
  const again = await discoverTasks(projectTree(fixture.project, 'main'), 'evals', path => ({ kind: 'repo', path }));
  expect(again).toEqual(tasks);
  expect((await readdir(join(fixture.storePath(), 'objects/pack'))).filter(name => name.endsWith('.pack'))).toHaveLength(packs.length);
  expect(await discoverTasks(projectTree(fixture.project, 'main'), 'missing', path => ({ kind: 'repo', path }))).toEqual([]);
});

test('root and multi-step metadata stay pinned while nested tasks and payloads stay unfetched', async () => {
  fixture = await createPartialStoreFixture({
    'task.toml': '[[steps]]\nname = "first"\n[[steps]]\nname = "second"\n',
    'steps/first/instruction.md': 'First synthetic step.',
    'steps/first/tests/test.sh': 'echo 1',
    'steps/second/instruction.md': 'Second synthetic step.',
    'steps/second/tests/test.sh': 'echo 1',
    'environment/Dockerfile': 'FROM ubuntu:24.04\n',
    'tests/Dockerfile': 'FROM ubuntu:24.04\n',
    'nested/task.toml': '[agent]\ntimeout_sec = 10\n',
    'nested/instruction.md': 'Do not load a nested task.',
    'nested/tests/test.sh': 'echo 1',
  });
  const commit = await fixture.push({}, 'pin metadata');
  await fixture.push({ 'steps/first/instruction.md': 'Newer instruction.' });
  const tasks = await discoverTasks(projectTree(fixture.project, commit), '', path => ({ kind: 'repo', path }));
  expect(tasks).toHaveLength(1);
  expect(tasks[0]?.error).toBeNull();
  expect(tasks[0]?.task?.steps.map(step => step.instruction)).toEqual(['First synthetic step.', 'Second synthetic step.']);
  expect(tasks[0]?.task?.dockerfile).toBe('FROM ubuntu:24.04\n');
  expect(await fixture.storeHas(await fixture.upstreamBlob('nested/instruction.md'))).toBe(false);
  expect(await fixture.storeHas(await fixture.upstreamBlob('steps/first/tests/test.sh'))).toBe(false);
});

test('config source prefetch keeps a pinned version and leaves payloads cold', async () => {
  fixture = await createPartialStoreFixture({ 'instruction.md': 'Old instruction.', 'payload.bin': 'Cold payload.' });
  const commit = await fixture.push({}, 'pin instruction');
  const oldBlob = await fixture.upstreamBlob('instruction.md');
  await fixture.push({ 'instruction.md': 'New instruction.' });
  const source = configSourceFor(fixture.project);
  await expect(source.prefetchFiles(['instruction.md'], { at: 'main' })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
  await source.prefetchFiles([], { at: commit });
  await source.prefetchFiles(['instruction.md'], { at: commit });
  expect(await fixture.storeHas(oldBlob)).toBe(true);
  expect(await fixture.storeHas(await fixture.upstreamBlob('payload.bin'))).toBe(false);
});
