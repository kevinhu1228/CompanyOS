import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { validateManifest } from '@kortix/manifest-schema';
import type { GitHostBackend, UpstreamGit, SeedFile } from './git-backends';
import { gitHostingRepositories, gitHostingRepository, resolveGitHostingCredential } from './git-hosting';
import { resolveCanonicalWorkspace } from '../workspaces/resolve';
import { connectorConnections } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db, withDbTransaction } from '../shared/db';
import { accountRoleFor } from '../iam/read-models';
import { getAccountMembership } from './lib/user-identity';
import type { ProvisionResult } from './provision-core';

export type OwnGitSource = {
  source_workspace_id: string;
  provider: 'github' | 'gitlab' | 'bitbucket';
  connection_id: string;
} & ({ repository: { clone_url: string }; create?: never } | { create: { name: string; namespace?: string }; repository?: never });

export function parseOwnGitSource(value: unknown): OwnGitSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('git must be an object');
  const v = value as Record<string, unknown>;
  if (!['github', 'gitlab', 'bitbucket'].includes(String(v.provider))) throw new Error('Unsupported git provider');
  if (typeof v.source_workspace_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(v.source_workspace_id)) throw new Error('git.source_workspace_id must be a workspace UUID');
  if (typeof v.connection_id !== 'string' || !v.connection_id.trim()) throw new Error('git.connection_id is required');
  if (Boolean(v.repository) === Boolean(v.create)) throw new Error('Send exactly one of git.repository or git.create');
  if (v.repository) {
    const repo = v.repository as Record<string, unknown>;
    if (typeof repo.clone_url !== 'string') throw new Error('git.repository.clone_url is required');
    const url = new URL(repo.clone_url);
    const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[String(v.provider)];
    if (url.protocol !== 'https:' || url.hostname !== host || url.port || url.username || url.password || url.search || url.hash || !/^\/[\w.-]+(?:\/[\w.-]+)+\/?$/.test(url.pathname)) throw new Error('git.repository.clone_url must be a credential-free provider HTTPS URL');
  } else {
    const create = v.create as Record<string, unknown>;
    if (typeof create.name !== 'string' || !/^[\w.-]{1,100}$/.test(create.name) || (create.namespace !== undefined && (typeof create.namespace !== 'string' || !/^[\w./-]+$/.test(create.namespace)))) throw new Error('Invalid git.create name or namespace');
  }
  return value as OwnGitSource;
}

