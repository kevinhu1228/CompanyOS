// The workspace's project folder in its Files (`PROJECT_FOLDER_DIR`, `/Project`;
// Config Volume Plan P6.1): the files of its repository that are not config,
// copied in by the project folder import
// (projects/config-volume/project-folder-import.ts). Kortix owns its access,
// and nobody gains access through it: a session or a person reads it only
// when they may read those files today, and writes it only when they may land
// the same change on the default branch without a person today.
//
// - A session mounts it (one mount slot, right after its person's own folder)
//   while the flag `config_volume` resolves on and the import made the folder
//   (project metadata `project_folder`), at `sessionProjectFolderLevel`: the
//   lowest level of the session's live credentials (each provisioning mints one):
//     write: it may push its own branch, and its change lands on the default
//       branch without a person: it opens and merges its own change request
//       (its base is the default branch, and its actor and its agent grant
//       hold `project.gitops.push` and `project.gitops.merge`: the change
//       request create and merge routes), or the ref policy takes its push of
//       the default branch (git-proxy/ref-policy.ts);
//     read: the file routes serve its repository reads: it has repository
//       access, an active unrevoked unexpired token, a launcher still in the
//       account, and its token's actor holds `project.file.read`;
//     otherwise: no mount.
//   A session-bound credential reaches it through the Drive API at that same
//   level, never by its person's rights or the admin rule.
// - A person sees it through a grant computed per request, never stored:
//   `read` with `project.file.read`, `write` with `project.file.write` and
//   `project.gitops.push` (what `PUT /workspaces/:id/files/content` asks).
//   The admin rule (folders.ts) stops at the live folder.
// - While Kortix owns it (`projectFolderOwned`: made, or the flag on), no
//   grant names it: `PUT /drives/:id/access` refuses it and every path in it,
//   `GET` answers `grantable: false`, a move carries no stored grant into it,
//   and `/Project`, `/Project/Memory` and `/Project/Apps` are never deleted,
//   moved or renamed (their content follows the rules above).
//
// It does not need `shared_drives`: the folder mounts by path, not by grant.
// With the flag off, the mount plan reads the project row once, as it did for
// `shared_drives` alone, and a Drive route reads it only for a path in the folder.

import { type AgentGrant, accountTokens, projectSessions, readStoredAgentGrant } from '@kortix/db';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { PROJECT_ACTIONS } from '../iam/actions';
import { type Actor, actorForToken } from '../iam/actor';
import { agentMayPerform } from '../iam/agent-scope';
import { authorize } from '../iam/authorize';
import { accountMemberRow } from '../iam/membership-read';
import { db } from '../shared/db';
import { metadataMerge, projectsView, updateProjectRows } from '../workspaces/rows';
import { type FolderGrant, type FolderLevel, pathWithinFolder } from './folders';

export { PROJECT_FOLDER_DIR };

/** The project metadata key the import writes before its first file: Kortix made `/Project` and owns it. */
export const PROJECT_FOLDER_METADATA_KEY = 'project_folder';

/**
 * Record that the import made the project folder, before its first write:
 * `{ made_at, git_sha }` under {@link PROJECT_FOLDER_METADATA_KEY}, in one
 * statement that keeps every other key. A later import keeps the first record.
 */
export async function markProjectFolderMade(projectId: string, gitSha: string): Promise<void> {
  await updateProjectRows(and(eq(projectsView.projectId, projectId), sql`${projectsView.metadata} -> ${PROJECT_FOLDER_METADATA_KEY} is null`), {
    metadata: metadataMerge({ [PROJECT_FOLDER_METADATA_KEY]: { made_at: new Date().toISOString(), git_sha: gitSha } }),
  });
}

/**
 * Where the project folder sorts in a session's mount plan: after the
 * person's own folder (always first), before the folders granted to the
 * agent and the thread's folder (0) and the person's own grants (2).
 */
export const PROJECT_FOLDER_MOUNT_PRIORITY = -1;

/** The folders that hold the project folder together: never deleted, moved or renamed while Kortix owns it. */
export const PROJECT_FOLDER_STRUCTURE: readonly string[] = [
  PROJECT_FOLDER_DIR,
  `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`,
  `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}`,
];

/** The import made the folder: the metadata names when. */
export function projectFolderMade(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const value = (metadata as Record<string, unknown>)[PROJECT_FOLDER_METADATA_KEY];
  return !!value && typeof value === 'object' && typeof (value as Record<string, unknown>).made_at === 'string';
}

