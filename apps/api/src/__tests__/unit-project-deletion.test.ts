import { describe, expect, mock, test } from 'bun:test';
import { deleteManagedProjectRepo } from '../projects/lib/project-deletion';

const project = {
  projectId: '00000000-0000-4000-a000-000000000201',
  accountId: '00000000-0000-4000-a000-000000000101',
  name: 'Managed project',
  repoUrl: 'https://kortix.code.storage/managed-project.git',
  defaultBranch: 'main',
  manifestPath: 'kortix.yaml',
  status: 'active',
  metadata: {
    git: {
      provider: 'code-storage',
      managed: true,
      auth: { method: 'managed' },
      upstream_url: 'https://kortix.code.storage/managed-project.git',
      repo_id: 'repo-1',
      name: 'managed-project',
    },
  },
} as any;

describe('deleteManagedProjectRepo', () => {
  test('deletes a managed repository through its configured backend', async () => {
    const deleteRepo = mock(async (_ref: any) => undefined);

    const deleted = await deleteManagedProjectRepo(project, {
      getConnection: async () => null,
      getBackend: () => ({ deleteRepo }) as any,
    });

    expect(deleted).toBe(true);
    expect(deleteRepo).toHaveBeenCalledTimes(1);
    expect(deleteRepo.mock.calls[0]?.[0]).toMatchObject({
      provider: 'code-storage',
      repoName: 'managed-project',
      externalRepoId: 'repo-1',
      managed: true,
    });
  });

  test('leaves user-connected repositories untouched', async () => {
    const deleteRepo = mock(async (_ref: any) => undefined);
    const byo = {
      ...project,
      metadata: {
        git: {
          ...(project.metadata.git as Record<string, unknown>),
          managed: false,
          auth: { method: 'github_app' },
        },
      },
    };

    const deleted = await deleteManagedProjectRepo(byo, {
      getConnection: async () => null,
      getBackend: () => ({ deleteRepo }) as any,
    });

    expect(deleted).toBe(false);
    expect(deleteRepo).not.toHaveBeenCalled();
  });
});


test('explicit deletion cleans retained managed source without deleting owned destination', async () => {
  const deleteRepo = mock(async (_ref: unknown) => undefined);
  const migrated = { ...project, repoUrl: 'https://gitlab.com/example/destination.git', metadata: {
    git: { managed: false, provider: 'gitlab' },
    git_migration: { source_repo_url: 'https://github.com/managed-owner/retained.git' },
  } };
  const deleted = await deleteManagedProjectRepo(migrated, {
    getConnection: async () => null, getBackend: () => ({ deleteRepo }),
    managedOwner: () => 'managed-owner', sourceReferenced: async () => false,
  });
  expect(deleted).toBe(true);
  expect(deleteRepo.mock.calls[0]?.[0]).toMatchObject({ provider: 'github', upstreamUrl: 'https://github.com/managed-owner/retained.git', managed: true });
  expect(deleteRepo).toHaveBeenCalledTimes(1);
});

test('retained sources on another owner or still shared are never deleted', async () => {
  for (const [source, referenced] of [['https://github.com/other-owner/retained.git', false], ['https://github.com/managed-owner/retained.git', true], ['https://gitlab.com/managed-owner/retained.git', false]] as const) {
    const deleteRepo = mock(async (_ref: unknown) => undefined);
    expect(await deleteManagedProjectRepo({ ...project, metadata: { git: { managed: false }, git_migration: { source_repo_url: source } } }, {
      getConnection: async () => null, getBackend: () => ({ deleteRepo }), managedOwner: () => 'managed-owner', sourceReferenced: async () => referenced,
    })).toBe(false);
    expect(deleteRepo).not.toHaveBeenCalled();
  }
});
