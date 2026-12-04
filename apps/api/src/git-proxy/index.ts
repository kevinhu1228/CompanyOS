/**
 * Kortix git smart-HTTP reverse proxy.
 *
 * The UNIVERSAL client-facing git origin for every git-backed project. Clients
 * (sandbox daemon, `kortix` CLI, the user's git) clone/push
 *   https://<KORTIX_URL>/v1/git/<projectId>.git
 * authenticating with a Kortix token (sandbox token / account API key / CLI
 * PAT) — never a real host credential. The API authenticates the token,
 * resolves the project's backend, and streams the git protocol to the real
 * upstream (GitHub managed org / a user's own GitHub repo / …)
 * using a short-lived host credential minted server-side.
 *
 * Only the three git smart-HTTP endpoints are proxied:
 *   GET  /info/refs?service=git-upload-pack|git-receive-pack   (ref discovery)
 *   POST /git-upload-pack                                       (clone / fetch)
 *   POST /git-receive-pack                                      (push)
 *
 * Scope: `git-receive-pack` ⇒ write; `git-upload-pack` ⇒ read.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { MiddlewareHandler, Context } from 'hono';
import {
  authorizeGitProxy,
  resolveProjectUpstream,
  RETRYABLE_GIT_AUTH_REASONS,
  type GitProxyAuth,
} from '../projects';
import type { GitScope, UpstreamGit } from '../projects/git-backends';
import type { ProjectRow } from '../projects/lib/serializers';
import type { AppEnv } from '../types';
import { deriveRequestContext } from '../middleware/iam-request-context';
import { getAgentGrant } from '../middleware/agent-scope';
import {
  MAX_COMMAND_SECTION_BYTES,
  acceptedRefsOf,
  encodeReportStatus,
  isDelete,
  parseReceivePackCommands,
  wantsSideband,
  type RefUpdate,
} from './receive-pack';
import { evaluateRefUpdates, principalLabel } from './ref-policy';
import { isRepositoryDisconnectedError } from '../shared/repository-health';
import { joinChunks } from '../shared/join-chunks';
import { annotateGitTransfer, bindGitProxyPrincipal, gitAuditOutcome, gitPushRefSummary } from './audit';
import { denialsAfterScopes, sessionMayBypassGrantReview } from './ref-scopes';
import {
  FORWARD_REQUEST_HEADERS,
  STRIP_RESPONSE_HEADERS,
  extractToken,
  isValidGitProxyProjectId,
  normalizeProjectId,
  scopeForService,
} from './parse';
import { fetchUpstreamBuffered } from './upstream';
import { withProjectGitWrite, GitMigrationBusyError } from '../projects/surface';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { eq } from 'drizzle-orm';
import { auth, makeOpenApiApp } from '../openapi';
import { loadGitProject } from '../projects/lib/git';
import { beforeAnswerEnds } from './answer-end';
import { resolveFeatureFlag } from '../feature-flags/registry';
import {
  MAX_CHECKED_PUSH_BYTES,
  autoMergeAfterPush,
  markForeignSessionBranchPush,
  recordSessionBranchMove,
  pushedChangedPaths,
  pushedManifestRefusal,
  pushedManifestSyntaxError,
  refusedServedConfigPaths,
  volumeServedWriteRule,
} from '../projects/surface';
import { refreshMirror, runGit } from '../projects/git/mirror';
import { logger } from '../lib/logger';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config';
import {
  buildProjectSnapshotDescriptor,
  queueProjectSnapshotForRef,
  readReadyProjectSnapshot,
  verifyReadyProjectSnapshotObjectsInBackground,
} from './project-snapshot';
import { projectSnapshotStorageConfigured } from './project-snapshot-store';

export const gitProxyApp = makeOpenApiApp<AppEnv>();

/**
 * The git smart-HTTP protocol streams raw binary pack data (pkt-line framed),
 * authenticates via a custom Basic/Bearer credential helper, and returns
 * `application/x-git-*` bodies — none of which map to JSON schemas. These routes
 * are registered purely for OpenAPI VISIBILITY: paths, methods, and generic
 * responses. We deliberately do NOT attach request/response validation
 * (no `c.req.valid`) so the raw transport and auth flow are untouched.
 */
const gitResponses = {
  200: { description: 'git smart-HTTP response (raw application/x-git-* body)' },
  401: {
    description: 'Authentication required / credential helper re-challenge',
    headers: { 'WWW-Authenticate': { schema: { type: 'string' } } },
  },
  403: { description: 'Token not authorized for the requested scope' },
  404: { description: 'Project not found' },
  502: { description: 'No upstream configured / upstream unreachable' },
} as const;

/** Loose path-param doc; handlers keep their own raw param reads + `.git` stripping. */
const projectParam = z.object({
  project: z.string().openapi({
    param: { name: 'project', in: 'path' },
    description: 'Project id, optionally suffixed with `.git`',
    example: 'abc123.git',
  }),
});

