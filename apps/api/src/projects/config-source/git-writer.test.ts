/**
 * The git ConfigWriter creates exactly the commit `commitMultipleFilesToBranch`
 * creates, and answers `head_moved` (saving nothing) whenever the head is no
 * longer the base it was given, including a push that loses a race.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { describe, expect, test } from 'bun:test';
import { isGitOperationError } from '../git/mirror';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/commit-writer';
import { SEED, commitObject, upstreamFile, upstreamTip, useGitStoreFixtures } from './__tests__/git-store-fixture';
import { ConfigPathInvalidError, configSourceFor, configWriterFor } from './index';

const AUTHOR: ConfigAuthor = { kind: 'person', id: 'user-synthetic-1', label: 'Synthetic Person' };
const SET_DEFAULT = { files: [{ path: 'kortix.yaml', content: 'connectors: []\ndefault_agent: worker\n' }], removes: [] };
const { fixture, loseNextPushRace } = useGitStoreFixtures();
const SEED_WORKER = SEED['agents/worker.md'];

describe('git ConfigWriter', () => {
  test('applyChange creates the commit commitMultipleFilesToBranch creates', async () => {
    const viaSeam = await fixture();
    const viaWriter = await fixture();
    const base = await upstreamTip(viaSeam);
    expect(await upstreamTip(viaWriter)).toBe(base);
    const files = [{ path: 'agents/worker.md', content: 'You are the worker, v3.\n' }, { path: 'agents/new.md', content: 'New.\n' }];

    const result = await configWriterFor(viaSeam.project).applyChange({
      files, removes: ['skills/notes/SKILL.md'], base, author: AUTHOR, message: 'edit worker',
    });
    const written = await commitMultipleFilesToBranch(viaWriter.project, {
      files, deletes: ['skills/notes/SKILL.md'], message: 'edit worker', authorName: AUTHOR.label, expectedCommit: base,
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.version.id).toBe(written.commitSha);
    expect(result.version.id).toBe(await upstreamTip(viaSeam));
    expect(await commitObject(viaSeam, result.version.id)).toBe(await commitObject(viaWriter, written.commitSha));
    expect(result.version).toMatchObject({ author: AUTHOR, message: 'edit worker' });
    expect(Number.isNaN(Date.parse(result.version.created_at))).toBe(false);
    expect(await configSourceFor(viaSeam.project).head()).toBe(result.version.id);
  });

  test('a base the head already left answers head_moved, where the wrapped writer throws a conflict', async () => {
    const f = await fixture();
    const base = await upstreamTip(f);
    await f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const moved = await upstreamTip(f);

    await expect(commitMultipleFilesToBranch(f.project, { ...SET_DEFAULT, deletes: [], message: 'set default', expectedCommit: base }))
      .rejects.toBeInstanceOf(GitFileRevisionConflictError);
    expect(await upstreamTip(f)).toBe(moved);

    const result = await configWriterFor(f.project).applyChange({ ...SET_DEFAULT, base, author: AUTHOR, message: 'set default' });
    expect(result).toEqual({ status: 'head_moved' });
    expect(await upstreamTip(f)).toBe(moved);
  });

  test('a push that loses a race after the base check answers head_moved and saves nothing', async () => {
    const f = await fixture();
    const base = await upstreamTip(f);
    await loseNextPushRace(f);

    const result = await configWriterFor(f.project).applyChange({ ...SET_DEFAULT, base, author: AUTHOR, message: 'set default' });

    expect(result).toEqual({ status: 'head_moved' });
    const tip = await upstreamTip(f);
    expect(tip).not.toBe(base);
    expect(await upstreamFile(f, 'kortix.yaml')).toBe('connectors: []\n');
  });

  test('without a base, the change saves on the head the writer fetched', async () => {
    const f = await fixture();
    await f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const moved = await upstreamTip(f);

    const result = await configWriterFor(f.project).applyChange({ ...SET_DEFAULT, author: AUTHOR, message: 'set default' });

    expect(result.status).toBe('applied');
    expect(await upstreamTip(f)).toBe(result.status === 'applied' ? result.version.id : '');
    expect((await commitObject(f, await upstreamTip(f))).split('\n')).toContain(`parent ${moved}`);
    expect(await upstreamFile(f, 'agents/worker.md')).toBe('Pushed from a laptop.\n');
  });

  test('without a base, a push that loses a race throws the git error and saves nothing', async () => {
    const f = await fixture();
    await loseNextPushRace(f);

    const failure = await configWriterFor(f.project)
      .applyChange({ ...SET_DEFAULT, author: AUTHOR, message: 'set default' })
      .then(() => null, (err: unknown) => err);

    expect(isGitOperationError(failure)).toBe(true);
    expect(await upstreamFile(f, 'kortix.yaml')).toBe('connectors: []\n');
  });

  test('a label with no letter and no digit commits as Kortix', async () => {
    const f = await fixture();
    for (const label of [' ', '.']) {
      const result = await configWriterFor(f.project).applyChange({
        files: [{ path: 'agents/worker.md', content: `Label ${JSON.stringify(label)}.\n` }],
        removes: [],
        author: { kind: 'agent', id: 'session-synthetic-1', label },
        message: 'edit worker',
      });
      expect(result.status).toBe('applied');
      if (result.status !== 'applied') return;
      expect(result.version.author.label).toBe(label);
      expect((await commitObject(f, result.version.id)).split('\n').find((line) => line.startsWith('author '))).toStartWith('author Kortix <');
    }
  });

  test('a path that names no file refuses the whole change before the write', async () => {
    const f = await fixture();
    const tip = await upstreamTip(f);
    const good = { path: 'agents/worker.md', content: 'Never saved.\n' };
    for (const bad of ['', '/', './']) {
      await expect(configWriterFor(f.project).applyChange({ files: [good, { path: bad, content: 'x' }], removes: [], author: AUTHOR, message: 'bad file path' }))
        .rejects.toBeInstanceOf(ConfigPathInvalidError);
      await expect(configWriterFor(f.project).applyChange({ files: [good], removes: [bad], author: AUTHOR, message: 'bad remove path' }))
        .rejects.toBeInstanceOf(ConfigPathInvalidError);
    }
    expect(await upstreamTip(f)).toBe(tip);
    expect(await upstreamFile(f, 'agents/worker.md')).toBe(SEED_WORKER);
  });
});
