/** Change requests: list, open, read, update, request changes, diff, merge preview, and session commit-push. */
import { isRepositoryDisconnectedError } from '../../shared/repository-health';
import { config, type SandboxProviderName } from '../../config';
import { auth, errors, json, lenientBody, queryText } from '../../openapi';
import { getProvider } from '../../platform/providers';
import { db } from '../../shared/db';
import {
  CHANGE_REQUEST_LIST_DEFAULT_LIMIT,
  CHANGE_REQUEST_LIST_MAX_LIMIT,
  decodeChangeRequestCursor,
  getCrById,
  insertChangeRequest,
  AUTO_MERGE_ORIGIN_KEY,
  listChangeRequestsForProject,
  OPENED_BY_SESSION_KEY,
  recordRequestedChange,
  serializeChangeRequest,
  supersededByFor,
  withLastActivity,
} from '../change-requests';
import {
  getBranchDiff,
  getDiffBetweenShas,
  invalidateProjectMirror,
  previewMerge,
  resolveBranchAheadState,
  resolveLiveBranchTips,
} from '../git';
import { createRoute, z } from '@hono/zod-openapi';
import { changeRequests, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import {
  assertProjectCapability,
  loadProjectForUser,
} from '../lib/access';
import { agentMayPerform, assertAgentScope, getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { logger } from '../../lib/logger';
import { mayPromptSessions } from '../../notifications/access';
import { autoMergeChangeRequest, createAutomergeBudgetMs } from '../change-request-automerge';
import { changeRequestCreateRefusal, openSessionChangeRequest } from '../change-request-lifecycle';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { resolveChangeRequestBase, resolveChangeRequestOrigin } from '../change-request-policy';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { requestDeadlineAt } from '../../middleware/request-deadline';
import { sandboxTokenMayActOnSession } from '../lib/sandbox-token-session';
import { ChangeRequestListSchema, ChangeRequestSchema, projectsApp } from '../lib/app';
import { readableCr } from '../lib/change-request-read';
import { withProjectGitAuth } from '../lib/git';
import { projectReadView } from '../lib/project-read-view';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { annotateAuditEvent } from '../../shared/audit-scope';
import { deliverThroughQueue } from '../session-lifecycle';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';

// ─── Change Requests ────────────────────────────────────────────────────────
// Kortix-native PR layer. The CR is metadata stored alongside the project;
// the underlying merge runs through ./git.ts which works against any git
// backend (GitHub, GitLab, plain git) — so the merge UI lives in
// Kortix even when the repo is hosted elsewhere.
//
// v1 is intentionally minimal: open / merged / closed, head_ref + base_ref,
// head/base commit SHAs auto-refreshed on read. No reviews, no comments,
// no mirrored revision history — git remains the source of truth.

/**
 * May the caller send `sessionId` a prompt? The rule peer messages use: the
 * person the caller acts for may prompt it (`mayPromptSessions`), and an
 * agent's grant includes project.session.start.
 */
async function mayPromptSession(c: Context, userId: string, accountId: string, sessionId: string): Promise<boolean> {
  if (!agentMayPerform(getAgentGrant(c), PROJECT_ACTIONS.PROJECT_SESSION_START)) return false;
  return (await mayPromptSessions(userId, accountId, [sessionId])).has(sessionId);
}

/**
 * Refresh the CR's cached head/base SHAs against the live git tips. Used by
 * read endpoints so the UI never shows stale "X commits behind" state, and
 * `head_commit_sha` names the commit a merge would land. No-op when the SHAs
 * already match or the CR is no longer open.
 */
async function refreshCrTips(input: {
  cr: typeof changeRequests.$inferSelect;
  project: {
    projectId: string;
    repoUrl: string;
    defaultBranch: string;
    manifestPath: string;
    gitAuthToken?: string | null;
  };
}) {
  const { cr, project } = input;
  if (cr.status !== 'open') return;
  try {
    const { baseSha, headSha } = await resolveLiveBranchTips(project, cr.baseRef, cr.headRef);
    if (cr.headCommitSha === headSha && cr.baseCommitSha === baseSha) return;
    await db
      .update(changeRequests)
      .set({
        headCommitSha: headSha,
        baseCommitSha: baseSha,
        updatedAt: new Date(),
      })
      // Open only: a merge that lands between the read above and this write
      // has recorded the base before the merge, which a revert reads.
      .where(and(eq(changeRequests.crId, cr.crId), eq(changeRequests.status, 'open')));
  } catch (error) {
    // Repo unreachable or branch missing — leave the CR alone so the UI can
    // still render the metadata it has.
    console.warn('[change-requests] tip refresh failed', {
      crId: cr.crId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function registerChangeRequestsRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/change-requests',
      tags: ['change-requests'],
      summary: 'List change requests of a project',
      description:
        'One page, newest number first. Pass `next_cursor` back as `cursor` for the next page; `null` means the last page.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z
          .object({
            status: queryText('`open`, `merged`, `closed` or `all`. Default: every status. Anything else is a 400.'),
            origin_session_id: queryText('Only the change requests this session opened.'),
            limit: queryText(
              `Change requests per page, an integer from 1 to ${CHANGE_REQUEST_LIST_MAX_LIMIT}. Default ${CHANGE_REQUEST_LIST_DEFAULT_LIMIT}. Anything else is a 400.`,
            ),
            cursor: queryText('The `next_cursor` of the previous page. A malformed cursor is a 400.'),
          })
          .passthrough(),
      },
      responses: {
        200: json(ChangeRequestListSchema, 'Change requests'),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const view = await projectReadView(c, loaded);

      const statusFilter = normalizeString(c.req.query('status'))?.toLowerCase();
      if (statusFilter && statusFilter !== 'all' && !['open', 'merged', 'closed'].includes(statusFilter)) {
        return c.json({ error: 'Invalid status filter' }, 400);
      }

      // A session's "outcome" cards (apps/web session-outcomes-provider) used to
      // fetch the WHOLE project's change requests — every open session thread,
      // every 60s — just to filter client-side down to the 1-2 CRs that session
      // actually opened. This scopes that at the source.
      const originSessionId = normalizeString(c.req.query('origin_session_id'));

      // One keyset page, newest number first (KRTX-1727). `limit` defaults to
      // CHANGE_REQUEST_LIST_DEFAULT_LIMIT; above the ceiling answers 400.
      // `next_cursor` continues the list; null means the last page.
      // normalizeString answers null for an absent param: test nullish, or
      // every plain list is refused as "Invalid limit" (Number(null) is 0).
      const rawLimit = normalizeString(c.req.query('limit'));
      let limit: number | undefined;
      if (rawLimit != null) {
        limit = Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > CHANGE_REQUEST_LIST_MAX_LIMIT) {
          return c.json(
            { error: `limit must be an integer from 1 to ${CHANGE_REQUEST_LIST_MAX_LIMIT}` },
            400,
          );
        }
      }
      const rawCursor = normalizeString(c.req.query('cursor'));
      const cursor = rawCursor ? decodeChangeRequestCursor(rawCursor) : null;
      if (rawCursor && cursor == null) return c.json({ error: 'Invalid cursor' }, 400);

      return c.json(
        await listChangeRequestsForProject(projectId, {
          status: statusFilter as 'open' | 'merged' | 'closed' | 'all' | undefined,
          originSessionId: originSessionId ?? undefined,
          limit,
          cursor: cursor ?? undefined,
          visibleTo: view.where(changeRequests.originSessionId, changeRequests.createdBy),
        }),
      );
    },
  );

  // POST /v1/projects/:projectId/change-requests
  // Body: { title, description?, head_ref, base_ref?, session_id? }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests',
      tags: ['change-requests'],
      summary: 'Open a change request',
      description:
        'Open a change request from a branch. With the project flag `change_request_lifecycle` on, a request an agent session opens with its own credential can be refused before it is written: 409 `MERGE_CONFLICT` (`conflicts`) when the branch conflicts with its base, 422 `MANIFEST_INVALID` (`issues`) when its kortix.yaml does not validate. With the same flag, a session that opens again while its request from the same branch into the same base is open updates that request: 200 with `updated: true`, the new title, and the new description when one is given. A second create of the same session while the first still runs answers 429 `CR_OPEN_BUSY` with `Retry-After`. A person\'s create always writes a new request (201).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            title: z.string().openapi({ description: 'Change request title.' }),
            head_ref: z.string().openapi({ description: 'Branch with the changes.' }),
            description: z.string().optional().openapi({ description: 'Description, markdown.' }),
            base_ref: z.string().optional().openapi({ description: 'Branch to merge into. Defaults to the session base or the project default branch.' }),
            session_id: z.string().optional().openapi({
              description:
                'Session that made the changes. It gets the request-changes notes and the merge notice, so it must be a session you may prompt (403 `CR_SESSION_CANNOT_PROMPT`). Set automatically for a session token.',
            }),
          }) } } },
      },
      responses: {
        200: json(ChangeRequestSchema, 'The session\'s open change request, updated in place: `updated: true`'),
        201: json(ChangeRequestSchema, 'The created change request'),
        ...errors(400, 403, 404, 409, 422, 429, 500),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Human-side capability gate (Git Ops). Managers hold it; a custom
      // role omits project.gitops.push to take Git-Ops away from a department.
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      );

      // Per-agent gate: opening a CR is the agent's intended path to propose work.
      // Default-deny — a scoped agent must be granted the leaf this route already
      // gates the underlying commit on. `project.cr.open` was the SAME capability
      // under a second name and is gone from the catalog (spec §2.4); a manifest
      // still spelling it that way is rewritten on input by
      // `canonicalizeGrantActions`, so the grant reaching here is always the leaf.
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const title = normalizeString(body.title);
      if (!title) return c.json({ error: 'title is required' }, 400);
      // Null when the body gives none: an update keeps the request's own.
      const givenDescription = normalizeString(body.description);
      const headRef = normalizeString(body.head_ref ?? body.headRef);
      if (!headRef) return c.json({ error: 'head_ref is required' }, 400);
      // The session must be resolved BEFORE the base, because a session's own
      // base is what the change request targets.
      const actorIsSession = isProjectSessionPrincipal(c);
      const originDecision = resolveChangeRequestOrigin({
        actorIsSession,
        actingSessionId: actorIsSession
          ? ((c.get('sessionId') as string | null | undefined) ?? null)
          : null,
        requestedSessionId: normalizeString(body.session_id ?? body.sessionId),
      });
      if (!originDecision.ok) {
        return c.json({ error: originDecision.error, code: originDecision.code }, 400);
      }
      let originSessionId = originDecision.originSessionId;
      let sessionBaseRef: string | null = null;
      let sessionBranch: string | null = null;
      if (originSessionId) {
        const [sessionRow] = await db
          .select({ sessionId: projectSessions.sessionId, baseRef: projectSessions.baseRef, branchName: projectSessions.branchName })
          .from(projectSessions)
          .where(
            and(
              eq(projectSessions.sessionId, originSessionId),
              eq(projectSessions.projectId, projectId),
            ),
          )
          .limit(1);
        if (!sessionRow) {
          if (actorIsSession) {
            return c.json({ error: 'Authenticated session not found in this workspace', code: 'CR_SESSION_NOT_FOUND' }, 403);
          }
          originSessionId = null;
        } else {
          // The origin session gets the request-changes notes and the merge
          // notice, so a person names only a session they may prompt. A
          // session token's origin is its own session (above).
          if (!actorIsSession && !(await mayPromptSession(c, loaded.userId, loaded.row.accountId, sessionRow.sessionId))) {
            return c.json({ error: 'session_id names a session you may not prompt.', code: 'CR_SESSION_CANNOT_PROMPT' }, 403);
          }
          sessionBaseRef = normalizeString(sessionRow.baseRef);
          sessionBranch = sessionRow.branchName;
        }
      }

      const baseDecision = resolveChangeRequestBase({
        requested: normalizeString(body.base_ref ?? body.baseRef),
        sessionBase: sessionBaseRef,
        projectDefault: loaded.row.defaultBranch,
        actorIsSession,
      });
      if (!baseDecision.ok) {
        return c.json({ error: baseDecision.error, code: baseDecision.code }, 400);
      }
      const baseRef = baseDecision.baseRef;
      if (baseRef === headRef) {
        return c.json({ error: 'head_ref and base_ref must differ' }, 400);
      }

      // Resolve current tips so the CR has anchored SHAs from the start, and
      // refuse an EMPTY change request outright: a head with no commits ahead
      // of base renders "No changes detected" in the dashboard and can never
      // be applied (previewMerge reports it un-mergeable). The two shapes are
      // a committed-but-never-pushed session branch (head tip == base tip) and
      // a stale branch behind an advanced base (merge-base == head tip); both
      // came up in the wild via agent flows on 2026-07-06. The resolver forces
      // a mirror re-fetch before concluding "not ahead", so a push that landed
      // moments ago never bounces.
      let baseSha: string | null = null;
      let headSha: string | null = null;
      let headAhead: boolean;
      let projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>> | null = null;
      try {
        projectForGit = await withProjectGitAuth(loaded.row);
        const aheadState = await resolveBranchAheadState(projectForGit, baseRef, headRef);
        baseSha = aheadState.baseSha;
        headSha = aheadState.headSha;
        headAhead = aheadState.ahead;
      } catch (error) {
        if (isRepositoryDisconnectedError(error)) throw error; // 409 with the fix
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to resolve branches',
          },
          400,
        );
      }
      if (!headAhead) {
        return c.json(
          {
            error: `head_ref "${headRef}" has no commits ahead of "${baseRef}" — the change request would be empty and could never be applied. Commit your work and push the branch (git push origin HEAD), then retry. If your branch is behind an advanced base, rebase onto the latest base first.`,
            code: 'CR_HEAD_NOT_AHEAD',
          },
          422,
        );
      }

      // Auto-merge and the create checks apply only to a request the
      // session's own credential opened from the session's own branch. A
      // person who names a session as the origin never gets either, nor does
      // a request from any other branch (what is on it is not the session's
      // own work). The auto-merge run reads the token this request
      // authenticated with, by id: never one named in the body.
      const tokenId = (c.get('iamTokenId') as string | undefined) ?? null;
      const ownSessionRequest =
        actorIsSession && originSessionId && tokenId && sessionBranch !== null && headRef === sessionBranch
          ? originSessionId
          : null;
      // The change request rules for agent sessions (change-request-lifecycle.ts):
      // with the project flag `change_request_lifecycle` on, a head that
      // conflicts with the base (409 `MERGE_CONFLICT`) or a kortix.yaml that
      // does not validate (422 `MANIFEST_INVALID`) refuses the request here,
      // before any row exists or changes and before auto-merge. A check that
      // cannot run lets the request through.
      const lifecycleOn = resolveFeatureFlag(loaded.row.metadata, 'change_request_lifecycle');
      if (ownSessionRequest && projectForGit && baseSha && headSha && lifecycleOn) {
        const refused = await changeRequestCreateRefusal({
          project: projectForGit,
          baseRef,
          headRef,
          baseSha,
          headSha,
          // The checks answer before the request's deadline, with time left for the write.
          deadlineAt: requestDeadlineAt(c),
        });
        if (refused) return c.json(refused.body, refused.status);
      }
      // With `change_request_automerge` on, the row carries the auto-merge
      // marker: the proof that the session's own credential opened it from
      // the session's own branch.
      const automergeOrigin =
        ownSessionRequest && resolveFeatureFlag(loaded.row.metadata, 'change_request_automerge') ? ownSessionRequest : null;
      // A session's own create marks the row with the session, the flag on or
      // off: only a request the session opened itself is updated in place by
      // its next open and expires (change-request-lifecycle.ts). A person who
      // names a session as the origin writes no mark.
      const marks = {
        ...(actorIsSession && originSessionId ? { [OPENED_BY_SESSION_KEY]: originSessionId } : {}),
        ...(automergeOrigin ? { [AUTO_MERGE_ORIGIN_KEY]: automergeOrigin } : {}),
      };
      const values = {
        accountId: loaded.row.accountId,
        projectId,
        title,
        description: givenDescription ?? '',
        baseRef,
        headRef,
        headCommitSha: headSha,
        baseCommitSha: baseSha,
        originSessionId,
        createdBy: loaded.userId,
        ...(Object.keys(marks).length > 0 ? { metadata: marks } : {}),
      };
      // One open request per session (change-request-lifecycle.ts): with the
      // flag on, the session's own create updates its open request from this
      // branch into this base instead of writing a second row, and answers
      // 200 with `updated: true`. Otherwise atomically allocate the next
      // per-project number and insert, retrying on a unique-constraint
      // collision (only happens under racing opens).
      const written =
        ownSessionRequest && lifecycleOn
          ? await openSessionChangeRequest({ values, sessionId: ownSessionRequest, description: givenDescription })
          : await insertChangeRequest(values).then((row) => (row ? { row, updated: false } : null));
      if (written && 'busy' in written) {
        // Another create of this session holds its lock: never wait behind it.
        return c.json(
          {
            error: 'This session is opening a change request in another request right now. Open it again in a moment.',
            code: 'CR_OPEN_BUSY',
          },
          429,
          { 'Retry-After': '1' },
        );
      }
      if (!written) return c.json({ error: 'Failed to allocate CR number' }, 500);
      const cr = written.row;
      // The audit row names the request, and says whether this create updated
      // an open one (200) or wrote a new one (201).
      annotateAuditEvent({ metadata: { change_request: { cr_id: cr.crId, number: cr.number }, updated: written.updated } });

      // Auto-merge (change-request-automerge.ts): with the project flag
      // `change_request_automerge` on, a request this agent session opened
      // merges now when the agent holds `project.config.automerge`, or stays
      // open with `auto_merge.reason`; an updated request runs exactly as a
      // created one. Flag off, or a person outside a session: null, and the
      // response is the row as written. The run gets
      // `CREATE_AUTOMERGE_BUDGET_MS` of the request deadline; past it the
      // answer is the row as it stands and the run finishes in the background
      // (its lease keeps a push from starting a second one). The session gets
      // no merge notice when this answer already says `merged`.
      let afterAutoMerge: typeof cr | null = null;
      if (automergeOrigin && tokenId && headSha) {
        let answered = false;
        const leaseTaken = Promise.withResolvers<void>();
        const run = autoMergeChangeRequest({
          project: loaded.row,
          cr,
          session: { sessionId: automergeOrigin, tokenId },
          // The head resolved above: the run merges only that commit.
          expectedHeadSha: headSha,
          retries: 'none',
          notifyOriginSession: () => answered,
          onLeaseTaken: () => leaseTaken.resolve(),
        });
        // The budget counts from the moment the run holds the lease, so an
        // answer past it reads the row as `checking`.
        const outcome = await Promise.race([
          run.then((row) => ({ row })),
          leaseTaken.promise.then(() => Bun.sleep(createAutomergeBudgetMs())).then(() => null),
        ]);
        if (outcome) {
          afterAutoMerge = outcome.row;
        } else {
          answered = true;
          afterAutoMerge = await getCrById(cr.crId, projectId);
        }
      }

      const answer = serializeChangeRequest(afterAutoMerge ?? cr);
      // An update answers 200 and says so; a new request answers 201, as before.
      return written.updated ? c.json({ ...answer, updated: true }, 200) : c.json(answer, 201);
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/commit-push
  // Commits the session sandbox's working-tree changes and pushes them to the
  // session branch — the host-driven path that lets the dashboard open a change
  // request without routing through the agent. Idempotent: a clean tree with
  // nothing left to push returns { nothing_to_do: true }.
  //
  // NOTE (2026-05-29): currently UNUSED by the UI. The shipped change-request
  // flow lets the agent commit + open the CR from a single chat prompt instead.
  // Kept (wired through to the daemon /kortix/git/commit-push route) as the
  // host-driven primitive for a possible fully-UI flow. Remove together with the
  // daemon route + web client/hook if that direction is dropped.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/commit-push',
      tags: ['sessions'],
      summary: 'Commit and push a session\'s changes',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            message: z.string().optional().openapi({ description: 'Commit message.' }),
          }) } } },
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(403, 404, 409, 502),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      );

      // The capability check above is PROJECT-wide, and in Kortix-as-a-Backend the
      // sandbox's own token holds it — every KaaB session shares the wrapper's
      // credential, so "may push in this project" is true for every end-user's
      // agent. Without this, end-user A's sandbox could commit and push end-user
      // B's working tree to B's branch. A sandbox token acts for exactly one
      // session (sandbox_id == session_id by construction); bind it to that one.
      const callerSandboxSessionId = callerKortixSessionId(c);
      if (
        callerSandboxSessionId !== null &&
        !sandboxTokenMayActOnSession(callerSandboxSessionId, sessionId)
      ) {
        return c.json({ error: 'sandbox token is not scoped to this session' }, 403);
      }

      const body = await readJsonObject(c);
      const message = normalizeString(body.message) ?? undefined;

      const [row] = await db
        .select()
        .from(sessionSandboxes)
        .where(
          and(
            eq(sessionSandboxes.sessionId, sessionId),
            eq(sessionSandboxes.projectId, projectId),
            eq(sessionSandboxes.accountId, loaded.row.accountId),
          ),
        )
        .limit(1);
      if (!row || !row.externalId) {
        return c.json({ error: 'Session sandbox not found' }, 404);
      }
      if (row.status !== 'active') {
        return c.json({ error: 'Session sandbox is not running', status: row.status }, 409);
      }

      const providerName = row.provider as SandboxProviderName;
      if (!(config.ALLOWED_SANDBOX_PROVIDERS as readonly string[]).includes(providerName)) {
        return c.json({ error: 'Unsupported sandbox provider' }, 409);
      }

      // resolveEndpoint already injects the sandbox service key as a Bearer token
      // (and the Daytona preview headers), which the daemon's /kortix/git route
      // validates against KORTIX_TOKEN — same contract as /kortix/env.
      let endpoint: { url: string; headers: Record<string, string> };
      try {
        endpoint = await getProvider(providerName).resolveEndpoint(row.externalId);
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to reach sandbox',
          },
          502,
        );
      }

      let daemonRes: Response;
      try {
        daemonRes = await fetch(`${endpoint.url.replace(/\/$/, '')}/kortix/git/commit-push`, {
            method: 'POST',
            headers: endpoint.headers,
            body: JSON.stringify({ message }),
            signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Sandbox unreachable',
          },
          502,
        );
      }

      const result = (await daemonRes.json().catch(() => null)) as {
        ok?: boolean;
        committed?: boolean;
        pushed?: boolean;
        nothingToDo?: boolean;
        branch?: string | null;
        headSha?: string | null;
        message?: string;
        error?: string;
      } | null;

      if (!daemonRes.ok || !result?.ok) {
        // Name what answered: the daemon's own error, or a non-JSON body from
        // the sandbox edge (a 2026-10-13 gate failure said only "Failed to
        // save changes", which hid the upstream status).
        return c.json(
          {
            error: result?.message || result?.error || 'Failed to save changes',
            upstream_status: daemonRes.status,
          },
          daemonRes.status === 409 ? 409 : 502,
        );
      }

      // A fresh commit just landed on the session branch and was pushed to origin.
      // Force the next mirror read to re-fetch so the CR we open immediately after
      // sees the new tip (the mirror is otherwise refresh-throttled).
      invalidateProjectMirror(projectId);

      return c.json({
        committed: Boolean(result.committed),
        pushed: Boolean(result.pushed),
        nothing_to_do: Boolean(result.nothingToDo),
        branch: result.branch ?? null,
        head_sha: result.headSha ?? null,
      });
    },
  );

  // GET /v1/projects/:projectId/change-requests/:crId
  // Auto-refreshes the cached head/base SHAs against the live git tips so the
  // UI never shows stale "X commits behind" state.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/change-requests/{crId}',
      tags: ['change-requests'],
      summary: 'Get a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.object({ change_request: ChangeRequestSchema }), 'The change request'),
        ...errors(404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      let cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

      await refreshCrTips({
        cr,
        project: await withProjectGitAuth(loaded.row),
      });
      cr = (await getCrById(crId, projectId))!;
      const view = await projectReadView(c, loaded);
      const replaced = await supersededByFor(projectId, [cr], view.where(changeRequests.originSessionId, changeRequests.createdBy));

      return c.json({ change_request: serializeChangeRequest(cr, replaced.get(cr.crId) ?? null) });
    },
  );

  // PATCH /v1/projects/:projectId/change-requests/:crId
  // Body: { title?, description? }

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/change-requests/{crId}',
      tags: ['change-requests'],
      summary: 'Edit a change request title or description',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            title: z.string().optional().openapi({ description: 'New title.' }),
            description: z.string().optional().openapi({ description: 'New description.' }),
          }) } } },
      },
      responses: {
        200: json(ChangeRequestSchema, 'The updated change request'),
        ...errors(404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Editing a CR is part of the change-request capability,
      // `project.gitops.push` (see the create route above).
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open') {
        return c.json({ error: `Cannot edit a ${cr.status} change request` }, 409);
      }

      const now = new Date();
      const updates: Partial<typeof changeRequests.$inferInsert> = {
        updatedAt: now,
      };
      const title = normalizeString(body.title);
      if (title) updates.title = title;
      if (typeof body.description === 'string') updates.description = body.description;

      const [row] = await db
        .update(changeRequests)
        // An edit is activity: it keeps the request from the 7-day expiry (lastActivityOf).
        .set({ ...updates, metadata: withLastActivity(now) })
        // Bind the write to the resolved row's canonical id (see the merge route
        // in routes/change-request-actions.ts): the raw path param may be the
        // display number, which matched the CR above but would 22P02 here.
        .where(eq(changeRequests.crId, cr.crId))
        .returning();
      return c.json(serializeChangeRequest(row));
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/request-changes
  // Human "request changes" from the Review Center: persist the feedback on the CR
  // (CRs have no comment table — this is how the ask is remembered + shown back)
  // and deliver it to the agent that opened the change so it revises. Delivery is
  // fire-and-forget: continueSession boots the sandbox if it's asleep, resolves the
  // live session, and retries — so the HTTP response stays snappy.
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/request-changes',
      tags: ['change-requests'],
      summary: 'Request changes on a change request',
      description:
        'Records the note on the change request. It goes to the session that opened the request as a new prompt only when you may prompt that session. `delivering` is true when the note was queued for that session.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            feedback: z.string().openapi({ description: 'What must change. text is accepted as an alias.' }),
          }) } } },
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(400, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // request-changes is a human review decision on a CR, not a code push —
      // gate it on project.review.act (the same leaf as /review/items/{id}/act),
      // not gitops.push. Manager holds both; a custom reviewer role with
      // review.act but no gitops.push can now request changes.
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      );

      const feedback = normalizeString(body.feedback ?? body.text);
      if (!feedback) return c.json({ error: 'feedback is required' }, 400);

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open') {
        return c.json({ error: `Cannot request changes on a ${cr.status} change request` }, 409);
      }

      // Persist first — the ask must survive even if delivery can't reach the agent.
      const at = new Date().toISOString();
      const row = await recordRequestedChange(crId, projectId, {
        text: feedback,
        by: loaded.userId,
        at,
      });
      if (!row) return c.json({ error: 'Change request not found' }, 404);

      // Reading a request is not the right to prompt its session: a manager
      // reads every request, but another member's private session stays
      // theirs. The note goes to the origin session only when the caller may
      // prompt it; it is recorded either way.
      let delivering = false;
      const sessionId = cr.originSessionId;
      if (sessionId && (await mayPromptSession(c, loaded.userId, loaded.row.accountId, sessionId))) {
        // `wait: false`: the message is durable before the answer, and the
        // drain (a sandbox boot can take seconds) runs on without it.
        const outcome = await deliverThroughQueue(
          {
            source: 'ui',
            projectId: loaded.row.projectId,
            // The request's id, however the caller addressed it (id or number).
            idempotencyKey: `change-request:${cr.crId}:${at}`,
            sessionId,
            text: `Please revise change request #${cr.number} ("${cr.title}") based on this feedback:\n\n${feedback}`,
            userId: loaded.userId,
          },
          { wait: false },
        ).catch((error: unknown) => `error: ${error instanceof Error ? error.message : String(error)}`);
        delivering = outcome === 'queued' || outcome === 'delivered';
        // The note never reaches the agent. Make it loud.
        if (!delivering) logger.error('[change-requests] request-changes prompt not queued', { crId: cr.crId, sessionId, outcome });
      }

      return c.json({ change_request: serializeChangeRequest(row), delivering });
    },
  );

  // GET /v1/projects/:projectId/change-requests/:crId/diff
  // For open / closed CRs: lives off the live branch tips (three-dot diff).
  // For merged CRs: uses the SHAs captured at merge time, so the diff still
  // renders even though the head branch is now fully reachable from base.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/change-requests/{crId}/diff',
      tags: ['change-requests'],
      summary: 'Get the diff of a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

      const projectForGit = await withProjectGitAuth(loaded.row);

      try {
        const useSnapshot = cr.status === 'merged' && cr.baseCommitSha && cr.headCommitSha;
        const diff = useSnapshot
          ? await getDiffBetweenShas(projectForGit, cr.baseCommitSha!, cr.headCommitSha!)
          : await getBranchDiff(projectForGit, cr.baseRef, cr.headRef);
        return c.json({
          cr_id: cr.crId,
          base_ref: cr.baseRef,
          head_ref: cr.headRef,
          base_sha: diff.base_sha,
          head_sha: diff.head_sha,
          merge_base: diff.merge_base,
          files: diff.files,
          files_changed: diff.files_changed,
          additions: diff.additions,
          deletions: diff.deletions,
          patch: diff.patch,
          patch_truncated: diff.patch_truncated,
        });
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to compute diff',
          },
          400,
        );
      }
    },
  );

  // GET /v1/projects/:projectId/change-requests/:crId/merge-preview

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/change-requests/{crId}/merge-preview',
      tags: ['change-requests'],
      summary: 'Preview merging a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

      try {
        const preview = await previewMerge(
          await withProjectGitAuth(loaded.row),
          cr.baseRef,
          cr.headRef,
        );
        return c.json(preview);
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to preview merge',
          },
          400,
        );
      }
    },
  );
}
