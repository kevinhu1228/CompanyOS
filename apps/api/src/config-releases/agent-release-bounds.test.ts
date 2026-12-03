/**
 * The per-agent file list does bounded work on repository content
 * (`agentReleaseFiles`, `ListBudget`): link scans, folder walks, import chains.
 * Each case is a repository built to break one bound that a Strix review
 * found missing (#13024, #13028): it must end in a release or "too large",
 * fast, and never stall the event loop. The fixture is
 * `__tests__/git-bounds-fixture.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { buildConfigRelease } from './builder';
import { refreshMirror } from '../projects/git/mirror';
import { agentReleaseFiles, commitRootTree, ConfigArchiveTooLargeError, ListBudget } from './release-tree';
import { commit, longestStall, project, store, useGitBoundsFixture } from './__tests__/git-bounds-fixture';

useGitBoundsFixture();

describe('agentReleaseFiles bounds', () => {
  // Strix review of #13024: repository content drives the file-list scan, so
  // its work must stay bounded on the API's event loop.
  test('a skill text built to make a link regex backtrack is scanned in linear time', async () => {
    const hostile = `${'](a'.repeat(40_000)}\n${'"./'.repeat(20_000)}\n${'](<'.repeat(20_000)}`;
    expect(hostile.length).toBeGreaterThan(200 * 1024);
    const sha = commit(
      {
        'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'skills:', '  notes: skills/notes', 'agents:', '  kortix:', '    prompt: Main.', '    skills: all', ''].join('\n'),
        'skills/notes/SKILL.md': `---\nname: notes\ndescription: Notes.\n---\nSee [style](../../shared/style.md).\n${hostile}\n`,
        'shared/style.md': 'Style.\n',
      },
      'hostile skill text',
    );
    const started = performance.now();
    const release = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(release.files?.map(([path]) => path)).toEqual(['shared/style.md', 'skills/notes/SKILL.md']);
  });

  test('the folders scope follows an import chain across folders, and a chain past the hop bound is too large', async () => {
    const chain = (length: number) => {
      const files: Record<string, string> = {
        'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  start: d0/tool.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
        'd0/tool.ts': 'export default { description: "t", parameters: { type: "object" }, execute: () => 1 }\n',
      };
      // Each folder holds a file nothing imports, which imports the next folder: only the folder rule reaches it.
      for (let at = 0; at < length; at += 1) {
        files[`d${at}/side.ts`] = `import { x } from '../d${at + 1}/x'\nexport const y = x\n`;
        files[`d${at + 1}/x.ts`] = 'export const x = 1\n';
      }
      return files;
    };
    const release = await buildConfigRelease(project, commit(chain(10), 'import chain'), 'repo-agent:kortix', { store });
    expect(release.reason).toBeNull();
    const paths = new Set(release.files!.map(([path]) => path));
    expect(paths.has('d10/x.ts')).toBe(true);
    expect(paths.has('d9/side.ts')).toBe(true);

    // Every hop is a folder round; a budget of 5 rounds ends a 10-folder chain.
    const sha = commit(chain(10), 'same chain');
    const mirror = await refreshMirror(project, true);
    const rootTree = await commitRootTree(mirror, sha);
    const budget = new ListBudget();
    budget.folderRounds = 5;
    const input = { toolModules: ['d0/tool.ts'], skillFolders: [], packageSources: [], rootFiles: [], scope: 'folders' as const };
    await expect(agentReleaseFiles(mirror, rootTree!, input, budget)).rejects.toBeInstanceOf(ConfigArchiveTooLargeError);
  }, 60_000);

  // Strix review of #13028: work must not scale with repeated links, paths or import depth.
  test('repeated folder links in many skill files walk the folder once', async () => {
    const links = '[apps](../../apps)\n'.repeat(2_000);
    const files: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'skills:', '  notes: skills/notes', 'agents:', '  kortix:', '    prompt: Main.', '    skills: all', ''].join('\n'),
      'skills/notes/SKILL.md': `---\nname: notes\ndescription: Notes.\n---\n${links}`,
    };
    for (let at = 0; at < 200; at += 1) files[`skills/notes/copies/c${at}.md`] = links;
    for (let at = 0; at < 3_000; at += 1) files[`apps/file-${at}.txt`] = `${at}\n`;
    const sha = commit(files, 'repeated links');
    const started = performance.now();
    const release = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(release.reason).toBeNull();
    expect(release.files!.filter(([path]) => path.startsWith('apps/')).length).toBe(3_000);
  }, 60_000);

  test('an import chain inside one folder past the git round-trip bound is too large; a short one is followed', async () => {
    const chain = (length: number) => {
      const files: Record<string, string> = {
        'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  start: tools/m0.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      };
      for (let at = 0; at < length; at += 1) files[`tools/m${at}.ts`] = `import './m${at + 1}'\nexport const v${at} = ${at}\n`;
      files[`tools/m${length}.ts`] = 'export const end = 1\n';
      return files;
    };
    const short = await buildConfigRelease(project, commit(chain(20), 'short chain'), 'agent:kortix', { store });
    expect(short.reason).toBeNull();
    expect(short.files!.length).toBe(21);

    // Each import depth costs git round trips; a budget of 30 ends a 40-module chain.
    const sha = commit(chain(40), 'long chain');
    const mirror = await refreshMirror(project, true);
    const rootTree = await commitRootTree(mirror, sha);
    const budget = new ListBudget();
    budget.gitCalls = 30;
    const input = { toolModules: ['tools/m0.ts'], skillFolders: [], packageSources: [], rootFiles: [], scope: 'exact' as const };
    await expect(agentReleaseFiles(mirror, rootTree!, input, budget)).rejects.toBeInstanceOf(ConfigArchiveTooLargeError);
  }, 60_000);

  test('a module imported from 3,000 paths with one blob is parsed once per loader', async () => {
    const files: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  fan: tools/fan.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      'tools/fan.ts': Array.from({ length: 3_000 }, (_, at) => `import './copies/m${at}'`).join('\n') + '\nexport default {}\n',
      'tools/copies/shared.ts': 'export const shared = 1\n',
    };
    for (let at = 0; at < 3_000; at += 1) files[`tools/copies/m${at}.ts`] = "import './shared'\nexport const same = 1\n";
    const sha = commit(files, 'fan out');
    const started = performance.now();
    const release = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(release.reason).toBeNull();
    expect(release.files!.length).toBe(3_002);
  }, 60_000);


  test('deep and long tool paths never stall the event loop', async () => {
    const deep = Array.from({ length: 400 }, () => 'd').join('/');
    const long = 'x'.repeat(3_000);
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', `  deep: ${deep}/t0.ts`, `  long: ${long}/t.ts`, 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
    };
    for (let at = 0; at < 500; at += 1) entries[`${deep}/t${at}.ts`] = `export const v = ${at}\n`;
    for (let at = 0; at < 2_000; at += 1) entries[`${long}/f${at}.txt`] = `${at}\n`;
    entries[`${long}/t.ts`] = 'export default {}\n';
    const sha = commit(entries, 'deep and long paths');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'repo-agent:kortix', { store }));
    expect(stallMs).toBeLessThan(500);
    // Either it lists every file beside the tools, or it is too large: never a stall.
    if (result.release_id) expect(result.files!.length).toBeGreaterThan(2_500);
    else expect(result.reason).toContain('exceed');
  }, 60_000);

  // Strix review 3 of #13028.
  test('skill text files under many long skill folders never stall the event loop', async () => {
    const entries: Record<string, string> = {};
    const skills: string[] = [];
    for (let at = 0; at < 300; at += 1) {
      // A skill folder is named after its skill; the long part is its parent.
      const folder = `skills/${'s'.repeat(200)}/k${at}`;
      skills.push(`  k${at}: ${folder}`);
      entries[`${folder}/SKILL.md`] = `---\nname: k${at}\ndescription: Skill.\n---\nSkill.\n`;
      for (let file = 0; file < 9; file += 1) entries[`${folder}/ref${file}.md`] = `Reference ${file}.\n`;
    }
    entries['kortix.yaml'] = ['project:', '  name: builder-test', 'default_agent: kortix', 'skills:', ...skills, 'agents:', '  kortix:', '    prompt: Main.', '    skills: all', ''].join('\n');
    const sha = commit(entries, 'many long skill folders');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(500);
    expect(result.reason).toBeNull();
    expect(result.files!.length).toBe(3_000);
  }, 120_000);
});