/** What a project's Files depend on in its row: the two flags, and whether Kortix made the project folder. */
export interface ProjectDriveState {
  /** `shared_drives` resolves on: folders mount through grants to the session's agent. */
  sharedDrives: boolean;
  /** `config_volume` resolves on. */
  configVolume: boolean;
  /** The import made `/Project` (it may be empty). */
  projectFolderMade: boolean;
}

/** The project folder is live: the flag resolves on and the import made it. */
export const projectFolderLive = (state: ProjectDriveState): boolean => state.configVolume && state.projectFolderMade;

/** Kortix owns the project folder's access: the import made it, or the flag is on (an import may make it any time). */
export const projectFolderOwned = (state: ProjectDriveState): boolean => state.projectFolderMade || state.configVolume;

/**
 * The project row's drive facts, in ONE statement: the same one
 * `projectFeatureFlagEnabled` runs for one flag, so a mount plan with the
 * flag off runs exactly the SQL it ran before the project folder existed.
 * Unknown project: everything off.
 */
export async function projectDriveState(projectId: string): Promise<ProjectDriveState> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return { sharedDrives: false, configVolume: false, projectFolderMade: false };
  return {
    sharedDrives: resolveFeatureFlag(row.metadata, 'shared_drives'),
    configVolume: resolveFeatureFlag(row.metadata, 'config_volume'),
    projectFolderMade: projectFolderMade(row.metadata),
  };
}

/**
 * `path` is in the project folder and Kortix owns it now. A path outside the
 * folder answers without a query; one in it reads the project row once.
 */
export async function projectFolderOwnsPath(projectId: string, path: string): Promise<boolean> {
  return pathWithinFolder(path, PROJECT_FOLDER_DIR) && projectFolderOwned(await projectDriveState(projectId));
}

/** The session row facts the level reads: who started it and how, and its stored repository access. */
export interface SessionFolderFacts {
  createdBy: string | null;
  origin: string;
  metadata: unknown;
}

/** One live token of the session: active and unrevoked, as the Git proxy reads a sandbox token's row, and unexpired. */
interface SessionToken {
  userId: string;
  tokenId: string;
  /** `readStoredAgentGrant` of the row: null is an ungoverned agent. */
  agentGrant: AgentGrant | null;
}

/**
 * Every credential that acts as the session today: each provisioning mints a
 * token and the older ones stay live until the session is deleted
 * (`revokeSessionConnectorTokens`), and the Git proxy authorizes a sandbox
 * key by whichever row it reads first. One token per credential: tokens with
 * the same person, service account and grant authorize alike. An expired
 * token counts for nothing (`validateAccountToken` refuses it), so it fails
 * closed although session tokens are minted without an expiry.
 */
async function activeSessionTokens(accountId: string, sessionId: string): Promise<SessionToken[]> {
  const rows = await db
    .select({ userId: accountTokens.userId, tokenId: accountTokens.tokenId, agentGrant: accountTokens.agentGrant, serviceAccountId: accountTokens.serviceAccountId })
    .from(accountTokens)
    .where(and(eq(accountTokens.sessionId, sessionId), or(isNull(accountTokens.expiresAt), gt(accountTokens.expiresAt, sql`now()`)), eq(accountTokens.accountId, accountId), eq(accountTokens.status, 'active'), isNull(accountTokens.revokedAt)));
  const credentials = new Map<string, SessionToken>();
  for (const row of rows) {
    const key = JSON.stringify([row.userId, row.serviceAccountId, row.agentGrant]);
    if (!credentials.has(key)) credentials.set(key, { userId: row.userId, tokenId: row.tokenId, agentGrant: readStoredAgentGrant(row.agentGrant) });
  }
  return [...credentials.values()];
}

/** A session a person started (`origin` `user`) keeps nothing once that person left the account. */
async function launcherStillInAccount(accountId: string, session: SessionFolderFacts): Promise<boolean> {
  if (session.origin !== 'user' || !session.createdBy) return true;
  return (await accountMemberRow(accountId, session.createdBy)).length > 0;
}

const allowed = async (actor: Actor, action: string, projectId: string) => (await authorize(actor, action, { type: 'project', id: projectId })).allowed;

/** Any commit id: the ref policy reads a push by its ref and whether it creates or deletes, never by its commits. */
const SOME_COMMIT = '1'.repeat(40);

type SessionRef = { accountId: string; projectId: string; sessionId: string };
/** A governed session's token: rule 1 needs a grant that is not null. */
type GrantedToken = SessionToken & { agentGrant: AgentGrant };
/** `baseRef`: the branch the session started from, which its change request targets. */
type SessionBranches = { branch: string; defaultBranch: string; baseRef: string };