/** Ask git to (re)authenticate via the credential helper. */
function unauthorized(c: Context<AppEnv>, message: string) {
  c.header('WWW-Authenticate', 'Basic realm="Kortix Git"');
  return c.text(message, 401);
}

function validProjectIdOrResponse(c: Context<AppEnv>, raw: string): string | Response {
  const projectId = normalizeProjectId(raw);
  if (!isValidGitProxyProjectId(raw)) {
    return c.text('invalid project identifier', 400);
  }
  return projectId;
}

async function authorize(c: Context<AppEnv>, projectId: string, scope: GitScope): Promise<GitProxyAuth> {
  const token = extractToken(c.req.header('authorization'));
  if (!token) return { ok: false, status: 401, message: 'authentication required' };
  // Pass the request context so IP-allowlist / require-MFA policy conditions
  // evaluate on the per-project capability path the same way they do on every
  // other project route.
  const auth = await authorizeGitProxy(token, projectId, scope, deriveRequestContext(c));
  // Attribute this request's audit row. Here, not in a handler: every git
  // route goes through this authenticator, so ref discovery is attributed as
  // well as the transfers. A refusal inside authorizeGitProxy binds whatever
  // it proved before refusing.
  if (auth.ok) bindGitProxyPrincipal(auth.principal, auth.project);
  return auth;
}

/**
 * Stream a git smart-HTTP request through to the project's real upstream.
 * `suffix` is the fixed git path appended to the upstream repo URL
 * (`/info/refs`, `/git-upload-pack`, `/git-receive-pack`).
 */

/**
 * One clone is 2–3 git requests inside a few seconds (`info/refs`, then
 * `upload-pack`, sometimes a second fetch). Each used to re-resolve the
 * project's git connection + host credential from the DB — measured 2026-08-27
 * on dev as the bulk of a ~1 s per-request tax (API in us-west-2, DB in
 * us-east-2). The upstream is stable for far longer than a clone, so memoize it
 * briefly per (project, scope). Positive results only; the credential inside is
 * either the static managed PAT or a ≥1 h installation token.
 */
const UPSTREAM_MEMO_TTL_MS = 30_000;
const upstreamMemo = new Map<string, { value: UpstreamGit; expiresAt: number }>();
async function resolveProjectUpstreamMemo(
  project: ProjectRow,
  scope: GitScope,
): Promise<UpstreamGit | null> {
  const generation = (project.metadata as Record<string, unknown> | null)?.repository_generation ?? '';
  const key = `${project.projectId}|${scope}|${project.repoUrl}|${generation}`;
  const now = Date.now();
  const hit = upstreamMemo.get(key);
  if (hit && hit.expiresAt > now) return hit.value;
  const value = await resolveProjectUpstream(project, scope);
  // Never memoize an upstream with no credential. The comment above assumes the
  // credential inside is a managed PAT or a ≥1 h installation token; a failed
  // mint breaks that assumption, and caching it turned ONE transient failure
  // into 30 s of failures for every caller of the project.
  if (value?.url && !value.credentialUnavailable) {
    upstreamMemo.set(key, { value, expiresAt: now + UPSTREAM_MEMO_TTL_MS });
  }
  if (upstreamMemo.size > 5_000) {
    for (const [k, v] of upstreamMemo) if (v.expiresAt <= now) upstreamMemo.delete(k);
  }
  return value;
}
export function __resetGitProxyMemosForTests(): void {
  upstreamMemo.clear();
}

async function forward(c: Context<AppEnv>, projectId: string, scope: GitScope, suffix: string): Promise<Response> {
  const auth = await authorize(c, projectId, scope);
  if (!auth.ok) {
    if (auth.status === 401) return unauthorized(c, auth.message);
    return new Response(auth.message, {
      status: auth.status,
      headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
    });
  }
  return forwardAuthorized(c, auth, scope, suffix, c.req.raw.body);
}

/**
 * Stream an ALREADY-AUTHORIZED git request to the upstream.
 *
 * Split out of `forward` so the push route can sit between authorization and
 * transmission: it reads the ref commands off the head of the body, applies the
 * ref policy, and either refuses (without opening an upstream connection at
 * all) or hands the reconstructed body back here untouched.
 */
