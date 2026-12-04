/**
 * `lsTreeBlobs` reads the blobs of a `git ls-tree -z` output: the one parser
 * of the import reader, the import prefetch, the object fetches and the commit
 * writer's revision check. A blob id is 40 hex (SHA-1) or 64 hex (SHA-256), as
 * the push manifest check reads one. A name is read as it is: `-z` never
 * quotes it.
 */
import { describe, expect, test } from 'bun:test';
import { lsTreeBlobs } from './mirror';

const SHA1 = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);
const records = (...lines: string[]) => `${lines.join('\0')}\0`;

describe('lsTreeBlobs', () => {
  test('a 64-hex (SHA-256) blob id is read, next to a 40-hex one', () => {
    expect(lsTreeBlobs(records(`100644 blob ${SHA1}\tagents.yaml`, `100644 blob ${SHA256}\tteam/plain.yaml`))).toEqual([
      { path: 'agents.yaml', revision: SHA1 },
      { path: 'team/plain.yaml', revision: SHA256 },
    ]);
  });

  test('a name is read as it is: a non-ASCII byte, a `"`, a newline, a leading `:(top)`', () => {
    const names = ['team/ü.yaml', 'team/q"uote.yaml', 'team/new\nline.yaml', ':(top)agents.yaml'];
    expect(lsTreeBlobs(records(...names.map((name) => `100644 blob ${SHA1}\t${name}`))).map((entry) => entry.path)).toEqual(names);
  });

  test('a tree, a submodule and an id of 41 or 63 hex are no blob', () => {
    const listed = records(
      `040000 tree ${SHA1}\tteam`,
      `160000 commit ${SHA1}\tvendor/lib`,
      `100644 blob ${'c'.repeat(41)}\tlonger.yaml`,
      `100644 blob ${'d'.repeat(63)}\tshorter.yaml`,
      `100755 blob ${SHA256}\trun.sh`,
    );
    expect(lsTreeBlobs(listed)).toEqual([{ path: 'run.sh', revision: SHA256 }]);
  });
});