/** The session's branch and base and the project's default branch, in one statement; null without a branch or a default branch. */
async function sessionBranches(input: SessionRef): Promise<SessionBranches | null> {
  const [row] = await db
    .select({ branch: projectSessions.branchName, baseRef: projectSessions.baseRef, defaultBranch: projectsView.defaultBranch })
    .from(projectSessions)
    .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
    .where(and(eq(projectSessions.sessionId, input.sessionId), eq(projectSessions.projectId, input.projectId), eq(projectSessions.accountId, input.accountId)))
    .limit(1);
  return row?.branch && row.defaultBranch ? { branch: row.branch, defaultBranch: row.defaultBranch, baseRef: row.baseRef } : null;
}

/**
 * Would the Git proxy take this session's push to its own branch today? Its
 * checks for a session token (`authorizeGitProxy`, projects/lib/git.ts): the
 * stored repository access and an active unrevoked token (the caller checked
 * both), a branch, and the token's actor holding `project.gitops.read`. The
 * ref policy takes a push to the session's own branch from any session.
 */
async function sessionMayPushOwnBranch(branches: { branch: string } | null, actor: Actor, projectId: string): Promise<boolean> {
  return !!branches?.branch && (await allowed(actor, PROJECT_ACTIONS.PROJECT_GITOPS_READ, projectId));
}

/**
 * The self-merge path: the session opens its change request, then merges it.
 * - Open (`POST /workspaces/:id/change-requests`): the request targets the
 *   session's base, which a session cannot retarget (`resolveChangeRequestBase`,
 *   `CR_BASE_NOT_SESSION_BASE`), so it lands on the default branch only from a
 *   session started there. The route asks the token's actor for
 *   `project.gitops.push`, and the agent grant apart (`assertAgentScope`):
 *   `authorize` gives a token that acts as a super-admin launcher every
 *   action, whatever its grant names.
 * - Merge (`POST …/change-requests/:crId/merge`): the route loads the project
 *   for `project.read`, asks the actor for `project.gitops.merge`, and refuses
 *   a session's own request unless its agent grant names that action
 *   (`refusesSelfMerge`, `CR_SELF_MERGE_REFUSED`).
 */