async function forwardAuthorized(
  c: Context<AppEnv>,
  auth: Extract<GitProxyAuth, { ok: true }>,
  scope: GitScope,
  suffix: string,
  body: ReadableStream<Uint8Array> | null,
  /** The ref updates of a receive-pack, read by `gateReceivePack`. */
  pushedRefs: readonly RefUpdate[] = [],
  /** The client asked for a sideband-framed receive-pack answer. */
  sideband = false,
): Promise<Response> {
  const projectId = auth.project.projectId;
  if (suffix === '/git-receive-pack') {
    const blocked = await pushBlockedByMigration(auth);
    if (blocked) return c.text(blocked, 409);
  }
  let upstream: UpstreamGit | null;
  try {
    upstream = await resolveProjectUpstreamMemo(auth.project, scope);
  } catch (err) {
    // git prints a text/plain error body as `remote: <line>` above its own
    // `fatal:` line, so the cause and the fix reach the terminal and the agent.
    if (isRepositoryDisconnectedError(err)) {
      return c.text(`${err.message}\n`, 409, { 'X-Kortix-Error-Code': err.code });
    }
    throw err;
  }
  if (!upstream || !upstream.url) {
    return c.text('No git upstream is configured for this project', 502);
  }
  // Fail CLOSED. Forwarding a private repository's request without a credential
  // makes the provider answer `404 Repository not found.`, which git surfaces
  // as `fatal: repository '<proxy url>' not found` — a transient mint failure
  // wearing the face of a deleted repository.
  if (upstream.credentialUnavailable) {
    const retry = RETRYABLE_GIT_AUTH_REASONS.has(upstream.credentialUnavailable);
    if (retry) c.header('Retry-After', '2');
    return c.json(
      {
        error: 'git_credential_unavailable',
        reason: upstream.credentialUnavailable,
        retry,
      },
      503,
    );
  }

  const search = new URL(c.req.url).search; // includes leading '?' or ''
  const base = upstream.url.replace(/\/$/, '');
  const target = `${base}${suffix}${search}`;

  const headers: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = c.req.header(name);
    if (value) headers[name] = value;
  }
  Object.assign(headers, upstream.headers);

  const method = c.req.method;
  // Idempotent ref discovery (GET /info/refs) → buffer + bounded retry, so a
  // transient upstream socket-close is caught here instead of escaping Bun's
  // fetch streamer to the global uncaught handler (Better Stack `df7a31d4…`).
  // Pack streams (POST upload/receive-pack) stay streamed: large / non-idempotent.
  const isIdempotentGet = method === 'GET' || method === 'HEAD';
  let res: Response;
  try {
    if (isIdempotentGet) {
      res = await fetchUpstreamBuffered(target, {
        method,
        headers,
        redirect: 'manual',
        // @ts-ignore — Bun extension: don't decompress the git smart-HTTP body.
        decompress: false,
      });
    } else {
      res = await fetch(target, {
        method,
        headers,
        body,
        redirect: 'manual',
        // A push never shares its upstream connection. An upstream may answer a
        // push before reading the whole body (a rejection, a size limit); Bun
        // then pools the socket while the body is still in flight, and the next
        // request to that host, from any project, fails to parse (a bare 400,
        // seen on the local-git fixture as GH-17 / AGP-10 flakes). A push costs
        // one new connection; fetch (upload-pack) keeps reusing them.
        keepalive: suffix !== '/git-receive-pack',
        // @ts-ignore — Bun extensions: stream the request body, don't decompress.
        duplex: 'half',
        decompress: false,
      });
    }
  } catch (err) {
    console.warn(`[git-proxy] upstream fetch failed for ${projectId}:`, err);
    return c.text('git upstream unreachable', 502);
  }

  if (suffix === '/git-receive-pack' && res.ok) {
    // A migration may have committed while this push was in flight: the push
    // then landed only on the retained source. Report it as failed, so the
    // client pushes again to the new remote. The receive-pack answer is small.
    const answer = await res.arrayBuffer();
    const blocked = await pushBlockedByMigration(auth);
    if (blocked) return c.text(blocked, 409);
    res = new Response(answer, { status: res.status, headers: res.headers });
  }

  const respHeaders = new Headers();
  res.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) respHeaders.set(key, value);
  });

  // Build-on-push warming: a successful push (git-receive-pack) to the managed
  // git may have advanced the project's default-branch tip. Kick the
  // fire-and-forget warms that make the FIRST session on the new commit fast
  // (the manifest tripwire and the project snapshot enqueue) instead of cold ("starting agent…"). None of them blocks or
  // fails the push, and each is idempotent, so a push that did not move the tip
  // costs nothing. Session-start remains the on-demand fallback for projects
  // that never push.
  const pushAnswered = suffix === '/git-receive-pack' && res.status >= 200 && res.status < 300;
  if (pushAnswered) {
    notifyPushedBranches(projectId, pushedRefs);
    void (async () => {
      try {
        const gitProject = await loadGitProject({ row: auth.project });
        // MANIFEST TRIPWIRE. A project always has a manifest
        // (../projects/managed-repo-seed.ts). Provisioning now guarantees one
        // at birth and `kortix ship` refuses to push without one, but a plain
        // `git push` straight at this proxy can still land a default branch
        // with no kortix.yaml — which produces a project that runs its
        // built-in agents only. That used to be discovered as an unexplained
        // session-start failure, long after the push.
        //
        // This cannot REJECT the push: the proxy streams the pack straight to
        // the upstream and only runs here on a 2xx, so the commit has already
        // landed on GitHub. Blocking it pre-commit means staging the (thin)
        // pack through the mirror first — tracked separately. Until then, name
        // it at the moment it happens instead of letting it surface as a
        // mystery two steps downstream.
        //
        // The mirror is already refreshed by this block, so this is one
        // pathspec-scoped ls-tree.
        void (async () => {
          try {
            const repoPath = await refreshMirror(gitProject);
            await warnMissingManifestAfterPush(projectId, gitProject.defaultBranch, repoPath);
          } catch (err) {
            console.warn(
              `[git-proxy] manifest tripwire skipped for ${projectId}:`,
              err instanceof Error ? err.message : err,
            );
          }
        })();

        // A push that moved the default branch applies its kortix.yaml now
        // (triggers, connector policies, connectors) instead of at the
        // periodic sweep, like a UI edit or a change-request merge does.
        if (movesDefaultBranch(pushedRefs, gitProject.defaultBranch)) {
          void Promise.all([import('../connectors/push-sync'), import('../connectors/sync')]).then(
            ([{ syncConfigAfterPush }, { syncProjectConnectors }]) =>
              syncConfigAfterPush(projectId, {
                refresh: () => refreshMirror(gitProject),
                sync: () => syncProjectConnectors(projectId, auth.project.accountId),
              }),
          );
        }

        // Queue the project snapshot archive for the new default-branch tip so
        // the next fresh session boots from S3 instead of a clone. Idempotent
        // per (project, sha); the mirror refresh is shared with the hint above.
        if (projectSnapshotStorageConfigured()) {
          void queueProjectSnapshotForRef(gitProject, gitProject.defaultBranch).catch((err) => {
            console.warn(
              `[git-proxy] project snapshot enqueue skipped for ${projectId}:`,
              err instanceof Error ? err.message : err,
            );
          });
        }
      } catch (err) {
        console.warn(
          `[git-proxy] warm prebake-on-push skipped for ${projectId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    })();
  }

  // A session's push to its own branch, in a project with the flag on: the
  // answer's per-ref result says whether the upstream took it (a 2xx status
  // comes before it, and a refused ref still answers 200). The accepted new
  // tip is recorded on the session before the client gets the answer's last
  // bytes, then auto-merge runs for it. The bytes are the upstream's; every
  // other answer passes through untouched.
  const ownRef = auth.principal.kind === 'session' ? `refs/heads/${auth.principal.branch}` : null;
  const ownUpdate = ownRef ? pushedRefs.find((u) => u.ref === ownRef) : undefined;
  if (pushAnswered && ownUpdate && resolveFeatureFlag(auth.project.metadata, 'change_request_automerge')) {
    return new Response(beforeAnswerEnds(res.body, (answer) => recordOwnBranchPush(auth, ownUpdate, answer, sideband)), {
      status: res.status,
      headers: respHeaders,
    });
  }
  return new Response(res.body, { status: res.status, headers: respHeaders });
}

/**
 * Why a push must not go ahead or report success: a Git migration holds the
 * exclusive lock while it copies, or moved the repository after `auth` was
 * read. The lock covers only this check, so a push never pins a DB connection.
 */
async function pushBlockedByMigration(auth: Extract<GitProxyAuth, { ok: true }>): Promise<string | null> {
  const projectId = auth.project.projectId;
  try {
    const moved = await withProjectGitWrite(projectId, async () => {
      const [current] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
      return !current || current.repoUrl !== auth.project.repoUrl ||
        current.metadata?.repository_generation !== auth.project.metadata?.repository_generation;
    });
    return moved ? 'Project repository changed; push again' : null;
  } catch (error) {
    if (error instanceof GitMigrationBusyError) return error.message;
    throw error;
  }
}

/**
 * The upstream answered a session's push to its own branch (flag on). When
 * the answer reports the ref `ok`, the new tip is recorded on the session
 * (`recordSessionBranchMove`: an old commit that is not the recorded tip
 * marks the branch foreign too), and auto-merge starts for it. A refused or
 * unreadable answer records and starts nothing. A record write that fails
 * starts nothing either: the recorded tip is then not the branch tip, so
 * every later check holds for a person.
 */
async function recordOwnBranchPush(
  auth: Extract<GitProxyAuth, { ok: true }>,
  update: RefUpdate,
  answer: Uint8Array | null,
  sideband: boolean,
): Promise<void> {
  const principal = auth.principal;
  if (principal.kind !== 'session' || !answer || !acceptedRefsOf(answer, { sideband })?.has(update.ref)) return;
  try {
    const { recorded } = await recordSessionBranchMove({
      projectId: auth.project.projectId,
      sessionId: principal.sessionId,
      branch: principal.branch,
      oldSha: update.oldSha,
      newSha: update.newSha,
    });
    if (!recorded) return;
  } catch (error) {
    logger.warn('[git-proxy] could not record a session push on the session; its requests hold for a person', {
      projectId: auth.project.projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return;
  }
  autoMergePushedChangeRequests(auth, [update]);
}

/**
 * MANIFEST TRIPWIRE, one pathspec-scoped ls-tree on the refreshed mirror: log
 * when the pushed default branch carries no kortix.yaml. The state is an
 * expected, tolerated project configuration — the push itself succeeded (2xx)
 * and the project runs its built-in agents, typed downstream as `agent_not_found`
 * — so it logs at WARN, never at ERROR: an error-level line classifies as a prod
 * API error pattern and pages the error sweep on every plain push of a
 * manifest-less repo (KRTX-4605). Git failures propagate to the caller's
 * "tripwire skipped" catch.
 */
export async function warnMissingManifestAfterPush(
  projectId: string,
  defaultBranch: string,
  repoPath: string,
): Promise<void> {
  const listed = await runGit(
    ['ls-tree', defaultBranch, '--', 'kortix.yaml', 'kortix.yml'],
    repoPath,
  );
  if (listed.stdout.trim()) return;
  console.warn(
    `[git-proxy] MANIFEST MISSING after push to ${projectId}: ` +
      `${defaultBranch} has no kortix.yaml. This project runs ` +
      `its built-in agents only.`,
  );
}

/** The push created or moved `refs/heads/<defaultBranch>` (a deletion does not count). */
export function movesDefaultBranch(updates: readonly RefUpdate[], defaultBranch: string): boolean {
  return updates.some((u) => u.ref === `refs/heads/${defaultBranch}` && !/^0+$/.test(u.newSha));
}

/**
 * Convergence trigger for a push through this proxy (spec, "Convergence
 * triggers"). `notifyPushedRefs` filters the refs and rate-limits. Dynamic
 * import: `projects/lib` is a heavy graph this module does not load eagerly.
 */
/**
 * The upstream took a session's push to its own branch and the new tip is
 * recorded: an open change request it opened from that branch merges by
 * itself when auto-merge applies (projects/change-request-automerge.ts).
 * Fire-and-forget: the answer never waits for a merge. A person's push never
 * auto-merges. Only the token id goes on: `auth` can be the authorization
 * memo's copy, and the run reads who the token acts as, and its grant, itself.
 */
function autoMergePushedChangeRequests(auth: Extract<GitProxyAuth, { ok: true }>, updates: readonly RefUpdate[]): void {
  if (updates.length === 0 || auth.principal.kind !== 'session') return;
  const principal = auth.principal;
  void Promise.resolve()
    .then(() =>
      autoMergeAfterPush({
        project: auth.project,
        sessionId: principal.sessionId,
        tokenId: principal.tokenId ?? null,
        updates,
      }),
    )
    .catch(() => {});
}

function notifyPushedBranches(projectId: string, updates: readonly RefUpdate[]): void {
  if (updates.length === 0) return;
  void import('../projects/lib/config-convergence-triggers')
    .then((triggers) => triggers.notifyPushedRefs(projectId, updates))
    .catch(() => {});
}

// ── ref policy on push ────────────────────────────────────────────────────
/**
 * Read the ref commands off the head of a receive-pack body and decide whether
 * the push may proceed.
 *
 * Returns a `Response` when the push is refused — a real git report-status, so
 * the user sees `! [remote rejected] <ref> (<reason>)` and a non-zero exit
 * rather than a transport error. Otherwise returns the body to forward: the
 * bytes already consumed, followed by the untouched remainder of the stream.
 * Nothing is uploaded to the upstream on a refusal.
 */
async function gateReceivePack(
  c: Context<AppEnv>,
  auth: Extract<GitProxyAuth, { ok: true }>,
): Promise<Response | { body: ReadableStream<Uint8Array>; updates: RefUpdate[]; sideband: boolean }> {
  // git never content-encodes a receive-pack body (it gzips upload-pack
  // requests only, verified against git 2.39.1). If one ever arrives encoded we
  // cannot read the commands, so we refuse instead of forwarding unexamined.
  const encoding = c.req.header('content-encoding');
  if (encoding) {
    return c.text(`git proxy cannot inspect a ${encoding}-encoded push`, 400);
  }
  const stream: ReadableStream<Uint8Array> | null = c.req.raw.body;
  if (!stream) return c.text('empty receive-pack request', 400);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let buffered = 0;
  let parsed = parseReceivePackCommands(new Uint8Array(0));
  while (parsed.status === 'need-more') {
    if (buffered > MAX_COMMAND_SECTION_BYTES) {
      reader.cancel().catch(() => {});
      return c.text('receive-pack command section is implausibly large', 400);
    }
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    buffered += value.length;
    parsed = parseReceivePackCommands(joinChunks(chunks, buffered));
  }
  if (parsed.status !== 'ok') {
    reader.cancel().catch(() => {});
    const reason = parsed.status === 'invalid' ? parsed.reason : 'truncated receive-pack request';
    return c.text(reason, 400);
  }

  // Pure policy first: it needs no I/O and answers every ordinary push. Only a
  // denial is worth an authorization check, so a session pushing its own branch
  // and a person pushing anything both reach the upstream without one.
  const projectRef = { projectId: auth.project.projectId, accountId: auth.project.accountId };
  const refCaller = { agentGrant: getAgentGrant(c), ctx: deriveRequestContext(c) };
  const denials: { ref: string; reason: string }[] = await denialsAfterScopes(
    refCaller,
    auth.principal,
    projectRef,
    evaluateRefUpdates(auth.principal, { defaultBranch: auth.project.defaultBranch }, parsed.updates),
  );
  // A default-branch push skips the change-request grant diff: a governed agent
  // may land one only when nothing it writes can exceed its own grant.
  const defaultRef = `refs/heads/${auth.project.defaultBranch}`;
  const toDefault = parsed.updates.filter((u) => u.ref === defaultRef && !isDelete(u));
  if (
    denials.length === 0 &&
    toDefault.length > 0 &&
    !(await sessionMayBypassGrantReview(refCaller, auth.principal, projectRef))
  ) {
    for (const u of toDefault) {
      denials.push({
        ref: u.ref,
        reason:
          `pushing ${auth.project.defaultBranch} could change agent grants without review, and an agent ` +
          'grants only what it holds; push your own branch and open a change request',
      });
    }
  }
  // The checks below read the pack, so only a push to the default branch is
  // buffered (up to MAX_CHECKED_PUSH_BYTES). Undefined: larger, not read whole.
  const readPack = async (): Promise<Uint8Array | null | undefined> => {
    while (buffered <= MAX_CHECKED_PUSH_BYTES) {
      const { done, value } = await reader.read();
      if (done) return packOf(joinChunks(chunks, buffered), parsed);
      chunks.push(value);
      buffered += value.length;
    }
    return undefined;
  };
  // A workspace served from its config volume refuses a push to its default
  // branch that changes a config path: it would land in git while every reader
  // serves the volume. A push it cannot check is refused too. Session branches
  // are unchanged.
  if (denials.length === 0 && toDefault.length === 1) {
    const rule = await volumeServedWriteRule(auth.project, auth.project.defaultBranch);
    if (rule) {
      const pack = await readPack();
      const project = pack === undefined ? null : await loadGitProject({ row: auth.project }).catch(() => null);
      const paths = project ? await pushedChangedPaths(project, toDefault[0]!, pack ?? null) : null;
      const refused = paths ? refusedServedConfigPaths(rule, paths) : null;
      if (!refused || refused.length > 0) {
        const reason =
          `${CONFIG_VOLUME_SERVED_REASON}${refused ? ` (${refused.slice(0, 5).join(', ')}${refused.length > 5 ? ', …' : ''})` : ' (the push could not be checked)'}`;
        for (const u of parsed.updates) {
          denials.push({ ref: u.ref, reason: u.ref === defaultRef ? reason : `not pushed: ${auth.project.defaultBranch} was refused` });
        }
      }
    }
  }
  // A push that lands a kortix.yaml that is not YAML on the default branch is
  // refused: the project would run its last good version until a fix. Every
  // case the check cannot decide is forwarded.
  if (denials.length === 0 && toDefault.length === 1) {
    const pack = await readPack();
    if (pack) {
      const project = await loadGitProject({ row: auth.project }).catch(() => null);
      const error = project ? await pushedManifestSyntaxError(project, toDefault[0]!, pack) : null;
      if (error) {
        const reason = pushedManifestRefusal(error);
        // Nothing is forwarded, so no ref of this push moves.
        for (const u of parsed.updates) {
          denials.push({ ref: u.ref, reason: u.ref === defaultRef ? reason : `not pushed: ${auth.project.defaultBranch} was refused` });
        }
      }
    }
  }
  // Last, once the push is allowed: a push to a session's branch by anyone
  // else marks that session before the upstream sees the push, and a mark
  // that cannot be written refuses it.
  if (denials.length === 0 && !(await markedForeignSessionBranches(auth, parsed.updates))) {
    for (const u of parsed.updates) denials.push({ ref: u.ref, reason: FOREIGN_PUSH_UNRECORDED_REASON });
  }
  if (denials.length > 0) {
    // Refuse before a single pack byte is uploaded. The client is mid-send;
    // git handles an early response and prints our per-ref reasons, so there is
    // no need to drain the pack we are rejecting (verified against git 2.39.1).
    reader.cancel().catch(() => {});
    const denied = new Map(denials.map((d) => [d.ref, d.reason]));
    console.warn('[git-proxy] push refused', {
      projectId: auth.project.projectId,
      principal: principalLabel(auth.principal),
      refs: denials.map((d) => d.ref),
    });
    // git reads the refusal from a 200 report-status body; the row says denied.
    annotateGitTransfer({
      action: 'git.push',
      projectId: auth.project.projectId,
      outcome: gitAuditOutcome(200, true),
      refs: gitPushRefSummary(parsed.updates, denied),
    });
    const report = encodeReportStatus(
      parsed.updates.map((u) => ({ ref: u.ref, reason: denied.get(u.ref) })),
      { sideband: wantsSideband(parsed.capabilities) },
    );
    return new Response(report as unknown as BodyInit, {
      status: 200,
      headers: { 'content-type': 'application/x-git-receive-pack-result' },
    });
  }

  // Allowed: replay what we read, then hand the rest of the stream straight
  // through. The pack itself is never buffered.
  const prefix = joinChunks(chunks, buffered);
  return {
    updates: parsed.updates,
    sideband: wantsSideband(parsed.capabilities),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        if (prefix.length > 0) controller.enqueue(prefix);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        reader.cancel(reason).catch(() => {});
      },
    }),
  };
}

/** The reason git prints for a push whose mark on a session could not be written. */
const FOREIGN_PUSH_UNRECORDED_REASON =
  'not pushed: the push to a session branch could not be recorded on that session; retry the push';

/**
 * A push to a session's own branch by anyone but that session (a person, or
 * another session that may push any ref) marks that session: its change
 * requests stop merging by themselves (projects/change-request-automerge.ts).
 * Written in every project, whatever the auto-merge flag says, so a flag
 * turned on later still sees the push. One indexed UPDATE, only for a push
 * that names a branch other than the pusher's own and the default branch
 * (no session's branch is the default branch). False when the write failed.
 */
async function markedForeignSessionBranches(
  auth: Extract<GitProxyAuth, { ok: true }>,
  updates: readonly RefUpdate[],
): Promise<boolean> {
  const principal = auth.principal;
  const skip = new Set([`refs/heads/${auth.project.defaultBranch}`, ...(principal.kind === 'session' ? [`refs/heads/${principal.branch}`] : [])]);
  const branches = updates
    .filter((u) => u.ref.startsWith('refs/heads/') && !skip.has(u.ref))
    .map((u) => u.ref.slice('refs/heads/'.length));
  if (branches.length === 0) return true;
  try {
    await markForeignSessionBranchPush({
      projectId: auth.project.projectId,
      branches: [...new Set(branches)],
      pusherSessionId: principal.kind === 'session' ? principal.sessionId : null,
    });
    return true;
  } catch (error) {
    logger.warn('[git-proxy] could not mark a push to a session branch; refusing the push', {
      projectId: auth.project.projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/** The reason git prints for a push refused on a workspace served from its config volume. */
const CONFIG_VOLUME_SERVED_REASON =
  'served_from_config_volume: this workspace is served from its config volume, so config changes to the default branch are not available yet';

/** The pack of a receive-pack body: after the commands and any push options. Null when there is none. */
function packOf(body: Uint8Array, parsed: { commandBytes: number; capabilities: string[] }): Uint8Array | null {
  let offset = parsed.commandBytes;
  if (parsed.capabilities.includes('push-options')) {
    for (;;) {
      if (offset + 4 > body.length) return null;
      const length = parseInt(new TextDecoder('latin1').decode(body.subarray(offset, offset + 4)), 16);
      if (!Number.isFinite(length)) return null;
      offset += length === 0 ? 4 : length;
      if (length === 0) break;
    }
  }
  const magic = new TextDecoder('latin1').decode(body.subarray(offset, offset + 4));
  return magic === 'PACK' ? body.subarray(offset) : null;
}

// info/refs and project-snapshot carry a query schema, and the
// OpenAPI validator runs before any handler code. Registered before them: Hono
// runs middleware in registration order. Without this, an anonymous request with a missing or
// malformed query got `400 Validation failed` (naming the parameters) instead of
// `401`. Reject a credential-less request first; the handler still authorizes
// the token against the project.
const requireGitCredential: MiddlewareHandler = async (c, next) => {
  if (!extractToken(c.req.header('authorization'))) return unauthorized(c, 'authentication required');
  await next();
};
gitProxyApp.use('/:project/project-snapshot', requireGitCredential);
gitProxyApp.use('/:project/info/refs', requireGitCredential);

// Ref discovery — scope is determined by the requested service.
gitProxyApp.openapi(
  createRoute({
    method: 'get',
    path: '/{project}/info/refs',
    ...auth, tags: ['git'],
    summary: 'git smart-HTTP ref discovery (clone/fetch/push negotiation)',
    request: {
      params: projectParam,
      query: z.object({
        service: z
          .enum(['git-upload-pack', 'git-receive-pack'])
          .optional()
          .openapi({ description: 'git service; receive-pack ⇒ write, else read' }),
      }),
    },
    responses: gitResponses,
  }),
  async (c) => {
    const projectId = validProjectIdOrResponse(c, c.req.param('project'));
    if (projectId instanceof Response) return projectId;
    const scope = scopeForService(c.req.query('service'));
    return forward(c, projectId, scope, '/info/refs');
  },
);
// Clone / fetch.
gitProxyApp.openapi(
  createRoute({
    method: 'post',
    path: '/{project}/git-upload-pack',
    ...auth, tags: ['git'],
    summary: 'git-upload-pack (clone / fetch) — raw pack stream',
    request: { params: projectParam },
    responses: gitResponses,
  }),
  async (c) => {
    const projectId = validProjectIdOrResponse(c, c.req.param('project'));
    if (projectId instanceof Response) return projectId;
    const auth = await authorize(c, projectId, 'read');
    if (!auth.ok) {
      if (auth.status === 401) return unauthorized(c, auth.message);
      return c.text(auth.message, auth.status as 403 | 404);
    }
    const res = await forwardAuthorized(c, auth, 'read', '/git-upload-pack', c.req.raw.body);
    annotateGitTransfer({
      action: 'git.clone',
      projectId: auth.project.projectId,
      outcome: gitAuditOutcome(res.status, false),
    });
    return res;
  },
);


// ── project snapshot descriptor (S3 config provider) ─────────────────────
// The sandbox env carries only the snapshot's IDENTITY
// (KORTIX_PROJECT_SNAPSHOT_PIN = sha:sha256:bytes). The daemon exchanges it
// here, with its session credential, for a short-lived presigned download
// URL. Same authorization as a clone: whoever may `git-upload-pack` this
// project may read this archive, so the route widens nothing. 404 = no
// prepared archive for that exact SHA (the daemon records a miss and boots
// from Git); never a build-on-demand — a session start does not wait for
// archive creation.
gitProxyApp.openapi(
  createRoute({
    method: 'get',
    path: '/{project}/project-snapshot',
    ...auth, tags: ['git'],
    summary: 'Short-lived download descriptor for a prepared project snapshot archive',
    request: {
      params: projectParam,
      query: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
    },
    responses: {
      200: {
        description: 'Descriptor: identity, digest, size, presigned archive URL',
        content: { 'application/json': { schema: z.any() } },
      },
      400: { description: 'Invalid project id or source SHA' },
      401: gitResponses[401],
      403: gitResponses[403],
      404: { description: 'No prepared archive for this project at this SHA' },
      503: { description: 'Project snapshot storage is not configured' },
    },
  }),
  async (c) => {
    const projectId = validProjectIdOrResponse(c, c.req.param('project'));
    if (projectId instanceof Response) return projectId;
    const auth = await authorize(c, projectId, 'read');
    if (!auth.ok) {
      if (auth.status === 401) return unauthorized(c, auth.message);
      return c.text(auth.message, auth.status === 404 ? 404 : 403);
    }
    if (!projectSnapshotStorageConfigured()) {
      return c.json({ error: 'project snapshot storage is not configured' }, 503);
    }
    const { sha } = c.req.valid('query');
    const ready = await readReadyProjectSnapshot(projectId, sha);
    if (!ready) return c.json({ error: 'not_prepared', sha }, 404);
    // Off the request path: an object that expired re-queues the row for the
    // next session; this daemon meets the 404 and takes the Git path. This
    // route is the daemon's FALLBACK — a fresh session normally carries the
    // descriptor presigned at create (KORTIX_PROJECT_SNAPSHOT_DESCRIPTOR) and
    // never calls it; a retry or an expired URL does.
    verifyReadyProjectSnapshotObjectsInBackground(ready);
    try {
      return c.json(await buildProjectSnapshotDescriptor(ready));
    } catch (error) {
      console.warn('[git-proxy] project snapshot descriptor unavailable', {
        projectId,
        sha,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ error: 'project snapshot descriptor unavailable' }, 503);
    }
  },
);

// Push.
gitProxyApp.openapi(
  createRoute({
    method: 'post',
    path: '/{project}/git-receive-pack',
    ...auth, tags: ['git'],
    summary: 'git-receive-pack (push) — raw pack stream',
    request: { params: projectParam },
    responses: gitResponses,
  }),
  async (c) => {
    const projectId = validProjectIdOrResponse(c, c.req.param('project'));
    if (projectId instanceof Response) return projectId;
    const auth = await authorize(c, projectId, 'write');
    if (!auth.ok) {
      if (auth.status === 401) return unauthorized(c, auth.message);
      return c.text(auth.message, auth.status as 403 | 404);
    }
    // The ref-scope resolver reads the agent grant off the request context, the
    // same slot the ordinary auth middleware fills on every non-git route. This
    // route authenticates with its own token (git Basic/Bearer), so it must
    // place the grant `authorizeGitProxy` resolved. Without it a session is
    // default-denied beyond its own branch regardless of `project.gitops.ref.any`
    // / `kortix_permissions: all` — see projects/lib/git.ts.
    c.set('agentGrant', auth.agentGrant ?? null);
    // Ref policy runs HERE, between authorization and transmission — the only
    // point where both the principal and the refs it wants to move are known.
    const gated = await gateReceivePack(c, auth);
    if (gated instanceof Response) return gated;
    const res = await forwardAuthorized(
      c,
      auth,
      'write',
      '/git-receive-pack',
      gated.body,
      gated.updates,
      gated.sideband,
    );
    // Every ref's old → new sha on the push's row. An HTTP 2xx means the
    // upstream accepted the transfer; its per-ref report-status is not parsed.
    annotateGitTransfer({
      action: 'git.push',
      projectId: auth.project.projectId,
      outcome: gitAuditOutcome(res.status, false),
      refs: gitPushRefSummary(gated.updates),
    });
    return res;
  },
);

