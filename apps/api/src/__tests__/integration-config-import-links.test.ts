/**
 * Integration test (real Postgres, real local git repositories, Platinum
 * faked at `fetch`): the symlinks a reader opens by name, in the config
 * import's git half (Config Volume Plan P3.2).
 *
 * Git paths do not go through a symlink; a session's checkout does (kortixd
 * hands a referenced path to pi, and pi follows it). A path a reader opens by
 * name that is a symlink, or lies under one, is refused with
 * `config_import_symlink_unsupported` naming it, before any Platinum call and
 * with nothing written:
 * - a skill folder the manifest references that is a symlink;
 * - a fixed folder (`skills/`) that is a symlink;
 * - a file the manifest references under a symlinked folder;
 * - the manifest path under a symlinked folder, and a manifest that is a symlink;
 * - a file the legacy conversion opens by name (`.kortix/opencode/opencode.json`).
 * A config symlink to a file is `integration-config-import-link-files.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { findConfigVolume } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, pushRaw, refusalOf, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-links');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const SKILL = (name: string) => `---\nname: ${name}\ndescription: ${name}.\n---\n${name}.\n`;

/** The import refuses with `config_import_symlink_unsupported` naming `paths`, calls no Platinum and creates no volume. */
async function expectLinkRefusal(projectId: string, sha: string, paths: string[], shown: string) {
  platinum.reset();
  const refused = await refusalOf(importWorkspaceConfigFromGit(projectId));
  expect(refused).toMatchObject({ code: 'config_import_symlink_unsupported', status: 409, detail: { git_sha: sha, paths } });
  expect(refused!.message).toContain(shown);
  expect(platinum.requests).toEqual([]);
  expect(await findConfigVolume(projectId)).toBeNull();
}

describe('config import: a path a reader opens by name is no symlink', () => {
  test('a skill folder the manifest references that is a symlink is refused', async () => {
    const { projectId, repo } = await workspace('config-links-ref-folder', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n    skills: "*"\nskills:\n  r: lib/r\n',
      'shared/r/SKILL.md': SKILL('r'),
    });
    pushRaw(repo, [['mkdir', '-p', 'lib'], ['ln', '-s', '../shared/r', 'lib/r']]);
    await expectLinkRefusal(projectId, tipSha(repo), ['lib/r'], 'lib/r (a symlink)');
  });

  test('a fixed folder that is a symlink is refused', async () => {
    const { projectId, repo } = await workspace('config-links-fixed-root', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n    skills: "*"\n',
      'shared/skills/a/SKILL.md': SKILL('a'),
    });
    pushRaw(repo, [['ln', '-s', 'shared/skills', 'skills']]);
    await expectLinkRefusal(projectId, tipSha(repo), ['skills'], 'skills (a symlink)');
  });

  test('a file the manifest references under a symlinked folder is refused', async () => {
    const { projectId, repo } = await workspace('config-links-ancestor', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: lib/prompts/writer.md\n',
      'shared/prompts/writer.md': 'You write.\n',
    });
    pushRaw(repo, [['ln', '-s', 'shared', 'lib']]);
    await expectLinkRefusal(projectId, tipSha(repo), ['lib/prompts/writer.md'], 'lib/prompts/writer.md (under the symlink lib)');
  });

  test('a manifest path under a symlinked folder, and a manifest that is a symlink, are refused', async () => {
    const nested = await workspace('config-links-manifest-dir', { 'real/kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n' }, { manifestPath: 'cfg/kortix.yaml' });
    pushRaw(nested.repo, [['ln', '-s', 'real', 'cfg']]);
    await expectLinkRefusal(nested.projectId, tipSha(nested.repo), ['cfg/kortix.toml', 'cfg/kortix.yaml', 'cfg/kortix.yml'], 'cfg/kortix.yaml (under the symlink cfg)');

    const linked = await workspace('config-links-manifest-file', { 'config/main.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n' });
    pushRaw(linked.repo, [['ln', '-s', 'config/main.yaml', 'kortix.yaml']]);
    await expectLinkRefusal(linked.projectId, tipSha(linked.repo), ['kortix.yaml'], 'kortix.yaml (a symlink)');
  });

  test('a file the legacy conversion opens by name (its OpenCode config) that is a symlink is refused', async () => {
    const { projectId, repo } = await workspace(
      'config-links-legacy-file',
      {
        'kortix.toml': 'kortix_version = 1\n[[agents]]\nname = "old"\n',
        '.kortix/opencode/agents/old.md': '---\ndescription: Old.\n---\nOld.\n',
        'shared/opencode.json': '{ "permission": { "edit": "allow" } }\n',
      },
      { manifestPath: 'kortix.toml' },
    );
    // No session reads opencode.json through the link. The import refuses because git's legacy
    // conversion reads the link's text, while the import would save the bytes of the file it leads to.
    pushRaw(repo, [['ln', '-s', '../../shared/opencode.json', '.kortix/opencode/opencode.json']]);
    await expectLinkRefusal(projectId, tipSha(repo), ['.kortix/opencode/opencode.json'], '.kortix/opencode/opencode.json (a symlink)');
  });
});