async function selfMergeLands(input: SessionRef, token: GrantedToken, actor: Actor, branches: SessionBranches): Promise<boolean> {
  // Loaded here: the projects surface must not load with the drive service.
  const { refusesSelfMerge, resolveChangeRequestBase } = await import('../projects/surface');
  const base = resolveChangeRequestBase({ requested: null, sessionBase: branches.baseRef, projectDefault: branches.defaultBranch, actorIsSession: true });
  if (!base.ok || base.baseRef !== branches.defaultBranch) return false;
  if (!agentMayPerform(token.agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH)) return false;
  if (!(await allowed(actor, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH, input.projectId))) return false;
  const hasExplicitMergeGrant = agentMayPerform(token.agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
  if (refusesSelfMerge({ actingSessionId: input.sessionId, originSessionId: input.sessionId, hasExplicitMergeGrant })) return false;
  return (await allowed(actor, PROJECT_ACTIONS.PROJECT_READ, input.projectId)) && (await allowed(actor, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, input.projectId));
}

/**
 * The direct path: the Git proxy takes the session's push of the default
 * branch. Every scope the ref policy names for it (`project.gitops.ref.any`
 * and each `MANIFEST_WRITE_ACTIONS`) is held (`denialsAfterScopes`), and a
 * governed agent holds every grant it could write (`sessionMayBypassGrantReview`).
 */
async function defaultBranchPushLands(input: SessionRef, branches: { branch: string; defaultBranch: string }, token: GrantedToken): Promise<boolean> {
  // Loaded here: the Git proxy does not load with the drive service.
  const [{ evaluateRefUpdates }, { denialsAfterScopes, sessionMayBypassGrantReview }] = await Promise.all([import('../git-proxy/ref-policy'), import('../git-proxy/ref-scopes')]);
  const principal = { kind: 'session' as const, sessionId: input.sessionId, branch: branches.branch, userId: token.userId, tokenId: token.tokenId };
  const caller = { agentGrant: token.agentGrant, ctx: {} };
  const project = { projectId: input.projectId, accountId: input.accountId };
  const push = { ref: `refs/heads/${branches.defaultBranch}`, oldSha: SOME_COMMIT, newSha: SOME_COMMIT };
  const standing = await denialsAfterScopes(caller, principal, project, evaluateRefUpdates(principal, { defaultBranch: branches.defaultBranch }, [push]));
  return standing.length === 0 && (await sessionMayBypassGrantReview(caller, principal, project));
}

/**
 * Rule 1: the session may push its own branch today, and its change lands on
 * the default branch without a person today: by a self-merge or by a push of
 * the default branch. Asked only for a grant that is not null: both paths
 * refuse a null grant (`refusesSelfMerge`, `principalHoldsRefScope`). No code
 * reads `change_request_automerge` on this base, so the auto-merge of a
 * change request is no path yet.
 */
async function sessionWritesDefaultBranch(input: SessionRef, token: GrantedToken, actor: Actor, branches: SessionBranches | null): Promise<boolean> {
  if (!branches || !(await sessionMayPushOwnBranch(branches, actor, input.projectId))) return false;
  return (await selfMergeLands(input, token, actor, branches)) || (await defaultBranchPushLands(input, branches, token));
}

/** Rules 1 and 2 for one credential of the session; null is rule 3. */
async function credentialLevel(input: SessionRef, token: SessionToken, branches: () => Promise<SessionBranches | null>): Promise<'write' | 'read' | null> {
  const actor = await actorForToken(token.userId, input.accountId, token.tokenId);
  const { agentGrant } = token;
  // Rule 1: write.
  if (agentGrant && (await sessionWritesDefaultBranch(input, { ...token, agentGrant }, actor, await branches()))) return 'write';
  // Rule 2: read, by the file routes' live check.
  return (await allowed(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, input.projectId)) ? 'read' : null;
}

/**
 * The level a session mounts the project folder at, or null: not mounted
 * (the module comment holds the rule). Every credential that acts as the
 * session must reach it, so the lowest one decides: a colleague's token never
 * lifts another's, and the Git proxy takes the push whichever token it reads.
 * The caller checked {@link projectFolderLive}. `session.metadata` holds the
 * stored repository access, decided by the rule of
 * projects/lib/session-repository-access.ts and decided again at that rule's
 * points (a refusing gate, a config-release request, a new box), each of which
 * re-plans the box (`followRepositoryAccess`). Rule 1 reads each token's
 * stored agent grant: every rewrite of it re-plans the box the same way, and
 * the prompt or gateway call that rewrote it waits
 * (projects/lib/session-token-grant.ts `remintSessionAgentGrant`). So does a
 * turn that hands the tokens to another person (projects/lib/on-behalf-of.ts
 * `bindSessionTurnIdentity`). A change that can only lower the level (an IAM
 * record, a token that joins the session, the workspace's shape) re-plans the
 * boxes it reaches with `followAccessChange`. A move of the project's default
 * branch queues the boxes that hold the folder writable for the drive worker
 * (drives/service.ts `queueProjectFolderRecheck`). One pass at a time changes
 * a box (the box's mount lease, drives/service.ts).
 */
export async function sessionProjectFolderLevel(input: {
  accountId: string;
  projectId: string;
  sessionId: string;
  session: SessionFolderFacts;
}): Promise<FolderLevel | null> {
  // Loaded here: the projects surface must not load with the drive service.
  const { repositoryAccessFromSessionMetadata } = await import('../projects/surface');
  if (!repositoryAccessFromSessionMetadata(input.session.metadata)) return null;
  const [tokens, launcherIn] = await Promise.all([activeSessionTokens(input.accountId, input.sessionId), launcherStillInAccount(input.accountId, input.session)]);
  if (!tokens.length || !launcherIn) return null;
  let branches: Promise<SessionBranches | null> | undefined;
  const branchesOnce = () => (branches ??= sessionBranches(input));
  const levels = await Promise.all(tokens.map((token) => credentialLevel(input, token, branchesOnce)));
  if (levels.includes(null)) return null;
  return levels.includes('read') ? 'read' : 'write';
}

/** The project actions a person's project folder grant follows (`PUT files/content` asks the last two). */
export type ProjectFolderRight = typeof PROJECT_ACTIONS.PROJECT_FILE_READ | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE | typeof PROJECT_ACTIONS.PROJECT_GITOPS_PUSH;

/** A person's level on the project folder: `write` with file write and git push, `read` with file read, else none. */
export async function personProjectFolderLevel(may: (action: ProjectFolderRight) => Promise<boolean>): Promise<FolderLevel | null> {
  const [read, write, push] = await Promise.all([
    may(PROJECT_ACTIONS.PROJECT_FILE_READ),
    may(PROJECT_ACTIONS.PROJECT_FILE_WRITE),
    may(PROJECT_ACTIONS.PROJECT_GITOPS_PUSH),
  ]);
  if (write && push) return 'write';
  return read ? 'read' : null;
}

/** The grant Kortix computes for one request and never stores (the Spaces pattern of `driveSubjectFor`). */
export function projectFolderGrant(userId: string, level: FolderLevel): FolderGrant {
  return { path: PROJECT_FOLDER_DIR, level, principalType: 'user', principalId: userId, source: 'system' };
}
