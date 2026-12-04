/**
 * `isPushRefusal`: git's words that say a push did not land. A merge clears
 * the move it stored before its push only on such words (or a remote tip that
 * lacks the move), so a refusal of another git command must not count.
 */
import { describe, expect, test } from 'bun:test';
import { GitOperationError, isPushRefusal } from '../projects/git/mirror';

const failure = (command: string, stderr: string) =>
  new GitOperationError({ kind: 'failed', message: `git ${command} failed`, gitArgs: [command, 'origin'], exitCode: 1, stderr });

describe('isPushRefusal', () => {
  const refusals: Array<[string, string]> = [
    ['a ref the remote rejected', ' ! [remote rejected] main -> main (protected branch hook declined)'],
    ['a lease git rejected', ' ! [rejected]        main -> main (stale info)'],
    ['a branch rule text with no ref line', 'remote: error: GH013: Repository rule violations found for refs/heads/main.'],
    ['HTTP 403', "fatal: unable to access 'https://git.example.test/acme/repo.git/': The requested URL returned error: 403"],
    ['HTTP 401', "fatal: unable to access 'https://git.example.test/acme/repo.git/': The requested URL returned error: 401"],
    ['Authentication failed', "fatal: Authentication failed for 'https://git.example.test/acme/repo.git/'"],
    ['Permission denied', 'remote: Permission to acme/repo.git denied to example-bot.'],
    ['Permission denied (ssh)', 'git@git.example.test: Permission denied (publickey).'],
    ['repository not found', "remote: Repository not found.\nfatal: repository 'https://git.example.test/acme/repo.git/' not found"],
  ];
  for (const [name, stderr] of refusals) {
    test(`a push refused with ${name} is a refusal`, () => {
      expect(isPushRefusal(failure('push', stderr))).toBe(true);
    });
  }

  test('the same words from a git command other than push are no push refusal', () => {
    for (const [, stderr] of refusals) {
      expect(isPushRefusal(failure('fetch', stderr))).toBe(false);
      expect(isPushRefusal(failure('ls-remote', stderr))).toBe(false);
    }
  });

  test('a push that failed with an unknown outcome is no refusal', () => {
    for (const stderr of [
      'fatal: the remote end hung up unexpectedly',
      'send-pack: unexpected disconnect while reading sideband packet',
      "fatal: unable to access 'https://git.example.test/acme/repo.git/': The requested URL returned error: 502",
    ]) {
      expect(isPushRefusal(failure('push', stderr))).toBe(false);
    }
    expect(isPushRefusal(new GitOperationError({ kind: 'timeout', message: 'git push timed out', gitArgs: ['push'], signal: 'SIGTERM' }))).toBe(false);
    expect(isPushRefusal(new Error('[rejected] stale info'))).toBe(false);
  });
});
