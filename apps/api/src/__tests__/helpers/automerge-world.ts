/**
 * One synthetic workspace for the auto-merge suites: a local bare git upstream
 * with a kortix.yaml, three people, and session credentials minted by the
 * production mint (`mintSessionToken`), so the tokens carry exactly the grant,
 * service account and on-behalf-of a real session carries.
 *
 * Agents in kortix.yaml:
 *   - `builder` holds project.config.automerge (and push, agent.write);
 *   - `reviewer` holds push only.
 * People:
 *   - OWNER: the account owner;
 *   - MANAGER: the built-in Manager role (holds project.config.automerge);
 *   - EDITOR: a custom role, the Manager's actions minus project.config.automerge.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { accountMembers, accountTokens, changeRequests, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { app } from '../../index';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { tokenCredential, type Credential } from '../../iam/actor';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { createAccountToken } from '../../repositories/account-tokens';
import { mintSessionToken } from '../../platform/services/session-sandbox';
import { withProjectGitAuth } from '../../projects/lib/git';
import { loadProjectRow } from '../../projects/lib/project-access';
import { recordSessionBranchMove } from '../../projects/lib/session-foreign-push';
import { db } from '../../shared/db';
import { insertIntoView } from './compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './local-git-upstream';
import { removeSeeded, seedProject, type SeededProject } from './integration-fixtures';

export const MANIFEST = [
  'default_agent: builder',
  'agents:',
  '  builder:',
  '    kortix_permissions: [project.gitops.push, project.config.automerge, project.agent.write]',
  '  reviewer:',
  '    kortix_permissions: [project.gitops.push]',
  '',
].join('\n');

/** Synthetic, assembled at runtime: no literal a secret scanner flags. */
export const FAKE_GITHUB_TOKEN = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');

export interface MintedSession {
  sessionId: string;
  branch: string;
  secret: string;
  tokenId: string;
  credential: Credential;
}

