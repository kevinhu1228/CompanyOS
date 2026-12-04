import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config';
import { traceGitCall } from './git-trace';

const previous = config.KORTIX_GIT_TRACE;
const dirs: string[] = [];

/** The lines `args` writes to a fresh trace file. */
function traced(args: string[], cwd?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kortix-git-trace-unit-'));
  dirs.push(dir);
  const file = join(dir, 'git.trace');
  config.KORTIX_GIT_TRACE = file;
  traceGitCall(args, cwd);
  return readFileSync(file, 'utf8');
}

afterEach(() => {
  config.KORTIX_GIT_TRACE = previous;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('traceGitCall', () => {
  test('a push with an auth header and a remote URL writes the subcommand only: no header value, no URL', () => {
    const line = traced(
      ['-c', 'http.extraheader=AUTHORIZATION: basic synthetic-secret-value', 'push', 'https://user:synthetic-token@git.example.test/repo.git', 'main'],
      '/tmp/mirror',
    );
    expect(line).toMatch(/^\S+ git push cwd=\/tmp\/mirror req=-\n$/);
    expect(line).not.toContain('synthetic-secret-value');
    expect(line).not.toContain('synthetic-token');
    expect(line).not.toContain('git.example.test');
    expect(line).not.toContain('extraheader');
  });

  test('git --version is named; another option alone writes -', () => {
    expect(traced(['--version'])).toContain(' git --version cwd=- ');
    expect(traced(['--exec-path=/synthetic/path'])).toContain(' git - cwd=- ');
  });
});
