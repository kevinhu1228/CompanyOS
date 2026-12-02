/**
 * `kortix-api/git-config-read` (apps/api/eslint.config.mjs): outside the config
 * store seam and the files that define the git readers, a use of a git config
 * reader is an error, and a use of the seam is not. Runs the real config on
 * virtual files, so it also proves the rule is enabled. This is the planted-call
 * check of Config Volume Plan task P0.5.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { ESLint } from 'eslint';

const API = join(import.meta.dir, '../..');
const eslint = new ESLint({ cwd: API });

async function hits(code: string, file = 'projects/lib/zz-probe.ts'): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath: join(API, 'src', file) });
  return result!.messages.filter((m) => m.ruleId === 'kortix-api/git-config-read').length;
}

describe('kortix-api/git-config-read: fails', () => {
  test('a call of an imported reader', async () => {
    expect(await hits("import { readRepoFile } from '../git';\nreadRepoFile(p, 'kortix.yaml');")).toBe(1);
    expect(await hits("import { readManifest } from '../triggers';\nawait readManifest(p);")).toBe(1);
  });

  test('an aliased import and its use', async () => {
    expect(await hits("import { readRepoFile as x } from '../git/files';\nx(p, 'a');")).toBe(1);
  });

  test('a reader passed as a value', async () => {
    expect(await hits("import { readRepoFile } from '../git';\nexport const o = { read: readRepoFile };")).toBe(1);
    expect(await hits("import { readManifest } from '../triggers';\nconst r = readManifest;")).toBe(1);
    expect(await hits("import { readManifest } from '../triggers';\n[p].map(readManifest);")).toBe(1);
  });

  test('a member use on a namespace import of a reader module or its barrel', async () => {
    expect(await hits("import * as files from '../git/files';\nfiles.readRepoFile(p, 'a');")).toBe(1);
    expect(await hits("import * as git from '../git';\ngit.listRepoFiles(p);")).toBe(1);
    expect(await hits("import * as git from '../git';\ngit['readManifestFromRepo'](p, []);")).toBe(1);
  });

  test('a destructure from a dynamic import, with or without a rename', async () => {
    expect(await hits("const { readRepoFile: r2 } = await import('../git/files');\nr2(p, 'a');")).toBe(1);
    expect(await hits("const { readRepoFile } = await import('../git/files');\nreadRepoFile(p, 'a');")).toBe(1);
    expect(await hits("const { readManifest: m = fallback } = await import('../triggers');\nm(p);")).toBe(1);
  });

  test('a member use on a dynamic import', async () => {
    expect(await hits("(await import('../git/files')).readRepoFile(p, 'a');")).toBe(1);
    expect(await hits("const mod = await import('../git/files');\nmod.readRepoFile(p, 'a');")).toBe(1);
  });

  test('a reader used inside .then() of a dynamic import, destructured or on the module', async () => {
    expect(await hits("import('../git/files').then(({ readRepoFile }) => readRepoFile(p, 'x'));")).toBe(1);
    expect(await hits("import('../git/files').then(({ readRepoFile: r }) => r(p, 'x'));")).toBe(1);
    expect(await hits("import('../git/files').then((mod) => mod.listRepoFiles(p));")).toBe(1);
    // A function that is not a reader, destructured the same way, passes.
    expect(await hits("import('../git/commits').then(({ resolveCommitSha }) => resolveCommitSha(p, 'x'));")).toBe(0);
  });

  test('a named re-export under any name, and export * of a reader module', async () => {
    expect(await hits("export { readRepoFile as readWorkspaceFile } from '../git/files';")).toBe(1);
    expect(await hits("export { readRepoFile } from '../git/files';")).toBe(1);
    expect(await hits("export * from '../git/files';")).toBe(1);
    expect(await hits("export * from '../manifest-io';")).toBe(1);
  });

  test('each of the four file-route readers', async () => {
    for (const name of ['archiveRepoSubtree', 'grepRepoFiles', 'searchRepoFileNames', 'getFileHistory']) {
      expect(await hits(`import { ${name} } from '../git';\n${name}(p);`)).toBe(1);
    }
  });

  test('each use counts once, so the recorded count is per file', async () => {
    expect(await hits("import { readRepoFile } from '../git';\nreadRepoFile(p, 'a');\nreadRepoFile(p, 'b');")).toBe(2);
  });

  test('a module outside projects/ is checked too', async () => {
    expect(await hits("import { readManifest } from '../projects/triggers';\nreadManifest(p);", 'connectors/zz-probe.ts')).toBe(1);
  });
});

describe('kortix-api/git-config-read: passes', () => {
  test('a member call on the seam, or on anything else', async () => {
    expect(await hits("import { configSourceFor } from '../config-source';\nawait configSourceFor(p).readManifest();")).toBe(0);
    expect(await hits('async function f(source: ConfigSource) {\n  return source.readManifest();\n}')).toBe(0);
    expect(await hits('async function f(store: Store) {\n  return store.readRepoFile(p);\n}')).toBe(0);
  });

  test('the seam imported from projects/surface outside projects/', async () => {
    const code = "import { configSourceFor } from '../projects/surface';\nconst source = configSourceFor(p);\nawait source.readManifest();";
    expect(await hits(code, 'connectors/zz-probe.ts')).toBe(0);
  });

  test('a type-only use', async () => {
    expect(await hits("import type { readManifestFromRepo } from '../git';\ntype R = ReturnType<typeof readManifestFromRepo>;")).toBe(0);
    expect(await hits("import { readManifestFromRepo } from '../git';\ntype R = Awaited<ReturnType<typeof readManifestFromRepo>>;")).toBe(0);
    expect(await hits("import { type readRepoFile } from '../git';\ntype R = typeof readRepoFile;")).toBe(0);
    expect(await hits("export type { readRepoFile } from '../git/files';")).toBe(0);
  });

  test('a reader that is not listed', async () => {
    expect(await hits("import { findLastGoodManifestCommit, materializeRepoContext } from '../git';\nfindLastGoodManifestCommit(p);\nmaterializeRepoContext(p, 'a');")).toBe(0);
  });

  test('the limits the rule states: spellings it does not follow', async () => {
    const ns = "import * as files from '../git/files';\n";
    expect(await hits(ns + "const { readRepoFile: r } = files;\nr(p, 'a');")).toBe(0);
    expect(await hits(ns + "const ns2 = files;\nns2.readRepoFile(p, 'a');")).toBe(0);
    expect(await hits("const lazy = import('../git/files');\n(await lazy).readRepoFile(p, 'a');")).toBe(0);
    expect(await hits("const mod = await import('../git/files');\nconst { readRepoFile } = mod;\nreadRepoFile(p, 'a');")).toBe(0);
    expect(await hits("export { readRepoFile as x } from './git/files';", 'projects/git.ts')).toBe(0);
    expect(await hits("import { x } from '../git';\nx(p, 'a');")).toBe(0);
  });

  test('every home', async () => {
    const use = "import { readRepoFile } from '../git';\nreadRepoFile(p, 'a');\nexport { readManifest } from './manifest-io';\nexport * from './manifest-io';";
    for (const home of [
      'projects/config-source/zz-probe.ts',
      'projects/git/files.ts',
      'projects/manifest-io.ts',
      'projects/git.ts',
      'projects/triggers.ts',
    ]) {
      expect(await hits(use, home)).toBe(0);
    }
  });
});
