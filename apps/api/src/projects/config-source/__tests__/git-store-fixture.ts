/**
 * Test support for the git config store: real local upstreams from the shared
 * partial-store fixture, with every git process made independent of the
 * developer's machine.
 *
 * - Commit dates are pinned, so two upstreams seeded alike hold byte-identical
 *   commits and a writer test can compare commit ids.
 * - The global and system git config are ignored (`GIT_CONFIG_GLOBAL`,
 *   `GIT_CONFIG_NOSYSTEM`): a `commit.gpgsign = true` or a hook path there
 *   would change the commit bytes or the push. The fixture's git and the API's
 *   git both inherit `process.env`, so one setting covers both.
 */
import { afterEach, beforeEach } from 'bun:test';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createPartialStoreFixture, type PartialStoreFixture } from '../../git/__tests__/partial-store-fixture';
import { refreshMirror } from '../../git/mirror';

const exec = promisify(execFile);

export const SEED = {
  'kortix.yaml': 'connectors: []\n',
  'agents/worker.md': 'You are the worker.\n',
  'skills/notes/SKILL.md': '# Notes\n',
};

const ISOLATED_ENV = {
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

export interface GitStoreFixtures {
  /** A new upstream seeded with `seed` (default {@link SEED}) and a project for it, with `projectId` when given (a row of a database suite). */
  fixture(options?: { seed?: Record<string, string>; projectId?: string }): Promise<PartialStoreFixture>;
  /**
   * Make the next push from the API's store lose a race: a `pre-push` hook
   * (git runs it after the writer's refresh and checks, before the transfer)
   * pushes a competing commit to the upstream once, then lets the writer's
   * push go on.
   */
  loseNextPushRace(f: PartialStoreFixture): Promise<void>;
}

/** Register the env and cleanup hooks for the current test file. */
export function useGitStoreFixtures(): GitStoreFixtures {
  const fixtures: PartialStoreFixture[] = [];
  const hookDirs: string[] = [];
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = Object.fromEntries(Object.keys(ISOLATED_ENV).map((key) => [key, process.env[key]]));
    Object.assign(process.env, ISOLATED_ENV);
  });

  afterEach(async () => {
    // Newest first: each fixture restores the cache dir the previous one saw.
    while (fixtures.length) await fixtures.pop()!.cleanup();
    await Promise.all(hookDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  return {
    async fixture(options = {}) {
      const created = await createPartialStoreFixture(options.seed ?? SEED, options.projectId ? { projectId: options.projectId } : {});
      fixtures.push(created);
      return created;
    },
    async loseNextPushRace(f) {
      const store = await refreshMirror(f.project, true);
      const dir = await mkdtemp(join(tmpdir(), 'kortix-config-race-'));
      hookDirs.push(dir);
      const marker = join(dir, 'ran');
      const hook = join(dir, 'pre-push');
      const laptop = 'GIT_AUTHOR_NAME=Laptop GIT_AUTHOR_EMAIL=laptop@example.test GIT_COMMITTER_NAME=Laptop GIT_COMMITTER_EMAIL=laptop@example.test';
      await writeFile(hook, [
        '#!/bin/sh',
        `[ -f "${marker}" ] && exit 0`,
        `touch "${marker}"`,
        `parent=$(git --git-dir="${store}" rev-parse refs/heads/main)`,
        `tree=$(git --git-dir="${store}" rev-parse "refs/heads/main^{tree}")`,
        `competing=$(${laptop} git --git-dir="${store}" commit-tree "$tree" -p "$parent" -m "pushed from a laptop")`,
        `git --git-dir="${store}" push --no-verify origin "$competing:refs/heads/main" >/dev/null 2>&1 || exit 1`,
        'exit 0',
        '',
      ].join('\n'));
      await chmod(hook, 0o755);
      await exec('git', ['--git-dir', store, 'config', 'core.hooksPath', dir]);
    },
  };
}

export async function upstreamTip(f: PartialStoreFixture): Promise<string> {
  return (await exec('git', ['rev-parse', 'refs/heads/main'], { cwd: f.upstream })).stdout.trim();
}

/** The commit object as git stores it: tree, parent, author, committer, message. */
export async function commitObject(f: PartialStoreFixture, sha: string): Promise<string> {
  return (await exec('git', ['cat-file', 'commit', sha], { cwd: f.upstream })).stdout;
}

export async function upstreamFile(f: PartialStoreFixture, path: string): Promise<string> {
  return (await exec('git', ['show', `refs/heads/main:${path}`], { cwd: f.upstream })).stdout;
}
