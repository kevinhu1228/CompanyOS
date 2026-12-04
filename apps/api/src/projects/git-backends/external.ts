import type { GitHostBackend, UpstreamGit } from './types';

/** BYO hosts authenticate Git HTTP; Kortix never provisions managed repos here. */
function externalBackend(id: string, username: string): GitHostBackend {
  return {
    id,
    async isConfigured() { return false; },
    async createRepo() { throw new Error('Use an account Git provider connection to create a repository'); },
    async deleteRepo() { throw new Error('External repositories are never deleted by Kortix'); },
    buildUpstream(ref, token): UpstreamGit {
      return {
        url: ref.upstreamUrl,
        headers: token ? { Authorization: `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` } : {},
      };
    },
  };
}

export const gitlabBackend = externalBackend('gitlab', 'oauth2');
export const bitbucketBackend = externalBackend('bitbucket', 'x-token-auth');
