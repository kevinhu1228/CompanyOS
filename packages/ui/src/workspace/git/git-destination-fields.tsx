'use client';

/**
 * One provider's half of a Git destination: connect, then pick an existing
 * repository or name a new one. The parent picks the provider (tabs in the
 * migrate dialog, the Git account select on `/workspaces/new`).
 *
 * Connecting opens the provider's sign-in in a pop-up and polls the provider
 * list until the connection shows up; closing the pop-up stops the wait.
 */

import {
  connectGitHostingProvider,
  listGitHostingProviders,
  listGitHostingRepositories,
  type GitHostingProvider,
  type GitHostingProviderStatus,
} from '@kortix/sdk';
import { GitBranchIcon, GitlabLogoIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { useDebounce } from '../../hooks/use-debounce';
import { useTranslations } from '../../i18n';
import { Github } from '../../internal/icons/github';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { RepositoryPicker } from '../projects/modal/github-import-pickers';
import {
  PROVIDER_LABEL,
  providerAvailability,
  validRepositoryName,
  type GitDestination,
} from './git-destination';

export const gitHostingProvidersKey = (workspaceId: string | null) => ['git-hosting-providers', workspaceId] as const;

/** The provider list of one workspace. `poll` while a sign-in pop-up is open. */
export function useGitHostingProviders(workspaceId: string | null, poll = false) {
  return useQuery({
    queryKey: gitHostingProvidersKey(workspaceId),
    queryFn: () => {
      if (!workspaceId) throw new Error('Workspace required');
      return listGitHostingProviders(workspaceId);
    },
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
    retry: false,
    refetchInterval: poll ? 2_000 : false,
  });
}

export function providerStatus(
  providers: readonly GitHostingProviderStatus[] | undefined,
  provider: GitHostingProvider,
): GitHostingProviderStatus | undefined {
  return providers?.find((status) => status.provider === provider);
}

function ProviderIcon({ provider }: { provider: GitHostingProvider }) {
  if (provider === 'github') return <Github className="size-4" />;
  if (provider === 'gitlab') return <GitlabLogoIcon className="size-4" />;
  return <GitBranchIcon className="size-4" />;
}

export function GitDestinationFields({
  workspaceId,
  value,
  onChange,
}: {
  /** The workspace whose connections are used. Null: none exists yet (a first create). */
  workspaceId: string | null;
  value: GitDestination;
  onChange: (next: GitDestination) => void;
}) {
  const t = useTranslations('gitHosting');
  const provider = value.provider;
  const label = PROVIDER_LABEL[provider];
  const popup = useRef<Window | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const providersQuery = useGitHostingProviders(workspaceId, connecting);
  const status = providerStatus(providersQuery.data?.providers, provider);
  const availability = providerAvailability(status, { hasWorkspace: Boolean(workspaceId) });
  const connectionId = availability === 'connected' ? (status?.connection_id ?? null) : null;

  // The connection is the provider list's, not the form's: adopt it when it
  // appears (a finished sign-in, or one made earlier) and drop a stale one.
  useEffect(() => {
    if (value.connectionId === connectionId) return;
    onChange({ ...value, connectionId, repository: null });
  }, [connectionId, value, onChange]);

  useEffect(() => {
    if (!connecting) return;
    if (connectionId) {
      popup.current?.close();
      setConnecting(false);
      return;
    }
    const timer = window.setInterval(() => {
      if (!popup.current || popup.current.closed) {
        setConnecting(false);
        void providersQuery.refetch();
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [connecting, connectionId, providersQuery]);

  const connect = useMutation({
    mutationFn: () => {
      if (!workspaceId) throw new Error('Workspace required');
      return connectGitHostingProvider({
        workspace_id: workspaceId,
        provider,
        return_to: `${window.location.pathname}${window.location.search}`,
      });
    },
    onSuccess: ({ authorization_url }) => {
      popup.current = window.open(authorization_url, 'kortix-git-connect', 'popup,width=720,height=800');
      if (!popup.current) {
        setConnectError(t('connectError', { provider: label }));
        return;
      }
      setConnecting(true);
    },
    onError: (error: Error) => setConnectError(error.message || t('connectError', { provider: label })),
  });

  if (workspaceId && providersQuery.isLoading) {
    return <div aria-busy="true" className="bg-muted h-10 w-full rounded-md motion-safe:animate-pulse" />;
  }
  if (providersQuery.isError) {
    return (
      <p className="text-destructive text-xs">
        {t('loadProvidersError')}{' '}
        <Button type="button" variant="transparent" size="sm" onClick={() => providersQuery.refetch()}>
          {t('retry')}
        </Button>
      </p>
    );
  }
  if (availability === 'unavailable') {
    return (
      <p className="text-muted-foreground text-xs" data-testid="git-provider-unavailable">
        {t('setupUnavailable', { provider: label })}
      </p>
    );
  }
  if (availability === 'no-workspace') {
    return (
      <p className="text-muted-foreground text-xs" data-testid="git-provider-after-create">
        {t('connectAfterCreate', { provider: label })}
      </p>
    );
  }
  if (availability === 'disconnected') {
    return (
      <div className="flex flex-col items-start gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={connect.isPending || connecting}
          onClick={() => {
            setConnectError(null);
            connect.mutate();
          }}
        >
          {connect.isPending || connecting ? <Loading className="size-3.5 shrink-0" /> : <ProviderIcon provider={provider} />}
          {connecting ? t('connecting', { provider: label }) : t('connect', { provider: label })}
        </Button>
        {connectError ? <p role="alert" className="text-destructive text-xs">{connectError}</p> : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col space-y-3">
      {status?.account_label ? (
        <p className="text-muted-foreground text-xs">{t('connectedAs', { account: status.account_label })}</p>
      ) : null}
      <Tabs
        value={value.mode}
        onValueChange={(mode) => { if (mode === 'existing' || mode === 'new') onChange({ ...value, mode }); }}
      >
        <TabsList className="w-full">
          <TabsTrigger value="existing" size="sm" className="flex-1">
            {t('modeExisting')}
          </TabsTrigger>
          <TabsTrigger value="new" size="sm" className="flex-1">
            {t('modeNew')}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {value.mode === 'existing' ? (
        workspaceId ? <ExistingRepositoryField workspaceId={workspaceId} value={value} onChange={onChange} /> : null
      ) : (
        <NewRepositoryField value={value} onChange={onChange} />
      )}
    </div>
  );
}

function ExistingRepositoryField({
  workspaceId,
  value,
  onChange,
}: {
  workspaceId: string;
  value: GitDestination;
  onChange: (next: GitDestination) => void;
}) {
  const t = useTranslations('gitHosting');
  const [search, setSearch] = useState('');
  const { debouncedValue: query } = useDebounce(search, 300);
  const reposQuery = useQuery({
    queryKey: ['git-hosting-repositories', workspaceId, value.provider, value.connectionId, query],
    queryFn: () => {
      if (!value.connectionId) throw new Error('Git connection required');
      return listGitHostingRepositories({
        workspace_id: workspaceId,
        provider: value.provider,
        connection_id: value.connectionId,
        query: query || undefined,
      });
    },
    enabled: Boolean(value.connectionId),
    staleTime: 30_000,
    retry: false,
  });
  const repos = reposQuery.data?.repositories ?? [];

  return (
    <div className="flex flex-col space-y-3">
      <Label htmlFor="git-destination-repository">{t('repositoryLabel')}</Label>
      <RepositoryPicker
        value={value.repository?.full_name ?? ''}
        repos={repos}
        loading={reposQuery.isFetching}
        disabled={false}
        icon={<ProviderIcon provider={value.provider} />}
        onSearchChange={setSearch}
        onValueChange={(fullName) => {
          const repo = repos.find((candidate) => candidate.full_name === fullName);
          onChange({ ...value, repository: repo ? { full_name: repo.full_name, clone_url: repo.clone_url } : null });
        }}
      />
      {reposQuery.isError ? <p className="text-destructive text-xs">{t('loadRepositoriesError')}</p> : null}
    </div>
  );
}

function NewRepositoryField({
  value,
  onChange,
}: {
  value: GitDestination;
  onChange: (next: GitDestination) => void;
}) {
  const t = useTranslations('gitHosting');
  const invalid = value.newName.trim() !== '' && !validRepositoryName(value.newName);
  return (
    <div className="flex flex-col space-y-3">
      <Label htmlFor="git-destination-new-name">{t('newNameLabel')}</Label>
      <Input
        id="git-destination-new-name"
        size="md"
        value={value.newName}
        onChange={(event) => onChange({ ...value, newName: event.target.value })}
        autoComplete="off"
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? 'git-destination-new-name-error' : undefined}
      />
      {invalid ? (
        <p id="git-destination-new-name-error" className="text-destructive text-xs">
          {t('newNameInvalid')}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs">{t('newNameHint')}</p>
      )}
      {value.provider === 'github' ? null : (
        <>
          <Label htmlFor="git-destination-namespace">
            {value.provider === 'bitbucket' ? t('namespaceBitbucket') : t('namespaceGitlab')}
          </Label>
          <Input
            id="git-destination-namespace"
            size="md"
            value={value.namespace}
            onChange={(event) => onChange({ ...value, namespace: event.target.value })}
            autoComplete="off"
            required={value.provider === 'bitbucket'}
          />
          <p className="text-muted-foreground text-xs">
            {value.provider === 'bitbucket' ? t('namespaceBitbucketHint') : t('namespaceGitlabHint')}
          </p>
        </>
      )}
    </div>
  );
}
