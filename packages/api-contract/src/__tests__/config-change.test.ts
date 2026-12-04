/**
 * `ConfigChangeRequestSchema`: a change path holds no control character and
 * nothing git reads as a pathspec, a change names at most
 * `CONFIG_CHANGE_MAX_PATHS` paths and `CONFIG_CHANGE_MAX_BYTES` bytes of files
 * in all, and its message holds at most `CONFIG_CHANGE_MAX_MESSAGE_BYTES`.
 */
import { describe, expect, test } from 'bun:test';
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_MESSAGE_BYTES, CONFIG_CHANGE_MAX_PATHS, ConfigChangeRequestSchema } from '../config-change';

const change = (files: Array<{ path: string; content: string }>, removes: string[] = []) => ({ files, removes, base: 'vc_base', message: 'synthetic' });
const ok = (value: unknown) => ConfigChangeRequestSchema.safeParse(value).success;

describe('ConfigChangeRequestSchema', () => {
  test('a path with a C0, DEL or C1 control character is refused, in a file and in a remove', () => {
    for (const bad of ['agents/a\n+++ b/x\n@@ -0,9999 +0,9999 @@', 'agents/a\x01.md', 'agents/a\x7f.md', 'agents/a\x85.md', 'agents/a\x9f.md']) {
      expect(ok(change([{ path: bad, content: 'x' }]))).toBe(false);
      expect(ok(change([], [bad]))).toBe(false);
    }
  });

  test('a path with a space, a quote or a non-ASCII letter passes', () => {
    expect(ok(change([{ path: 'agents/my "quoted" agent.md', content: 'x' }], ['agents/café.md']))).toBe(true);
  });

  test(`at most ${CONFIG_CHANGE_MAX_PATHS} paths, files and removes together`, () => {
    const paths = Array.from({ length: CONFIG_CHANGE_MAX_PATHS }, (_, i) => `agents/a-${i}.md`);
    expect(ok(change(paths.slice(1).map((path) => ({ path, content: '' })), [paths[0]!]))).toBe(true);
    expect(ok(change(paths.map((path) => ({ path, content: '' })), ['agents/one-more.md']))).toBe(false);
  });

  test(`at most ${CONFIG_CHANGE_MAX_BYTES} bytes of files in all, counted as UTF-8`, () => {
    const fill = 'a'.repeat(CONFIG_CHANGE_MAX_BYTES - 2);
    expect(ok(change([{ path: 'agents/a.md', content: fill }, { path: 'agents/b.md', content: 'é' }]))).toBe(true);
    expect(ok(change([{ path: 'agents/a.md', content: fill }, { path: 'agents/b.md', content: 'éa' }]))).toBe(false);
  });

  test('a path git reads as a pathspec (a segment that starts with ":", a leading "-") is refused, in a file and in a remove', () => {
    for (const bad of [':(top)memory/x.yaml', 'agents/:(glob)*.md', ':memory/x.yaml', '-rf.md']) {
      expect(ok(change([{ path: bad, content: 'x' }]))).toBe(false);
      expect(ok(change([], [bad]))).toBe(false);
    }
    expect(ok(change([{ path: 'agents/a:b.md', content: 'x' }], ['agents/a-b.md']))).toBe(true);
  });

  test(`a message of at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes, counted as UTF-8`, () => {
    expect(CONFIG_CHANGE_MAX_MESSAGE_BYTES).toBe(4096);
    const at = (message: string) => ok({ ...change([{ path: 'agents/a.md', content: 'x' }]), message });
    expect(at('a'.repeat(CONFIG_CHANGE_MAX_MESSAGE_BYTES))).toBe(true);
    expect(at('a'.repeat(CONFIG_CHANGE_MAX_MESSAGE_BYTES + 1))).toBe(false);
    expect(at(`${'a'.repeat(CONFIG_CHANGE_MAX_MESSAGE_BYTES - 2)}é`)).toBe(true);
    expect(at(`${'a'.repeat(CONFIG_CHANGE_MAX_MESSAGE_BYTES - 1)}é`)).toBe(false);
  });
});
