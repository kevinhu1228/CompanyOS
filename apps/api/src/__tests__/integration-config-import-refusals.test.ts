/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the refusals of the config import's volume half (Config
 * Volume Plan P3.2). Each writes nothing:
 * - a config file deleted in git since the first import (removals arrive
 *   with Platinum task P2.3);
 * - the flag `config_volume` stored on, also under the kill switch
 *   `KORTIX_CONFIG_VOLUMES=off`, where the flag resolves off;
 * - the flag resolved on by the platform switch `KORTIX_CONFIG_VOLUMES=on`,
 *   with no value stored;
 * - a tree over the caller's limits (the route's bound), naming the script;
 * - an unknown project;
 * - a direct save of a file over 5 MB (`ConfigFileTooLargeError`), before any Platinum call.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { config } = await import('../config');
const { findConfigVolume, openConfigVolume, saveConfigVersionBytes, ConfigFileTooLargeError, CONFIG_FILE_MAX_BYTES } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit, CONFIG_IMPORT_SCRIPT } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-refusals');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const CONFIG_FILES: Record<string, string> = {
  'kortix.yaml': 'kortix_version: 3\n',
  'workflows/nightly.yaml': 'steps: []\n',
  ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`agents/agent-${i}.md`, `Agent ${i}.\n`])),
};

describe('config import refusals', () => {
  test('a config file deleted in git is refused, naming it: the import cannot remove files yet', async () => {
    const { projectId, repo } = await workspace('config-import-delete', { ...CONFIG_FILES });
    await importWorkspaceConfigFromGit(projectId);
    await repo.push({ 'workflows/nightly.yaml': null, 'agents/agent-0.md': 'Agent 0, changed.\n' });
    platinum.reset();
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId));
    expect(refused).toMatchObject({ code: 'config_import_removes_unsupported', status: 409, detail: { paths: ['workflows/nightly.yaml'] } });
    expect(refused!.message).toContain('The import cannot remove files from the config volume yet');
    expect(refused!.message).not.toContain('P2.3');
    expect(platinum.writes()).toEqual([]);
  });

  test('the flag stored on is refused with 409 before any Platinum call, also under the kill switch', async () => {
    const { projectId } = await workspace('config-import-flag', { ...CONFIG_FILES }, { metadata: { experimental: { config_volume: true } } });
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    platinum.reset();
    try {
      for (const value of ['', 'off']) {
        config.KORTIX_CONFIG_VOLUMES = value;
        expect(await refusalOf(importWorkspaceConfigFromGit(projectId))).toMatchObject({ code: 'config_volume_on', status: 409 });
      }
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();
  });

  test('the flag resolved on by the platform switch, with no value stored, is refused with 409 before any Platinum call', async () => {
    const { projectId } = await workspace('config-import-flag-default', { ...CONFIG_FILES });
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    platinum.reset();
    try {
      config.KORTIX_CONFIG_VOLUMES = 'on';
      expect(await refusalOf(importWorkspaceConfigFromGit(projectId))).toMatchObject({ code: 'config_volume_on', status: 409 });
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();
  });

  test('a tree over the limits is refused with 413 naming the batch script, before any Platinum call; at the limits it imports', async () => {
    const { projectId } = await workspace('config-import-limit', { ...CONFIG_FILES });
    const files = Object.keys(CONFIG_FILES).length;
    const bytes = Object.values(CONFIG_FILES).reduce((n, c) => n + Buffer.byteLength(c), 0);
    platinum.reset();
    for (const limits of [{ files: files - 1, bytes }, { files, bytes: bytes - 1 }]) {
      const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { limits }));
      expect(refused).toMatchObject({ code: 'config_import_use_script', status: 413 });
      expect(refused!.message).toContain(`bun run ${CONFIG_IMPORT_SCRIPT} ${projectId}`);
    }
    expect(platinum.requests).toEqual([]);
    expect((await importWorkspaceConfigFromGit(projectId, { limits: { files, bytes } })).status).toBe('imported');
  });

  test('an unknown project is refused with 404', async () => {
    expect(await refusalOf(importWorkspaceConfigFromGit(crypto.randomUUID()))).toMatchObject({ code: 'project_not_found', status: 404 });
  });
  test('a direct save of a file over 5 MB throws ConfigFileTooLargeError naming it, before any write', async () => {
    const cv = await openConfigVolume('kc-config-import-cap-test');
    platinum.reset();
    const err = await saveConfigVersionBytes(cv, {
      files: [
        { path: 'agents/small.md', bytes: new TextEncoder().encode('S.\n') },
        { path: 'skills/big/data.bin', bytes: new Uint8Array(CONFIG_FILE_MAX_BYTES + 1) },
      ],
      author: { kind: 'system', id: 'import', label: 'Import' },
      message: 'over the cap',
    }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigFileTooLargeError);
    expect((err as InstanceType<typeof ConfigFileTooLargeError>).paths).toEqual(['skills/big/data.bin']);
    expect(platinum.requests).toEqual([]);
  });
});