export interface AutomergeWorld {
  project: SeededProject;
  upstream: LocalGitUpstream;
  OWNER: string;
  MANAGER: string;
  EDITOR: string;
  /** Turns the project flag `change_request_automerge` on or off. */
  setFlag(on: boolean): Promise<void>;
  /**
   * A session of `agent`, started by `launcher`, minted by the production mint.
   * Its branch is `session-<8 hex>`, or its session id with `branchIsSessionId`
   * (as in production: the file routes let a session write only that ref).
   */
  session(agent: string, launcher: string, opts?: { branchIsSessionId?: boolean }): Promise<MintedSession>;
  /** A personal token of `userId`, bound to the workspace, outside any session. */
  personToken(userId: string): Promise<string>;
  /**
   * Commit `files` on top of `from` (default `main`) and push it to `branch`;
   * `force` replaces the branch. Returns the new tip. On a branch of a session
   * of this world, it is that session's own push through Kortix: with the flag
   * on, the tip is recorded on the session by the production record
   * (`recordSessionBranchMove`), as the git proxy records an accepted push.
   */
  pushBranch(branch: string, files: Record<string, string>, from?: string, force?: boolean): Promise<string>;
  /** The same commit and push, straight to the provider: nothing is recorded on any session. */
  providerPush(branch: string, files: Record<string, string>, from?: string, force?: boolean): string;
  /** The tip of `ref` in the upstream. */
  tip(ref: string): string;
  /** A file's content on `main`, or null. */
  fileOnMain(path: string): string | null;
  post(path: string, token: string, body: unknown): Response | Promise<Response>;
  put(path: string, token: string, body: unknown): Response | Promise<Response>;
  /** GET `path` as `token`; the parsed JSON body. */
  get(path: string, token: string): Promise<unknown>;
  /** The stored row of change request `number`. */
  row(number: number): Promise<typeof changeRequests.$inferSelect>;
  remove(): Promise<void>;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

export async function createAutomergeWorld(label: string): Promise<AutomergeWorld> {
  const upstream = createLocalGitUpstream(label, { 'kortix.yaml': MANIFEST });
  const project = await seedProject(label);
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, project.project_id));
  const OWNER = crypto.randomUUID();
  const MANAGER = crypto.randomUUID();
  const EDITOR = crypto.randomUUID();
  const users = [OWNER, MANAGER, EDITOR];
  // Real users: a session token names the person it acts for (on_behalf_of_user_id).
  for (const id of users) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${id}::uuid, ${`automerge-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: project.account_id, accountRole: 'owner' },
    { userId: MANAGER, accountId: project.account_id, accountRole: 'member', isSuperAdmin: false },
    { userId: EDITOR, accountId: project.account_id, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: project.account_id, projectId: project.project_id, userId: MANAGER, projectRole: 'manager' },
  ]);
  // EDITOR: a custom role with every Manager action except project.config.automerge.
  const editorRole = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${editorRole}, ${project.account_id}, ${`editor-${editorRole.slice(0, 8)}`}, 'Editor without auto-merge', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${editorRole}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action <> 'project.config.automerge'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${project.account_id}, 'user', ${EDITOR}, ${editorRole}, 'project', ${project.project_id})`);
  clearAuthorizeCaches();

  const sessions: string[] = [];
  /** branch → the session of this world it belongs to. */
  const branchOwners = new Map<string, string>();
  const workDirs: string[] = [];

  /** Commit `files` on `from` in a fresh clone and push to `branch` directly. The branch tip before, or null, and after. */
  function commitAndPush(branch: string, files: Record<string, string>, from: string, force: boolean): { before: string | null; after: string } {
    let before: string | null = null;
    try {
      before = git(upstream.repoUrl, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).trim() || null;
    } catch {
      before = null;
    }
    const work = mkdtempSync(join(tmpdir(), 'kortix-automerge-work-'));
    workDirs.push(work);
    git(work, 'clone', '-q', upstream.repoUrl, '.');
    git(work, 'checkout', '-q', '-B', branch, `origin/${from}`);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', `change on ${branch}`);
    git(work, 'push', '-q', ...(force ? ['--force'] : []), 'origin', `HEAD:refs/heads/${branch}`);
    return { before, after: git(work, 'rev-parse', 'HEAD').trim() };
  }

  const world: AutomergeWorld = {
    project,
    upstream,
    OWNER,
    MANAGER,
    EDITOR,
    async setFlag(on) {
      await db
        .update(projects)
        .set({ metadata: sql`coalesce(${projects.metadata}, '{}'::jsonb) || ${JSON.stringify({ experimental: { change_request_automerge: on } })}::jsonb` })
        .where(eq(projects.projectId, project.project_id));
    },
    async session(agent, launcher, opts) {
      const sessionId = crypto.randomUUID();
      const branch = opts?.branchIsSessionId ? sessionId : `session-${sessionId.slice(0, 8)}`;
      branchOwners.set(branch, sessionId);
      await db.insert(projectSessions).values({
        sessionId,
        accountId: project.account_id,
        projectId: project.project_id,
        branchName: branch,
        agentName: agent,
        createdBy: launcher,
      });
      // A session token holds only while its sandbox does.
      await db.insert(sessionSandboxes).values({
        sandboxId: sessionId,
        sessionId,
        accountId: project.account_id,
        projectId: project.project_id,
        status: 'active',
        externalId: `automerge-${sessionId.slice(0, 8)}`,
      });
      sessions.push(sessionId);
      const row = (await loadProjectRow(project.project_id))!;
      const secret = await mintSessionToken({
        accountId: project.account_id,
        userId: launcher,
        projectId: project.project_id,
        sandboxId: sessionId,
        agentName: agent,
        gitProject: await withProjectGitAuth(row),
      });
      const [token] = await db
        .select({ tokenId: accountTokens.tokenId })
        .from(accountTokens)
        .where(eq(accountTokens.sessionId, sessionId));
      const credential = await tokenCredential(token!.tokenId, project.account_id, sessionId);
      return { sessionId, branch, secret, tokenId: token!.tokenId, credential };
    },
    async personToken(userId) {
      return (await createAccountToken({ accountId: project.account_id, userId, projectId: project.project_id, name: 'automerge-person' })).secretKey;
    },
    async pushBranch(branch, files, from = 'main', force = false) {
      const { before, after } = commitAndPush(branch, files, from, force);
      const owner = branchOwners.get(branch);
      const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, project.project_id));
      if (owner && resolveFeatureFlag(row?.metadata ?? null, 'change_request_automerge')) {
        await recordSessionBranchMove({ projectId: project.project_id, sessionId: owner, branch, oldSha: before ?? '0'.repeat(40), newSha: after });
      }
      return after;
    },
    providerPush(branch, files, from = 'main', force = false) {
      return commitAndPush(branch, files, from, force).after;
    },
    tip(ref) {
      return git(upstream.repoUrl, 'rev-parse', ref).trim();
    },
    fileOnMain(path) {
      try {
        return git(upstream.repoUrl, 'show', `main:${path}`);
      } catch {
        return null;
      }
    },
    post: (path, token, body) =>
      app.request(path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    put: (path, token, body) =>
      app.request(path, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    async get(path, token) {
      const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
      return res.json();
    },
    async row(number) {
      const [found] = await db
        .select()
        .from(changeRequests)
        .where(and(eq(changeRequests.projectId, project.project_id), eq(changeRequests.number, number)));
      return found!;
    },
    async remove() {
      await db.delete(accountTokens).where(eq(accountTokens.projectId, project.project_id));
      await db.delete(changeRequests).where(eq(changeRequests.projectId, project.project_id));
      if (sessions.length > 0) {
        // The sandbox identity guard allows the delete once the session is deleted.
        await db.update(projectSessions).set({ metadata: { deletedAt: 'cleanup' } }).where(inArray(projectSessions.sessionId, sessions));
        await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, sessions));
        await db.delete(projectSessions).where(inArray(projectSessions.sessionId, sessions));
      }
      await db.execute(sql`delete from kortix.role_assignments where account_id = ${project.account_id}`);
      await db.execute(sql`delete from kortix.role_permissions where role_id = ${editorRole}`);
      await db.execute(sql`delete from kortix.roles where role_id = ${editorRole}`);
      // A merge leaves background writes on the project's rows (connector_sync_fences);
      // the delete's cascade can deadlock with one (40P01, release suite
      // 2026-12-04). Postgres aborts one side, so a retry waits on the lock instead.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await removeSeeded([project]);
          break;
        } catch (error) {
          const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
          if (code !== '40P01' || attempt >= 3) throw error;
        }
      }
      for (const id of users) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
      upstream.remove();
      for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
    },
  };
  return world;
}
