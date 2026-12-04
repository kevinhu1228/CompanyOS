'use client';

/**
 * A GitHub repository reached through the Kortix GitHub App: the person's
 * GitHub verification (a short-lived user proof, never stored), the App
 * installation, and either an existing repository's URL or the name of a new
 * one under the installation's owner.
 *
 * Shared by Change repository (existing only) and by Migrate repository when
 * the instance has no GitHub OAuth app (`allowNew`).
 */

import { listLinkableGitHubInstallations, type LinkableGitHubInstallation } from '@kortix/sdk';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { requestGitHubUserProof } from '../../internal/lib/github-user-proof';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { validRepositoryName, type RepositoryMode } from './git-destination';

export interface GitHubAppRepository {
  mode: RepositoryMode;
  /** `existing`: `https://github.com/<owner>/<repo>`. */
  repoUrl: string;
  /** `new`: the repository name, created under the installation's owner. */
  newName: string;
  proof: string;
  installations: LinkableGitHubInstallation[];
  installationId: string;
}

export const EMPTY_GITHUB_APP_REPOSITORY: GitHubAppRepository = {
  mode: 'existing',
  repoUrl: '',
  newName: '',
  proof: '',
  installations: [],
  installationId: '',
};

/** The lowercased owner of `https://github.com/<owner>/<repo>`, or undefined. */
export function githubRepoOwner(repoUrl: string): string | undefined {
  return repoUrl.trim().match(/^https:\/\/github\.com\/([^/]+)\/[^/]+\/?$/i)?.[1]?.toLowerCase();
}

/** The installations the picked repository can use: its owner's, or any for a new one. */
function usableInstallations(value: GitHubAppRepository): LinkableGitHubInstallation[] {
  if (value.mode === 'new') return value.installations;
  const owner = githubRepoOwner(value.repoUrl);
  return value.installations.filter((installation) => installation.owner_login?.toLowerCase() === owner);
}

/** Whether the value names a verification, a usable installation and a repository. */
export function githubAppRepositoryReady(value: GitHubAppRepository): boolean {
  if (!value.proof) return false;
  if (!usableInstallations(value).some((installation) => installation.installation_id === value.installationId)) {
    return false;
  }
  return value.mode === 'new' ? validRepositoryName(value.newName) : Boolean(githubRepoOwner(value.repoUrl));
}

export function GitHubAppRepositoryFields({
  accountId,
  value,
  onChange,
  disabled = false,
  allowNew = false,
}: {
  accountId: string;
  value: GitHubAppRepository;
  onChange: (next: GitHubAppRepository) => void;
  disabled?: boolean;
  /** Offer "New repository": Kortix creates it through the App. */
  allowNew?: boolean;
}) {
  const tRepo = useTranslations('repositoryChange');
  const tHosting = useTranslations('gitHosting');
  const [verifying, setVerifying] = useState(false);
  const available = usableInstallations(value);
  const nameInvalid = value.newName.trim() !== '' && !validRepositoryName(value.newName);

  const verify = async () => {
    setVerifying(true);
    try {
      const proof = await requestGitHubUserProof();
      const result = await listLinkableGitHubInstallations({ account_id: accountId, github_user_token: proof });
      const owner = githubRepoOwner(value.repoUrl);
      const preset =
        value.mode === 'new'
          ? result.installations.length === 1
            ? result.installations[0]
            : undefined
          : result.installations.find((installation) => installation.owner_login?.toLowerCase() === owner);
      onChange({ ...value, proof, installations: result.installations, installationId: preset?.installation_id ?? '' });
    } catch (error) {
      errorToast(error instanceof Error ? error.message : tRepo('verifyError'));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <>
      {allowNew ? (
        <Tabs
          value={value.mode}
          onValueChange={(mode) => { if (mode === 'existing' || mode === 'new') onChange({ ...value, mode, installationId: '' }); }}
        >
          <TabsList className="w-full">
            <TabsTrigger value="existing" size="sm" className="flex-1">
              {tHosting('modeExisting')}
            </TabsTrigger>
            <TabsTrigger value="new" size="sm" className="flex-1">
              {tHosting('modeNew')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      {value.mode === 'new' ? (
        <div className="space-y-2">
          <Label htmlFor="github-app-new-name">{tHosting('newNameLabel')}</Label>
          <Input
            id="github-app-new-name"
            value={value.newName}
            onChange={(event) => onChange({ ...value, newName: event.target.value })}
            autoComplete="off"
            disabled={disabled}
            aria-invalid={nameInvalid || undefined}
          />
          <p className={nameInvalid ? 'text-destructive text-xs' : 'text-muted-foreground text-xs'}>
            {nameInvalid ? tHosting('newNameInvalid') : tHosting('newNameHintGitHub')}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          <label htmlFor="replacement-repo-url" className="text-sm font-medium">
            {tRepo('newUrl')}
          </label>
          <Input
            id="replacement-repo-url"
            value={value.repoUrl}
            onChange={(event) => onChange({ ...value, repoUrl: event.target.value })}
            placeholder="https://github.com/owner/repository"
            autoComplete="off"
            disabled={disabled}
          />
        </div>
      )}
      <div className="space-y-2">
        <Button variant="outline" size="sm" onClick={verify} disabled={verifying || disabled}>
          {verifying ? tRepo('verifying') : value.proof ? tRepo('verifyAgain') : tRepo('verify')}
        </Button>
        {value.proof && available.length === 0 ? (
          <p className="text-muted-foreground text-xs">{tRepo('noInstallation')}</p>
        ) : null}
        {available.length > 0 ? (
          <Select value={value.installationId} onValueChange={(installationId) => onChange({ ...value, installationId })}>
            <SelectTrigger aria-label={tRepo('installation')}>
              <SelectValue placeholder={tRepo('selectInstallation')} />
            </SelectTrigger>
            <SelectContent>
              {available.map((installation) => (
                <SelectItem key={installation.installation_id} value={installation.installation_id}>
                  {installation.owner_login ?? installation.installation_id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
    </>
  );
}
