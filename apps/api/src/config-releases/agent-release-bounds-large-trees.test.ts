/**
 * The per-agent file list over large trees (`agentReleaseFiles`, `listConfigFiles`):
 * 100,000-file commits, export-ignore rules, deep paths, non-ASCII order.
 * Each case is a repository built to break one bound that a Strix review
 * found missing (#13024, #13028): it must end in a release or "too large",
 * fast, and never stall the event loop. The fixture is
 * `__tests__/git-bounds-fixture.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { buildConfigRelease } from './builder';
import { refreshMirror } from '../projects/git/mirror';
import { commitRootTree, listConfigFiles } from './release-tree';
import { commit, longestStall, project, store, useGitBoundsFixture } from './__tests__/git-bounds-fixture';

useGitBoundsFixture();

describe('agentReleaseFiles bounds on large trees', () => {
  // Strix review 4 of #13028: listing and export-ignore over a whole large tree.
  test('a 100,000-file commit with an export-ignore rule never stalls the event loop', async () => {
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  t: tools/t.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      '.gitattributes': 'bulk/ignored/** export-ignore\n',
      'tools/t.ts': 'export default {}\n',
    };
    for (let at = 0; at < 100_000; at += 1) entries[`bulk/${at % 2 ? 'ignored' : 'kept'}/d${at % 97}/f${at}.txt`] = 'x\n';
    const sha = commit(entries, 'a large tree');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(300);
    expect(result.reason).toBeNull();
    expect(result.files!.map(([path]) => path)).toEqual(['tools/t.ts']);
  }, 120_000);

  // Strix review 10 of #13028: an agent's file list can be most of the tree (here a local pi
  // package of 100,000 files), and the list must not be copied into the tree thread on the
  // event loop: the thread makes it, and it crosses back once.
  test('an agent whose file list is a 100,000-file package never stalls the event loop', async () => {
    const entries: Record<string, string> = {
      'kortix.yaml': [
        'project:',
        '  name: builder-test',
        'default_agent: kortix',
        'extensions:',
        '  big:',
        '    pi: bulk',
        'agents:',
        '  kortix:',
        '    prompt: Main.',
        '    extensions: [big]',
        '',
      ].join('\n'),
      'bulk/index.ts': 'export default () => {}\n',
    };
    for (let at = 0; at < 100_000; at += 1) entries[`bulk/d${at % 97}/f${at}.txt`] = 'x\n';
    const sha = commit(entries, 'a large local package');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'repo-agent:kortix', { store }));
    expect(stallMs).toBeLessThan(100);
    expect(result.reason).toBeNull();
    expect(result.files!.length).toBe(100_002);
  }, 120_000);

  // Strix review 5 of #13028: every pass over repository data pays by its length and yields.
  test('unique deep paths under an export-ignore rule never stall the event loop', async () => {
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  t: tools/t.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      '.gitattributes': 'ignored/** export-ignore\n',
      'tools/t.ts': 'export default {}\n',
    };
    for (let at = 0; at < 2_000; at += 1) entries[`u${at}/${Array.from({ length: 500 }, () => 'abc').join('/')}/f.txt`] = 'x\n';
    const sha = commit(entries, 'unique deep paths');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(300);
    if (result.release_id) expect(result.files!.map(([path]) => path)).toEqual(['tools/t.ts']);
    else expect(result.reason).toContain('exceed');
  }, 120_000);

  // Strix review 6 of #13028: git's byte order and JavaScript's UTF-16 order differ for some
  // non-ASCII paths, so the listing must be re-sorted, paced.
  test('a listing git and JavaScript order differently is sorted without a stall, and lookups still find every file', async () => {
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'skills:', '  notes: skills/notes', 'agents:', '  kortix:', '    prompt: Main.', '    skills: all', ''].join('\n'),
      // Manifest paths are ASCII; the lookup still binary-searches the re-sorted non-ASCII listing.
      'skills/notes/SKILL.md': '---\nname: notes\ndescription: Notes.\n---\nNotes.\n',
    };
    // U+FFFD sorts before an emoji in UTF-8 bytes (git), after it in UTF-16 units (JavaScript).
    // 100 folders: git fast-import grows one tree of 20,000 entries in quadratic time (~10 s).
    for (let at = 0; at < 20_000; at += 1) entries[`bulk/d${at % 100}/${at % 2 ? '\uFFFD' : '\u{1F600}'}${'n'.repeat(200)}${at}.txt`] = 'x\n';
    const sha = commit(entries, 'non-ASCII order');
    const mirror = await refreshMirror(project, true);
    const rootTree = await commitRootTree(mirror, sha);
    const { result: listed, stallMs } = await longestStall(() => listConfigFiles(mirror, rootTree!));
    expect(stallMs).toBeLessThan(300);
    for (let at = 1; at < listed.length; at += 1) expect(listed[at - 1]![0] < listed[at]![0]).toBe(true);
    const release = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(release.reason).toBeNull();
    expect(release.files!.map(([path]) => path)).toEqual(['skills/notes/SKILL.md']);
  }, 120_000);
});
