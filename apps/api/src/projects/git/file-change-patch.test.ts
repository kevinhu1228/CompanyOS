/**
 * `fileChangePatch` prints what `git diff-tree -p` prints for the same change
 * (no renames). The expected text is git 2.x output for commits that add,
 * delete, change and empty files, change a binary, and change modes
 * (`old mode` / `new mode`, a mode change of equal bytes, `100755` files),
 * and for file names git quotes (default `core.quotePath`).
 * A change the line diff may not finish (over the byte cap, no time left, or
 * aborted at its timeout) takes git's binary form and counts.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { fileChangePatch, gitFileMode } from './commits';

const text = (s: string) => new TextEncoder().encode(s);

describe('fileChangePatch', () => {
  test('matches git for an added, a deleted, a modified, an empty and a binary file, with numstat counts', () => {
    expect(fileChangePatch('add.txt', null, text('new\n'))).toEqual({
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: 'diff --git a/add.txt b/add.txt\nnew file mode 100644\nindex 0000000..3e75765\n--- /dev/null\n+++ b/add.txt\n@@ -0,0 +1 @@\n+new\n',
    });
    expect(fileChangePatch('bin.dat', new Uint8Array([0, 1]), new Uint8Array([0, 2]))).toEqual({
      status: 'modified',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/bin.dat b/bin.dat\nindex bdc955b..8835708 100644\nBinary files a/bin.dat and b/bin.dat differ\n',
    });
    expect(fileChangePatch('del.txt', text('x'), null)).toEqual({
      status: 'deleted',
      additions: 0,
      deletions: 1,
      patch: 'diff --git a/del.txt b/del.txt\ndeleted file mode 100644\nindex c1b0730..0000000\n--- a/del.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n\\ No newline at end of file\n',
    });
    expect(fileChangePatch('empty.md', null, text(''))).toEqual({
      status: 'added',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/empty.md b/empty.md\nnew file mode 100644\nindex 0000000..e69de29\n',
    });
    expect(fileChangePatch('m.txt', text('a\nb\n'), text('a\nB\n'))).toEqual({
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: 'diff --git a/m.txt b/m.txt\nindex 422c2b7..55dce13 100644\n--- a/m.txt\n+++ b/m.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n',
    });
  });

  test('matches git for mode changes: a mode change of equal bytes, mode and content, binary, and 100755 files', () => {
    const exec = { oldMode: '100755', newMode: '100755' } as const;
    const up = { oldMode: '100644', newMode: '100755' } as const;
    expect(fileChangePatch('run.sh', text('a\n'), text('a\n'), up)).toEqual({
      status: 'modified',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n',
    });
    expect(fileChangePatch('down.sh', text('d\n'), text('d\n'), { oldMode: '100755', newMode: '100644' }).patch).toBe('diff --git a/down.sh b/down.sh\nold mode 100755\nnew mode 100644\n');
    expect(fileChangePatch('keep.txt', text('k\n'), text('K\n'), up)).toEqual({
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: 'diff --git a/keep.txt b/keep.txt\nold mode 100644\nnew mode 100755\nindex b68fde2..7692e7d\n--- a/keep.txt\n+++ b/keep.txt\n@@ -1 +1 @@\n-k\n+K\n',
    });
    expect(fileChangePatch('bin.dat', new Uint8Array([0, 1]), new Uint8Array([0, 2]), up).patch).toBe(
      'diff --git a/bin.dat b/bin.dat\nold mode 100644\nnew mode 100755\nindex bdc955b..8835708\nBinary files a/bin.dat and b/bin.dat differ\n',
    );
    expect(fileChangePatch('exec.sh', text('e\n'), text('E\n'), exec).patch).toBe('diff --git a/exec.sh b/exec.sh\nindex d905d9d..1c50726 100755\n--- a/exec.sh\n+++ b/exec.sh\n@@ -1 +1 @@\n-e\n+E\n');
    expect(fileChangePatch('new.sh', null, text('n\n'), { newMode: '100755' }).patch).toBe('diff --git a/new.sh b/new.sh\nnew file mode 100755\nindex 0000000..8ba3a16\n--- /dev/null\n+++ b/new.sh\n@@ -0,0 +1 @@\n+n\n');
    expect(fileChangePatch('old.sh', text('x\n'), null, { oldMode: '100755' }).patch).toBe('diff --git a/old.sh b/old.sh\ndeleted file mode 100755\nindex 587be6b..0000000\n--- a/old.sh\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n');
  });

  test('matches git for names it quotes: a newline, a tab, a quote, a backslash, control and non-ASCII bytes, a space', () => {
    const one = text('one\n');
    const two = text('two\n');
    const changed = ['index 5626abf..f719efd 100644'];
    const hunk = ['@@ -1 +1 @@', '-one', '+two'];
    // [name, old, new, the lines git prints]. The prefix sits inside the quotes; a --- / +++ name with a space ends in a tab.
    const cases: Array<[string, Uint8Array | null, Uint8Array | null, string[]]> = [
      ['nl\nname.txt', one, two, ['diff --git "a/nl\\nname.txt" "b/nl\\nname.txt"', ...changed, '--- "a/nl\\nname.txt"', '+++ "b/nl\\nname.txt"', ...hunk]],
      ['tab\tname.txt', null, text('new\n'), ['diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"', 'new file mode 100644', 'index 0000000..3e75765', '--- /dev/null', '+++ "b/tab\\tname.txt"', '@@ -0,0 +1 @@', '+new']],
      ['quote"name.txt', one, null, ['diff --git "a/quote\\"name.txt" "b/quote\\"name.txt"', 'deleted file mode 100644', 'index 5626abf..0000000', '--- "a/quote\\"name.txt"', '+++ /dev/null', '@@ -1 +0,0 @@', '-one']],
      ['back\\slash.txt', one, two, ['diff --git "a/back\\\\slash.txt" "b/back\\\\slash.txt"', ...changed, '--- "a/back\\\\slash.txt"', '+++ "b/back\\\\slash.txt"', ...hunk]],
      ['café.txt', one, two, ['diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"', ...changed, '--- "a/caf\\303\\251.txt"', '+++ "b/caf\\303\\251.txt"', ...hunk]],
      ['ctl\x07\b\v\f\r\x01.txt', one, two, ['diff --git "a/ctl\\a\\b\\v\\f\\r\\001.txt" "b/ctl\\a\\b\\v\\f\\r\\001.txt"', ...changed, '--- "a/ctl\\a\\b\\v\\f\\r\\001.txt"', '+++ "b/ctl\\a\\b\\v\\f\\r\\001.txt"', ...hunk]],
      ['esc\x1b[31m.txt', one, two, ['diff --git "a/esc\\033[31m.txt" "b/esc\\033[31m.txt"', ...changed, '--- "a/esc\\033[31m.txt"', '+++ "b/esc\\033[31m.txt"', ...hunk]],
      ['del\x7f.txt', one, two, ['diff --git "a/del\\177.txt" "b/del\\177.txt"', ...changed, '--- "a/del\\177.txt"', '+++ "b/del\\177.txt"', ...hunk]],
      ['with space.txt', one, two, ['diff --git a/with space.txt b/with space.txt', ...changed, '--- a/with space.txt\t', '+++ b/with space.txt\t', ...hunk]],
      ['sp q"x y.txt', one, two, ['diff --git "a/sp q\\"x y.txt" "b/sp q\\"x y.txt"', ...changed, '--- "a/sp q\\"x y.txt"\t', '+++ "b/sp q\\"x y.txt"\t', ...hunk]],
      ['bin\tary.dat', text('a\0b'), text('a\0c'), ['diff --git "a/bin\\tary.dat" "b/bin\\tary.dat"', 'index 20b5be9..88f3700 100644', 'Binary files "a/bin\\tary.dat" and "b/bin\\tary.dat" differ']],
      ['new\tbin.dat', null, text('a\0d'), ['diff --git "a/new\\tbin.dat" "b/new\\tbin.dat"', 'new file mode 100644', 'index 0000000..2c81034', 'Binary files /dev/null and "b/new\\tbin.dat" differ']],
      ['x y.dat', text('a\0b'), text('a\0c'), ['diff --git a/x y.dat b/x y.dat', 'index 20b5be9..88f3700 100644', 'Binary files a/x y.dat and b/x y.dat differ']],
    ];
    for (const [name, before, after, lines] of cases) {
      expect(fileChangePatch(name, before, after).patch).toBe(`${lines.join('\n')}\n`);
    }
  });

  test('gitFileMode: the owner execute bit is 100755; the group or other execute bit alone, no bits, or none set, is 100644', () => {
    expect([gitFileMode(0o755), gitFileMode(0o744), gitFileMode(0o100), gitFileMode(0o644), gitFileMode(0o600), gitFileMode(undefined)]).toEqual(['100755', '100755', '100755', '100644', '100644', '100644']);
    expect([gitFileMode(0o010), gitFileMode(0o001), gitFileMode(0o011), gitFileMode(0o654), gitFileMode(0o645)]).toEqual(['100644', '100644', '100644', '100644', '100644']);
  });

  test('patch: false answers the same status and counts, with no patch text', () => {
    const cases: Array<[Uint8Array | null, Uint8Array | null]> = [
      [null, text('one\ntwo\n')],
      [text('x'), null],
      [text('a\nb\nc\n'), text('a\nB\nc\nd')],
      [text('a\r\nb\r\n'), text('a\r\nc\r\n')],
      [text('same\n'), text('same\nmore\n')],
      [new Uint8Array([0, 1]), new Uint8Array([0, 2])],
      [null, text('')],
    ];
    for (const [before, after] of cases) {
      const full = fileChangePatch('f.txt', before, after);
      expect(fileChangePatch('f.txt', before, after, { patch: false })).toEqual({ status: full.status, additions: full.additions, deletions: full.deletions, patch: '' });
    }
  });

  test('over the text cap, or with no time left, a text change takes git binary form and counts', () => {
    const before = text('a\nb\n');
    const after = text('a\nB\n');
    const binary = { status: 'modified' as const, additions: 0, deletions: 0, patch: 'diff --git a/m.txt b/m.txt\nindex 422c2b7..55dce13 100644\nBinary files a/m.txt and b/m.txt differ\n' };
    // At the cap (old and new together): a line diff. One byte over: the binary form.
    expect(fileChangePatch('m.txt', before, after, { maxTextBytes: 8 }).additions).toBe(1);
    expect(fileChangePatch('m.txt', before, after, { maxTextBytes: 7 })).toEqual(binary);
    expect(fileChangePatch('m.txt', before, after, { timeoutMs: 0 })).toEqual(binary);
    expect(fileChangePatch('m.txt', before, after, { timeoutMs: -5, patch: false })).toEqual({ ...binary, patch: '' });
    expect(fileChangePatch('add.txt', null, text('new\n'), { timeoutMs: 0 }).patch).toBe('diff --git a/add.txt b/add.txt\nnew file mode 100644\nindex 0000000..3e75765\nBinary files /dev/null and b/add.txt differ\n');
    // Nothing to diff needs no time: an empty file and a mode change keep git's form.
    expect(fileChangePatch('empty.md', null, text(''), { timeoutMs: 0 }).patch).toBe('diff --git a/empty.md b/empty.md\nnew file mode 100644\nindex 0000000..e69de29\n');
    expect(fileChangePatch('run.sh', text('a\n'), text('a\n'), { oldMode: '100644', newMode: '100755', timeoutMs: 0 }).patch).toBe('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n');
  });

  test('a line diff that runs past its timeout takes git binary form and counts, with and without patch text', () => {
    const before = text('a\nb\nc\n');
    const after = text('x\ny\nz\n');
    for (const patch of [true, false]) {
      // jsdiff reads the clock once to set its deadline, then before each edit step: the next read is past it.
      let reads = 0;
      const clock = spyOn(Date, 'now').mockImplementation(() => (reads++ === 0 ? 0 : 1_000));
      try {
        expect(fileChangePatch('m.txt', before, after, { timeoutMs: 100, patch })).toEqual({
          status: 'modified',
          additions: 0,
          deletions: 0,
          patch: patch ? 'diff --git a/m.txt b/m.txt\nindex de98044..04ec35a 100644\nBinary files a/m.txt and b/m.txt differ\n' : '',
        });
        expect(reads).toBeGreaterThan(1);
      } finally {
        clock.mockRestore();
      }
    }
  });
});
