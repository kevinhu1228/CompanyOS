import { expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let finishMigration: (() => void) | undefined;
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({ ...sdk,
  listGitHostingProviders: async () => ({ providers: [] }),
  migrateWorkspaceGit: async () => {
    await new Promise<void>(resolve => { finishMigration = resolve; });
    return { project: { project_id: 'workspace' }, git_connection: { managed: false } };
  },
}));
mock.module('./github-app-repository-fields', () => ({
  EMPTY_GITHUB_APP_REPOSITORY: { mode: 'existing', repoUrl: '', proof: '', installations: [], installationId: '', newName: '' },
  githubAppRepositoryReady: () => true,
  GitHubAppRepositoryFields: () => null,
}));
mock.module('../../primitives/modal', () => {
  const Box = ({ children }: { children?: import('react').ReactNode }) => createElement('div', null, children);
  return { Modal: ({ open, children }: { open: boolean; children?: import('react').ReactNode }) => open ? createElement('div', null, children) : null,
    ModalBody: Box, ModalContent: Box, ModalDescription: Box, ModalFooter: Box, ModalHeader: Box, ModalTitle: Box };
});
mock.module('../../primitives/toast', () => ({ successToast: () => {}, errorToast: () => {} }));
const { MigrateGitDialog } = await import('./migrate-git-dialog');

test('successful migration closes the mounted dialog while onSuccess still observes pending', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['git-hosting-providers', 'workspace'], { providers: [] });
  let closed = false;
  function Harness() {
    const [open, setOpen] = useState(true);
    return createElement(MigrateGitDialog, { open, onOpenChange: (value: boolean) => { closed = !value; setOpen(value); },
      project: { project_id: 'workspace', account_id: 'account', repo_url: 'https://github.com/managed/source.git' } });
  }
  let tree: ReactTestRenderer | undefined;
  await act(async () => { tree = create(createElement(QueryClientProvider, { client }, createElement(Harness))); });
  if (!tree) throw new Error('Renderer missing');
  const mounted = tree;
  await act(async () => {
    const buttons = mounted.root.findAllByType('button');
    const submit = buttons.find(button => JSON.stringify(button.props.children).includes('Migrate repository'));
    if (!submit) throw new Error('Migration submit missing');
    submit.props.onClick();

  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await act(async () => { if (!finishMigration) throw new Error('Migration not pending'); finishMigration(); });
  expect(closed).toBe(true);
  expect(mounted.toJSON()).toBeNull();
  await act(async () => mounted.unmount());
  client.clear();
});
