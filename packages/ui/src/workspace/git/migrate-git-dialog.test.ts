import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { LinkableGitHubInstallation } from '@kortix/sdk';

/** The one action's SDK calls, in order. The SDK functions are the collaborators. */
let calls: Array<{ fn: string; input: Record<string, unknown> }> = [];
let failMigrate = false;

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  createGitHostingRepository: async (input: Record<string, unknown>) => {
    calls.push({ fn: 'create', input });
    return {
      repository: {
        id: 'r1',
        name: 'api',
        full_name: 'acme/api',
        clone_url: 'https://gitlab.com/acme/api.git',
        default_branch: null,
        private: true,
      },
    };
  },
  migrateWorkspaceGit: async (input: Record<string, unknown>) => {
    calls.push({ fn: 'migrate', input });
    if (failMigrate) throw new Error('Stop active sessions and close open change requests before migration');
    return { project: { project_id: 'w1' }, git_connection: { managed: false } };
  },
}));

const { runMigration } = await import('./migrate-git-dialog');
const { emptyDestination } = await import('./git-destination');
const { EMPTY_GITHUB_APP_REPOSITORY, githubAppRepositoryReady } = await import('./github-app-repository-fields');

const PROJECT = { project_id: 'w1', account_id: 'a1', repo_url: 'https://git.kortix.com/managed/w1.git' };

beforeEach(() => {
  calls = [];
  failMigrate = false;
});

describe('runMigration', () => {
  test('existing repository: one migrate, guarded by the current repository URL', async () => {
    const result = await runMigration({
      project: PROJECT,
      target: {
        kind: 'oauth',
        value: {
          ...emptyDestination('bitbucket'),
          connectionId: 'c1',
          repository: { full_name: 'acme/api', clone_url: 'https://bitbucket.org/acme/api.git' },
        },
      },
    });
    expect(calls).toEqual([
      {
        fn: 'migrate',
        input: {
          workspace_id: 'w1',
          expected_repo_url: PROJECT.repo_url,
          provider: 'bitbucket',
          connection_id: 'c1',
          repo_url: 'https://bitbucket.org/acme/api.git',
        },
      },
    ]);
    expect(result.git_connection?.managed).toBe(false);
  });

  test('new repository: creates it, hands it back, then migrates into it', async () => {
    const created: unknown[] = [];
    await runMigration({
      project: PROJECT,
      target: { kind: 'oauth', value: { ...emptyDestination('gitlab'), connectionId: 'c2', mode: 'new', newName: ' api ' } },
      onCreated: (repository) => created.push(repository),
    });
    expect(calls.map((call) => call.fn)).toEqual(['create', 'migrate']);
    expect(calls[0]?.input).toEqual({ workspace_id: 'w1', provider: 'gitlab', connection_id: 'c2', name: 'api' });
    expect(calls[1]?.input.repo_url).toBe('https://gitlab.com/acme/api.git');
    expect(created).toEqual([{ full_name: 'acme/api', clone_url: 'https://gitlab.com/acme/api.git' }]);
  });

  test('Bitbucket new repository: the workspace slug rides the create as its namespace', async () => {
    await runMigration({
      project: PROJECT,
      target: {
        kind: 'oauth',
        value: { ...emptyDestination('bitbucket'), connectionId: 'c3', mode: 'new', newName: 'api', namespace: ' acme ' },
      },
    });
    expect(calls[0]?.input).toEqual({
      workspace_id: 'w1',
      provider: 'bitbucket',
      connection_id: 'c3',
      name: 'api',
      namespace: 'acme',
    });
  });

  test('GitHub App new repository: created with the installation and proof, then migrated by its GitHub URL', async () => {
    const created: unknown[] = [];
    await runMigration({
      project: PROJECT,
      target: { kind: 'app', value: { ...EMPTY_GITHUB_APP_REPOSITORY, mode: 'new', newName: 'api', proof: 'proof', installationId: '84' } },
      onCreated: (repository) => created.push(repository),
    });
    expect(calls.map((call) => call.fn)).toEqual(['create', 'migrate']);
    expect(calls[0]?.input).toEqual({
      workspace_id: 'w1',
      provider: 'github',
      installation_id: '84',
      github_user_token: 'proof',
      name: 'api',
    });
    expect(calls[1]?.input).toMatchObject({ provider: 'github', installation_id: '84', repo_url: 'https://github.com/acme/api' });
    expect(created).toHaveLength(1);
  });

  test('GitHub through the Kortix GitHub App sends the installation and proof, no connection', async () => {
    await runMigration({
      project: PROJECT,
      target: {
        kind: 'app',
        value: { ...EMPTY_GITHUB_APP_REPOSITORY, repoUrl: ' https://github.com/acme/api ', proof: 'proof', installationId: '84' },
      },
    });
    expect(calls).toEqual([
      {
        fn: 'migrate',
        input: {
          workspace_id: 'w1',
          expected_repo_url: PROJECT.repo_url,
          provider: 'github',
          installation_id: '84',
          github_user_token: 'proof',
          repo_url: 'https://github.com/acme/api',
        },
      },
    ]);
  });

  test("a refused migrate rejects with the server's sentence for the dialog to show", async () => {
    failMigrate = true;
    await expect(
      runMigration({
        project: PROJECT,
        target: {
          kind: 'oauth',
          value: { ...emptyDestination('gitlab'), connectionId: 'c1', repository: { full_name: 'a/b', clone_url: 'u' } },
        },
      }),
    ).rejects.toThrow('Stop active sessions and close open change requests before migration');
  });
});

describe('githubAppRepositoryReady', () => {
  const installation: LinkableGitHubInstallation = {
    installation_id: '84',
    owner_login: 'acme',
    owner_type: 'Organization',
    repository_selection: 'all',
    permissions: {},
    installation_url: null,
    linked: true,
    linked_to_other_accounts: 0,
  };
  const verified = { ...EMPTY_GITHUB_APP_REPOSITORY, proof: 'proof', installations: [installation], installationId: '84' };

  test('existing: the URL owner must match the picked installation', () => {
    expect(githubAppRepositoryReady({ ...verified, repoUrl: 'https://github.com/acme/api' })).toBe(true);
    expect(githubAppRepositoryReady({ ...verified, repoUrl: 'https://github.com/other/api' })).toBe(false);
    expect(githubAppRepositoryReady({ ...verified, proof: '', repoUrl: 'https://github.com/acme/api' })).toBe(false);
  });

  test('new: any verified installation and a valid name', () => {
    expect(githubAppRepositoryReady({ ...verified, mode: 'new', newName: 'api' })).toBe(true);
    expect(githubAppRepositoryReady({ ...verified, mode: 'new', newName: 'my api' })).toBe(false);
    expect(githubAppRepositoryReady({ ...verified, mode: 'new', newName: 'api', installationId: '' })).toBe(false);
  });
});