const exec = promisify(execFile);
export function ownGitUpstream(provider: OwnGitSource['provider'], url: string, token: string): UpstreamGit {
  const parsed = new URL(url);
  const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[provider];
  if (parsed.protocol !== 'https:' || parsed.hostname !== host || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid own-host repository URL');
  const username = provider === 'gitlab' ? 'oauth2' : provider === 'bitbucket' ? 'x-token-auth' : 'x-access-token';
  return { url, headers: { Authorization: `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` } };
}

async function withRepo<T>(upstream: UpstreamGit, work: (run: (args: string[]) => Promise<string>, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'kortix-own-git-'));
  const run = async (args: string[]) => {
    try {
      const settings = [
        ['credential.helper', ''],
        ['http.followRedirects', 'false'],
        ['http.proxy', ''],
        ['core.hooksPath', '/dev/null'],
        ['protocol.allow', 'never'],
        ['protocol.https.allow', 'always'],
        // Local bare repositories are used by the hermetic contract checks.
        ['protocol.file.allow', new URL(upstream.url).protocol === 'file:' ? 'always' : 'never'],
        [`http.${upstream.url}/.extraheader`, `Authorization: ${upstream.headers.Authorization}`],
      ];
      const gitConfig = Object.fromEntries(settings.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value],
      ]));
      const result = await exec('git', args, {
        cwd: dir, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
        // Do not inherit URL rewrites, helpers, proxies, Git config injection or author overrides.
        env: {
          PATH: Bun.env.PATH,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_COUNT: String(settings.length),
          ...gitConfig,
        },
      });
      return result.stdout;
    } catch {
      // Keep subprocess details private, including remote-controlled stderr.
      throw new Error('Own-host Git operation failed');
    }
  };
  try { return await work(run, dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Full bare clone preserves history and inspects the actual default branch, without changing any upstream ref. */
export async function inspectOwnRepository(upstream: UpstreamGit, branch: string): Promise<boolean> {
  return withRepo(upstream, async (run) => {
    const refs = await run(['ls-remote', '--refs', upstream.url]);
    if (!refs.trim()) return false;
    await run(['clone', '--bare', '--no-local', upstream.url, 'repo.git']);
    const manifest = await run(['--git-dir=repo.git', 'show', `refs/heads/${branch}:kortix.yaml`]);
    if (!validateManifest(manifest).valid) throw new Error('Selected repository must contain a valid kortix.yaml on its default branch');
    return true;
  });
}

/** Empty-only seed. The explicit empty lease refuses a branch that appeared after inspection. */
export async function seedOwnRepository(upstream: UpstreamGit, branch: string, files: SeedFile[]): Promise<void> {
  await withRepo(upstream, async (run, dir) => {
    if ((await run(['ls-remote', '--refs', upstream.url])).trim()) throw new Error('Repository is no longer empty; refusing to seed');
    await run(['init', '-b', branch]);
    await run(['config', 'user.name', 'Kortix']);
    await run(['config', 'user.email', 'noreply@kortix.ai']);
    for (const file of files) {
      const path = join(dir, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
    }
    await run(['add', '.']);
    await run(['commit', '-m', 'chore: scaffold Kortix project']);
    await run(['push', `--force-with-lease=refs/heads/${branch}:`, upstream.url, `HEAD:refs/heads/${branch}`]);
  });
}

export function ownGitDelegationDenial(sourceAccount: string, sourceRole: string, targetAccount?: string, targetRole: string = 'owner'): ProvisionResult | null {
  if (targetAccount === sourceAccount || (sourceRole === 'owner' && targetRole === 'owner')) return null;
  return { status: 403, body: { error: 'Owner role on both workspaces required to share a Git sign-in across workspaces', code: 'git_delegation_owner_required' } };
}

const SOURCE_CLOSING = 'The source workspace is being deleted. Choose a Git sign-in from another workspace.';

/**
 * Call inside the bind's transaction. Locks the source connection, then reads
 * the source workspace again. Every close path (closeWorkspace, an account
 * deletion request, a legacy project archive) locks the source project's
 * connections in the transaction that marks it closing, so a close that
 * commits first is seen here, and a close that runs after this lock waits and
 * then sees the new dependency (409). No project-row lock: archiveProjectRow
 * locks connections before the project row, so one could deadlock.
 */
export async function lockOwnGitSource(source: { workspaceId: string; projectId: string; connectionId: string }): Promise<void> {
  const [live] = await db.select({ id: connectorConnections.connectionId }).from(connectorConnections)
    .where(and(eq(connectorConnections.connectionId, source.connectionId), eq(connectorConnections.status, 'active'))).for('update');
  if (!live) throw new HTTPException(404, { message: 'Git hosting connection not found' });
  const current = await resolveCanonicalWorkspace(source.workspaceId);
  if (current?.projectId !== source.projectId || current.lifecycle === 'closing') throw new HTTPException(409, { message: SOURCE_CLOSING });
}

export interface PreparedOwnGit {
  provider: OwnGitSource['provider'];
  backend: GitHostBackend;
  metadata: Record<string, unknown>;
  imported: boolean;
  visibility: string;
  delegationDenial?: (targetAccount?: string, targetRole?: string) => ProvisionResult | null | Promise<ProvisionResult | null>;
  bind: (write: () => Promise<void>) => Promise<void>;
}

export async function prepareOwnGit(value: unknown, userId: string, authorizeSource: (accountId: string, projectId: string) => Promise<boolean>): Promise<{ ownGit: PreparedOwnGit } | { result: ProvisionResult }> {
  let source: OwnGitSource;
  try { source = parseOwnGitSource(value); } catch (error) { return { result: { status: 400, body: { error: (error as Error).message } } }; }
  const workspace = await resolveCanonicalWorkspace(source.source_workspace_id);
  const membership = workspace && await getAccountMembership(userId, workspace.accountId);
  if (!workspace?.projectId || !membership || !['owner', 'admin'].includes(membership.accountRole) || !(await authorizeSource(workspace.accountId, workspace.projectId))) {
    return { result: { status: 403, body: { error: 'Owner or admin of the source workspace required' } } };
  }
  if (workspace.lifecycle === 'closing') return { result: { status: 409, body: { error: SOURCE_CLOSING } } };
  try {
    const sourceRole = await accountRoleFor(workspace.accountId, userId);
    const credential = () => resolveGitHostingCredential({ projectId: sourceProjectId, accountId: workspace.accountId, provider: source.provider, connectionId: source.connection_id });
    const sourceProjectId = workspace.projectId;
    let token = await credential();
    // Selection is read-only here. Creation waits until runProvision has enforced quota and replay checks.
    const selected = source.repository ? await gitHostingRepository(source.provider, token, source.repository.clone_url) : null;
    if (selected && !selected.writable) return { result: { status: 403, body: { error: 'Selected repository must be writable' } } };
    let imported = selected ? await inspectOwnRepository(ownGitUpstream(source.provider, selected.clone_url, token), selected.default_branch) : false;
    const prepared: PreparedOwnGit = {
      provider: source.provider,
      delegationDenial: async (targetAccount, targetRole) => ownGitDelegationDenial(workspace.accountId, sourceRole ?? '', targetAccount, targetAccount && targetAccount !== workspace.accountId ? (await accountRoleFor(targetAccount, userId)) ?? '' : targetRole),
      async bind(write) {
        // Refresh outside the transaction: a failed bind must not roll back a rotated refresh token.
        token = await credential();
        await withDbTransaction(async () => {
          await lockOwnGitSource({ workspaceId: source.source_workspace_id, projectId: sourceProjectId, connectionId: source.connection_id });
          await write();
        });
      },
      imported,
      visibility: selected?.private === false ? 'public' : 'private',
      metadata: { hosting_connection_id: source.connection_id, hosting_project_id: workspace.projectId, hosting_account_id: workspace.accountId },
      backend: {
        id: source.provider,
        isConfigured: async () => true,
        async createRepo() {
          token = await credential();
          const repo = selected ?? (await gitHostingRepositories(source.provider, token, { create: source.create })).repository;
          if (!repo) throw new Error('Git host did not return the created repository');
          if (!selected) {
            imported = await inspectOwnRepository(ownGitUpstream(source.provider, repo.clone_url, token), repo.default_branch);
            prepared.imported = imported;
          }
          const parts = repo.full_name.split('/');
          return { provider: source.provider, upstreamUrl: repo.clone_url, externalRepoId: String(repo.id), repoOwner: parts.slice(0, -1).join('/'), repoName: repo.name, installationId: null, credentialRef: source.connection_id, defaultBranch: repo.default_branch, initialToken: token };
        },
        // Own repositories are never deleted on rollback, including a repository that predated this request.
        async deleteRepo() {},
        buildUpstream: (ref, credential) => ownGitUpstream(source.provider, ref.upstreamUrl, credential ?? token),
        async seedFiles(ref, _credential, files, opts) {
          token = await credential();
          await seedOwnRepository(ownGitUpstream(source.provider, ref.upstreamUrl, token), opts.branch, files);
        },
      },
    };
    return { ownGit: prepared };
  } catch { return { result: { status: 502, body: { error: 'Unable to validate the selected Git connection or repository' } } }; }
}
