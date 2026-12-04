/**
 * KRTX-5409: a workspace on Kortix-managed Git says so at the top of its Git
 * section and offers Migrate repository. The persisted flag
 * (`git_connection.managed`) decides, so a migrated workspace shows nothing.
 */

import { describe, expect, mock, test } from 'bun:test';
import type { KortixProject, ProjectDetail, ProjectGitConnection } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';

let canWrite = true;
let accountAdmin = true;
const Passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
mock.module('../../../primitives/hint', () => ({ default: Passthrough }));
mock.module('../../../internal/lib/use-deployment-cli-install-command', () => ({
  useDeploymentCliInstallCommand: () => 'install kortix',
}));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({
    [PROJECT_ACTIONS.PROJECT_WRITE]: { allowed: canWrite },
    [PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE]: { allowed: canWrite },
  }),
}));

const accountMembers = await import('../../../internal/account-hub/use-account-members');
mock.module('../../../internal/account-hub/use-account-members', () => ({
  ...accountMembers,
  useViewerIsAccountAdmin: () => accountAdmin,
}));

const { GitView } = await import('./git-view');

const project: KortixProject = {
  project_id: 'proj-1',
  account_id: 'acc-1',
  name: 'Triage',
  repo_url: 'https://github.com/managed-kortix/triage.git',
  default_branch: 'main',
  manifest_path: 'kortix.yaml',
  status: 'active',
  metadata: {},
  last_opened_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const connection: ProjectGitConnection = {
  connection_id: 'conn-1',
  account_id: 'acc-1',
  project_id: 'proj-1',
  provider: 'github',
  repo_url: project.repo_url,
  repo_owner: 'managed-kortix',
  repo_name: 'triage',
  external_repo_id: null,
  default_branch: 'main',
  auth_method: 'app',
  installation_id: null,
  visibility: 'private',
  status: 'connected',
  last_validated_at: null,
  last_error_code: null,
  last_error_message: null,
  metadata: {},
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function render(over: Pick<ProjectGitConnection, 'managed'>) {
  const detail: ProjectDetail = {
    project,
    git_connection: { ...connection, ...over },
    config: {
      is_kortix_repo: false,
      signals: {},
      manifest_raw: null,
      agent_discovery: 'declarative' as const,
      agents: [],
      skills: [],
      commands: [],
      env: { required: [], optional: [] },
    },
    file_count: 0,
    files: [],
  };
  const client = new QueryClient();
  client.setQueryData(qk.project.detail(project.project_id), detail);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <GitView projectId={project.project_id} />
    </QueryClientProvider>,
  );
}

describe('GitView — Kortix-managed Git notice', () => {
  test('managed: the notice names no host and offers Migrate repository', () => {
    canWrite = true;
    const html = render({ managed: true });
    expect(html).toContain('data-testid="managed-git-notice"');
    expect(html).toContain('This workspace uses Kortix-managed Git');
    expect(html).toContain('>Migrate repository</button>');
  });

  test('migrated (managed: false): no notice', () => {
    canWrite = true;
    expect(render({ managed: false })).not.toContain('managed-git-notice');
  });

  test('a project writer who is not an account owner or admin sees the notice without the action', () => {
    canWrite = true;
    accountAdmin = false;
    const html = render({ managed: true });
    expect(html).toContain('data-testid="managed-git-notice"');
    expect(html).not.toContain('>Migrate repository</button>');
    accountAdmin = true;
  });

  test('a reader sees the notice without the action', () => {
    canWrite = false;
    const html = render({ managed: true });
    expect(html).toContain('data-testid="managed-git-notice"');
    expect(html).not.toContain('>Migrate repository</button>');
  });
});
