'use client';

/**
 * Migrate repository: move a workspace off Kortix-managed Git to the person's
 * own GitHub, GitLab or Bitbucket repository, history included, in one action.
 *
 * Opened from the managed notice in Workspace settings › Git and from the
 * Workspace config row of Security › Data boundary. On success the server
 * answers the project with `git_connection.managed: false`, which hides both
 * nudges.
 *
 * GitHub without the instance's GitHub OAuth app goes through the Kortix
 * GitHub App, the same verification Change repository uses.
 */

import {
  createGitHostingRepository,
  migrateWorkspaceGit,
  type KortixProject,
  type ProjectDetail,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { successToast } from '../../primitives/toast';
import {
  GIT_PROVIDERS,
  PROVIDER_LABEL,
  createTarget,
  destinationReady,
  emptyDestination,
  type GitDestination,
} from './git-destination';
import { GitDestinationFields, providerStatus, useGitHostingProviders } from './git-destination-fields';
import {
  EMPTY_GITHUB_APP_REPOSITORY,
  GitHubAppRepositoryFields,
  githubAppRepositoryReady,
  type GitHubAppRepository,
} from './github-app-repository-fields';

/** The data boundary card reads Kortix-managed Git per account. */
const DATA_BOUNDARY_QUERY = ['account-data-boundary'] as const;

type MigrateProject = Pick<KortixProject, 'project_id' | 'account_id' | 'repo_url'>;

/**
 * The one action: create the repository when asked, then migrate into it.
 * `onCreated` hands the new repository back so a retry after a failed
 * migrate reuses it instead of creating a second one.
 */
export async function runMigration(input: {
  project: MigrateProject;
  target: { kind: 'app'; value: GitHubAppRepository } | { kind: 'oauth'; value: GitDestination };
  onCreated?: (repository: { full_name: string; clone_url: string }) => void;
}) {
  const { project, target } = input;
  const base = { workspace_id: project.project_id, expected_repo_url: project.repo_url };
  if (target.kind === 'app') {
    const app = target.value;
    const credential = { installation_id: app.installationId, github_user_token: app.proof };
    let repoUrl = app.repoUrl.trim();
    if (app.mode === 'new') {
      const { repository } = await createGitHostingRepository({
        workspace_id: project.project_id,
        provider: 'github',
        ...credential,
        name: app.newName.trim(),
      });
      repoUrl = `https://github.com/${repository.full_name}`;
      input.onCreated?.({ full_name: repository.full_name, clone_url: repository.clone_url });
    }
    return migrateWorkspaceGit({ ...base, provider: 'github', ...credential, repo_url: repoUrl });
  }
  const destination = target.value;
  const connectionId = destination.connectionId;
  if (!connectionId) throw new Error('Git connection required');
  let repository = destination.repository;
  if (destination.mode === 'new') {
    const created = await createGitHostingRepository({
      workspace_id: project.project_id,
      provider: destination.provider,
      connection_id: connectionId,
      ...createTarget(destination),
    });
    repository = { full_name: created.repository.full_name, clone_url: created.repository.clone_url };
    input.onCreated?.(repository);
  }
  return migrateWorkspaceGit({
    ...base,
    provider: destination.provider,
    connection_id: connectionId,
    repo_url: repository?.clone_url ?? '',
  });
}

export function MigrateGitDialog({
  project,
  open,
  onOpenChange,
}: {
  project: MigrateProject;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('gitHosting');
  const queryClient = useQueryClient();
  const [destination, setDestination] = useState<GitDestination>(() => emptyDestination('github'));
  const [appTarget, setAppTarget] = useState<GitHubAppRepository>(EMPTY_GITHUB_APP_REPOSITORY);
  const [error, setError] = useState<string | null>(null);
  const providersQuery = useGitHostingProviders(open ? project.project_id : null);
  const githubStatus = providerStatus(providersQuery.data?.providers, 'github');
  // No GitHub OAuth app (or no provider list at all): the Kortix GitHub App.
  const viaGitHubApp =
    destination.provider === 'github' && !providersQuery.isLoading && !githubStatus?.configured;

  const migrate = useMutation({
    mutationFn: () =>
      runMigration({
        project,
        target: viaGitHubApp ? { kind: 'app', value: appTarget } : { kind: 'oauth', value: destination },
        // A retry after a failed migrate reuses the repository it just made.
        onCreated: (repository) =>
          viaGitHubApp
            ? setAppTarget((current) => ({ ...current, mode: 'existing', repoUrl: `https://github.com/${repository.full_name}` }))
            : setDestination((current) => ({ ...current, mode: 'existing', repository })),
      }),
    onSuccess: (result) => {
      queryClient.setQueryData<ProjectDetail | undefined>(qk.project.detail(project.project_id), (current) =>
        current ? { ...current, project: result.project, git_connection: result.git_connection } : current,
      );
      void queryClient.invalidateQueries({ queryKey: qk.project.detail(project.project_id) });
      void queryClient.invalidateQueries({ queryKey: qk.project.summary(project.project_id) });
      void queryClient.invalidateQueries({ queryKey: qk.project.branches(project.project_id) });
      void queryClient.invalidateQueries({ queryKey: qk.projects.scope() });
      void queryClient.invalidateQueries({ queryKey: DATA_BOUNDARY_QUERY });
      successToast(t('migratedToast'));
      finish();
    },
    onError: (err: Error) => setError(err.message || t('migrateError')),
  });

  const ready = viaGitHubApp ? githubAppRepositoryReady(appTarget) : destinationReady(destination);

  function close(next: boolean) {
    if (migrate.isPending) return;
    if (next) onOpenChange(true);
    else finish();
  }

  function finish() {
    onOpenChange(false);
    setDestination(emptyDestination('github'));
    setAppTarget(EMPTY_GITHUB_APP_REPOSITORY);
    setError(null);
  }

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="flex flex-col overflow-hidden sm:max-w-md">
        <ModalHeader className="shrink-0">
          <ModalTitle>{t('migrateTitle')}</ModalTitle>
          <ModalDescription>{t('migrateDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="min-h-0 space-y-4 overflow-y-auto">
          <fieldset disabled={migrate.isPending} className="space-y-4">
            <div className="flex flex-col space-y-3">
              <Label>{t('providerLabel')}</Label>
              <Tabs
                value={destination.provider}
                onValueChange={(provider) => {
                  if (provider !== 'github' && provider !== 'gitlab' && provider !== 'bitbucket') return;
                  setError(null);
                  setDestination(emptyDestination(provider));
                }}
              >
                <TabsList className="w-full">
                  {GIT_PROVIDERS.filter(provider => provider === 'github' || providerStatus(providersQuery.data?.providers, provider)?.configured).map((provider) => (
                    <TabsTrigger key={provider} value={provider} size="sm" className="flex-1">
                      {PROVIDER_LABEL[provider]}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
            {viaGitHubApp ? (
              <GitHubAppRepositoryFields
                accountId={project.account_id}
                value={appTarget}
                onChange={setAppTarget}
                disabled={migrate.isPending}
                allowNew
              />
            ) : (
              <GitDestinationFields
                key={destination.provider}
                workspaceId={project.project_id}
                value={destination}
                onChange={setDestination}
              />
            )}
          </fieldset>
          <p className="text-muted-foreground text-xs">{t('migrateRequirement')}</p>
          {error ? (
            <p role="alert" className="text-destructive text-xs">
              {error}
            </p>
          ) : null}
        </ModalBody>
        <ModalFooter className="bg-sidebar shrink-0 py-3">
          <Button variant="outline" onClick={() => close(false)} disabled={migrate.isPending}>
            {t('cancel')}
          </Button>
          <Button
            onClick={() => {
              setError(null);
              migrate.mutate();
            }}
            disabled={!ready || migrate.isPending}
          >
            {migrate.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('migrateAction')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
