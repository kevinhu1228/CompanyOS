/**
 * Change Requests — Kortix-native PR layer.
 *
 * The CR is metadata that proposes merging `head_ref` into `base_ref` for a
 * project. All underlying git work goes through `./git.ts`, which talks to
 * whichever backend the project's repo URL points to (GitHub, GitLab,
 * plain git). The CR system is therefore backend-agnostic — the
 * review UI lives in Kortix even when the repo is hosted elsewhere.
 *
 * v1 is intentionally minimal: status (open / merged / closed), head/base
 * refs, an auto-refreshed head_commit_sha. No reviews, no comments, no
 * mirrored commit history — git remains the source of truth for who changed
 * what.
 */

import { type SQL, and, asc, desc, eq, getTableColumns, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import type { ChangeRequest } from '@kortix/api-contract';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { isUniqueViolation } from '../shared/postgres-errors';
import { type TransitionResult, transitionStatus } from '../shared/status-transition';
import { isUuid } from '../shared/validate';

type ChangeRequestStatus = 'open' | 'merged' | 'closed';

/** The list route's page size: the default, and the ceiling above which it
 *  answers 400. An unbounded list answers a body that grows with the project
 *  (KRTX-1727). */
export const CHANGE_REQUEST_LIST_DEFAULT_LIMIT = 50;
export const CHANGE_REQUEST_LIST_MAX_LIMIT = 500;

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** A change request by its two names: the id and the number people read. */
export interface ChangeRequestRef {
  cr_id: string;
  number: number;
}

/**
 * What auto-merge decided for a change request (`change-request-automerge.ts`),
 * stored as `metadata.auto_merge` and served as `auto_merge`. Absent when
 * auto-merge never ran for it: the project flag `change_request_automerge` was
 * off, or a person opened it outside a session. `held` keeps the request open;
 * `code` and `reason` say why. The stored record is `merged` or `held`; the
 * serializer serves `checking` while a run holds the lease.
 */
export interface AutoMergeRecord {
  status: 'merged' | 'held';
  /**
   * A stable code: `CR_AUTOMERGE_NOT_PERMITTED`, `CR_AUTOMERGE_AGENT_UNGOVERNED`,
   * `CR_AUTOMERGE_FOREIGN_PUSH`, `CR_AUTOMERGE_DAILY_LIMIT`,
   * `CR_AUTOMERGE_FAILED`, or the merge's own refusal code. Null when merged,
   * except `CR_LATER_HEAD_NOT_MERGED` (`laterHeadNotMergedRecord`): the
   * request merged at an earlier head, and the head this run was for did not.
   */
  code: string | null;
  /** The cause, in one sentence. Null when merged, except `CR_LATER_HEAD_NOT_MERGED`. */
  reason: string | null;
  /** The agent that opened the request; null when it could not be named. */
  agent: string | null;
  /**
   * The head commit a held check read. Null when merged (the row's own head
   * commit landed), and when the hold came before any head was checked: the
   * gate, a push by someone else, the daily limit, a branch tip past the head
   * the check was for. With `CR_LATER_HEAD_NOT_MERGED`: the later head, which
   * is not on the base.
   */
  head_commit_sha: string | null;
  /** When the check ran. For `merged`, stamped right before the merge runs. */
  checked_at: string;
  /**
   * True when the hold is transient (the change could not be read, the head
   * moved, the pushed commit was not on the branch yet, the merge failed): the
   * next push to the branch checks it again. False when it needs a person.
   */
  retryable?: boolean;
}

/**
 * The metadata keys auto-merge owns on a row. `auto_merge_origin` marks a
 * request the session's own credential opened while the flag was on: the only
 * requests a push merges. `auto_merge_lease` keeps one automatic run per
 * request at a time.
 */
export const AUTO_MERGE_ORIGIN_KEY = 'auto_merge_origin';
const AUTO_MERGE_LEASE_KEY = 'auto_merge_lease';
const AUTO_MERGE_KEY = 'auto_merge';
/**
 * The metadata keys the change request rules for agent sessions own on a row
 * (change-request-lifecycle.ts, project flag `change_request_lifecycle`).
 *
 * - `opened_by_session`: the session whose own credential opened the request.
 *   Only such a request is updated in place by the session's next open and
 *   closes after 7 days without activity. A person's request that names a
 *   session as its origin has none: `origin_session_id` alone does not say
 *   who opened it.
 * - `last_activity_at`: the last activity (`lastActivitySql`).
 */
export const OPENED_BY_SESSION_KEY = 'opened_by_session';
const LAST_ACTIVITY_KEY = 'last_activity_at';
/** The move a merge stored before its push (`recordMergePending`). */
const MERGE_PENDING_KEY = 'merge_pending';

/** Internal keys: auto-merge's are served as the top-level `auto_merge` and `merge_mode`; none is in `metadata`. */
const INTERNAL_KEYS = [AUTO_MERGE_KEY, AUTO_MERGE_LEASE_KEY, AUTO_MERGE_ORIGIN_KEY, OPENED_BY_SESSION_KEY, LAST_ACTIVITY_KEY, MERGE_PENDING_KEY];

/** A run holds the request's lease right now: it serves `checking`. */
function autoMergeLeaseLive(row: Pick<ChangeRequestRow, 'metadata'>, now = Date.now()): boolean {
  const lease = (row.metadata as Record<string, unknown> | null)?.[AUTO_MERGE_LEASE_KEY] as { expires_at?: unknown } | undefined;
  const expires = typeof lease?.expires_at === 'string' ? Date.parse(lease.expires_at) : Number.NaN;
  return Number.isFinite(expires) && expires > now;
}

/**
 * The end of the auto-merge lease, or NULL when there is none or it does not
 * parse. An unparsable value counts as absent (`kortix.try_timestamptz`): one
 * bad row never fails a statement that reads many.
 */
function leaseEndSql(): SQL {
  return sql`kortix.try_timestamptz(${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} ->> 'expires_at')`;
}

/** `autoMergeLeaseLive` as a SQL condition at `now`. */
export function autoMergeLeaseLiveSql(now: Date): SQL {
  return sql`coalesce(${leaseEndSql()} > ${now.toISOString()}::timestamptz, false)`;
}

/**
 * When a request last had activity, the clock of the 7-day expiry:
 * `last_activity_at`, or its creation when nothing happened since. An update
 * in place by its session, an edit, a request for changes, a reopen and an
 * auto-merge hold set it (`withLastActivity`). A read that refreshes the
 * stored tips moves `updated_at` only: who reads a request, and when, is no
 * activity on it.
 */
export function lastActivitySql(): SQL {
  return sql`coalesce(kortix.try_timestamptz(${changeRequests.metadata} ->> ${LAST_ACTIVITY_KEY}), ${changeRequests.createdAt})`;
}

/** The metadata of a write that is activity: `metadata` (the row's own by default) with `last_activity_at` = `at`. */
export function withLastActivity(at: Date, metadata: SQL = sql`coalesce(${changeRequests.metadata}, '{}'::jsonb)`): SQL {
  return sql`(${metadata}) || ${JSON.stringify({ [LAST_ACTIVITY_KEY]: at.toISOString() })}::jsonb`;
}

/** `metadata` as clients read it: without the internal keys. */
function publicMetadata(metadata: unknown): Record<string, unknown> {
  const all = (metadata as Record<string, unknown> | null) ?? {};
  if (!INTERNAL_KEYS.some((key) => key in all)) return all;
  return Object.fromEntries(Object.entries(all).filter(([key]) => !INTERNAL_KEYS.includes(key)));
}

export const CR_LATER_HEAD_NOT_MERGED = 'CR_LATER_HEAD_NOT_MERGED';

/**
 * The record of an automatic run for `laterHead` that found an earlier merge
 * of the request landed at `mergedHead`: the request is merged, and the later
 * head is not on the base. The agent reads it on the row.
 */
export function laterHeadNotMergedRecord(input: { agent: string | null; mergedHead: string; laterHead: string; baseRef: string }): AutoMergeRecord {
  return {
    status: 'merged',
    code: CR_LATER_HEAD_NOT_MERGED,
    reason: `The request merged at head ${input.mergedHead.slice(0, 12)}. The later head ${input.laterHead.slice(0, 12)} is not on "${input.baseRef}": open a new request for it.`,
    agent: input.agent,
    head_commit_sha: input.laterHead,
    checked_at: new Date().toISOString(),
    retryable: false,
  };
}

/** The stored record, or null for a row auto-merge never touched (or a malformed one). */
export function autoMergeRecordOf(row: Pick<ChangeRequestRow, 'metadata'>): AutoMergeRecord | null {
  const raw = (row.metadata as Record<string, unknown> | null)?.auto_merge as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || (raw.status !== 'merged' && raw.status !== 'held')) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    status: raw.status,
    code: text(raw.code),
    reason: text(raw.reason),
    agent: text(raw.agent),
    head_commit_sha: text(raw.head_commit_sha),
    checked_at: text(raw.checked_at) ?? '',
    ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
  };
}

export function serializeChangeRequest(
  row: ChangeRequestRow,
  supersededBy: ChangeRequestRef | null = null,
): ChangeRequest {
  const autoMerge = autoMergeRecordOf(row);
  return {
    cr_id: row.crId,
    account_id: row.accountId,
    project_id: row.projectId,
    number: row.number,
    title: row.title,
    description: row.description,
    base_ref: row.baseRef,
    head_ref: row.headRef,
    status: row.status,
    head_commit_sha: row.headCommitSha,
    base_commit_sha: row.baseCommitSha,
    origin_session_id: row.originSessionId,
    created_by: row.createdBy,
    merged_at: row.mergedAt?.toISOString() ?? null,
    merged_by: row.mergedBy,
    merge_commit_sha: row.mergeCommitSha,
    closed_at: row.closedAt?.toISOString() ?? null,
    closed_by: row.closedBy,
    superseded_by: supersededBy,
    metadata: publicMetadata(row.metadata),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    // Optional, and only where auto-merge ran: a project with the flag off
    // answers exactly what it answered before. A hold describes an open
    // request only: once a person merged or closed it, the hold is history.
    // An open request whose run holds the lease is `checking`, whatever the
    // stored record says: that record is about to be replaced.
    ...(row.status === 'merged' && autoMerge?.status === 'merged' ? { merge_mode: 'auto' as const } : {}),
    ...(row.status === 'open' && autoMergeLeaseLive(row)
      ? { auto_merge: { status: 'checking' as const, code: null, reason: null, agent: autoMerge?.agent ?? null, head_commit_sha: null, checked_at: new Date().toISOString() } }
      : autoMerge && (autoMerge.status === 'merged' || row.status === 'open')
        ? { auto_merge: autoMerge }
        : {}),
    // Optional: a request that was never reverted answers what it answered before.
    ...(row.revertCommitSha && row.revertedBy && row.revertedAt
      ? { revert: { commit_sha: row.revertCommitSha, reverted_by: row.revertedBy, reverted_at: row.revertedAt.toISOString() } }
      : {}),
  };
}

export interface ListChangeRequestsForProjectOptions {
  status?: ChangeRequestStatus | 'all';
  /**
   * Scope to one session's change requests. The "outcome" cards used to fetch
   * every change request in the project, every 60s, per open session thread,
   * just to filter down to the ones that session opened (a large body for
   * the unfiltered list). This does the filtering at the source instead.
   */
  originSessionId?: string;
  /** Default CHANGE_REQUEST_LIST_DEFAULT_LIMIT. The route refuses a value
   *  above CHANGE_REQUEST_LIST_MAX_LIMIT; this clamps as a second line. */
  limit?: number;
  /** A previous page's `next_cursor`: the rows numbered below it. */
  cursor?: number;
  /** The caller's read filter (`ProjectReadView.where`); absent reads every row. */
  visibleTo?: SQL;
}

/** A list cursor is the number of the last row of the page (rows are unique by
 *  (project_id, number), newest first). Null for anything else. */
export function decodeChangeRequestCursor(raw: string): number | null {
  if (!/^[1-9]\d{0,9}$/.test(raw)) return null;
  const number = Number(raw);
  return number <= 2_147_483_647 ? number : null;
}

/** The `GET /:projectId/change-requests` list query, extracted so it is
 *  unit-testable against a real Postgres without going through HTTP/auth.
 *  One keyset page by `number`, newest first. */
export async function listChangeRequestsForProject(
  projectId: string,
  options: ListChangeRequestsForProjectOptions = {},
): Promise<{ change_requests: ChangeRequest[]; next_cursor: string | null }> {
  const whereClauses = [eq(changeRequests.projectId, projectId)];
  if (options.status && options.status !== 'all') {
    whereClauses.push(eq(changeRequests.status, options.status));
  }
  if (options.originSessionId) {
    whereClauses.push(eq(changeRequests.originSessionId, options.originSessionId));
  }
  if (options.cursor != null) {
    whereClauses.push(lt(changeRequests.number, options.cursor));
  }
  if (options.visibleTo) whereClauses.push(options.visibleTo);
  const limit = Math.min(
    options.limit ?? CHANGE_REQUEST_LIST_DEFAULT_LIMIT,
    CHANGE_REQUEST_LIST_MAX_LIMIT,
  );
  const rows = await db
    .select()
    .from(changeRequests)
    .where(and(...whereClauses))
    .orderBy(desc(changeRequests.number))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const replaced = await supersededByFor(projectId, page, options.visibleTo);
  return {
    change_requests: page.map((row) => serializeChangeRequest(row, replaced.get(row.crId) ?? null)),
    next_cursor: rows.length > limit ? String(page[page.length - 1].number) : null,
  };
}

/**
 * The request that replaced each closed one: the next request opened for the
 * same branch. An agent revises its work by closing #2 and opening #3 on the
 * same session branch, and #2 read only "Closed" (KRTX-3031). Derived, not
 * stored, so requests replaced before this shipped name theirs too. A merged
 * request is never superseded, and a replacement outside `visibleTo` (the
 * caller's read filter) is never named.
 */
export async function supersededByFor(
  projectId: string,
  rows: readonly ChangeRequestRow[],
  visibleTo?: SQL,
): Promise<Map<string, ChangeRequestRef>> {
  const closed = rows.filter((row) => row.status === 'closed');
  if (closed.length === 0) return new Map();
  const later = await db
    .select({ crId: changeRequests.crId, number: changeRequests.number, headRef: changeRequests.headRef })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        inArray(changeRequests.headRef, [...new Set(closed.map((row) => row.headRef))]),
        gt(changeRequests.number, Math.min(...closed.map((row) => row.number))),
        visibleTo,
      ),
    )
    .orderBy(asc(changeRequests.number));
  const replaced = new Map<string, ChangeRequestRef>();
  for (const row of closed) {
    const next = later.find((cr) => cr.headRef === row.headRef && cr.number > row.number);
    if (next) replaced.set(row.crId, { cr_id: next.crId, number: next.number });
  }
  return replaced;
}

/**
 * Of `refs`, the requests `visibleTo` (the caller's read filter) allows, in
 * their order. As `supersededByFor`: an answer never names a request outside
 * the caller's read view. The merge's `also_merged`, the revert's
 * `also_reverted` and the carrier of `CR_REVERT_CARRIED` are built with it.
 * Undefined `visibleTo`: the full view, every ref.
 */
export async function refsVisibleTo(
  projectId: string,
  refs: readonly ChangeRequestRef[],
  visibleTo: SQL | undefined,
): Promise<ChangeRequestRef[]> {
  if (refs.length === 0 || !visibleTo) return [...refs];
  const rows = await db
    .select({ crId: changeRequests.crId })
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, projectId), inArray(changeRequests.crId, refs.map((ref) => ref.cr_id)), visibleTo));
  const visible = new Set(rows.map((row) => row.crId));
  return refs.filter((ref) => visible.has(ref.cr_id));
}

/**
 * The status writes of a change request. Each is one compare-and-set
 * (`shared/status-transition.ts`), so a merge, a close and a reopen that race
 * cannot leave a merged request `closed` or `open`:
 *
 *   - `merge` may leave `closed`: the git merge already landed on the base
 *     branch when the row is written, and git is the truth. A close that
 *     raced the merge loses to it.
 *   - `close` leaves `open` only. A merged request is never closed.
 *   - `reopen` leaves `closed` only. A merged request is never reopened.
 */
export const CHANGE_REQUEST_TRANSITIONS = {
  merge: { from: ['open', 'closed'], to: 'merged' },
  close: { from: ['open'], to: 'closed' },
  reopen: { from: ['closed'], to: 'open' },
} as const satisfies Record<string, { from: readonly ChangeRequestStatus[]; to: ChangeRequestStatus }>;

/**
 * Record a merge that landed. Lost race: another merge recorded it first.
 * `metadataPatch` merges its keys into the row's metadata inside the same
 * UPDATE (`secret_override`, `secret_scan_skipped`), so a concurrent write of
 * another key (`requested_changes`) is never lost.
 */
export function recordChangeRequestMerge(
  crId: string,
  set: Pick<
    typeof changeRequests.$inferInsert,
    'mergedAt' | 'mergedBy' | 'mergeCommitSha' | 'headCommitSha' | 'baseCommitSha'
  >,
  metadataPatch?: Record<string, unknown>,
): Promise<TransitionResult<ChangeRequestRow>> {
  return transitionStatus(changeRequests, changeRequests.status, CHANGE_REQUEST_TRANSITIONS.merge, {
    where: eq(changeRequests.crId, crId),
    set: { ...set, metadata: mergedMetadata(metadataPatch), closedAt: null, closedBy: null, updatedAt: new Date() },
  });
}

/**
 * A merged row's metadata: the auto-merge lease and an earlier hold are gone
 * (the merge decided), and `patch` is added. A merge without auto-merge keys
 * keeps every other key exactly.
 */
function mergedMetadata(patch?: Record<string, unknown>): SQL {
  return sql`(coalesce(${changeRequests.metadata}, '{}'::jsonb) - ${AUTO_MERGE_LEASE_KEY}::text - 'auto_merge'::text - ${MERGE_PENDING_KEY}::text) || ${JSON.stringify(patch ?? {})}::jsonb`;
}

/**
 * A move of the base branch a merge attempt built, stored on the request
 * before its push (`metadata.merge_pending`, a list). A push can land on the
 * remote while the route cannot tell (git timed out, and the tip read after it
 * gave no answer): the route answers 503 and records nothing. The next merge
 * of the request finds `commit_sha` on the base and records that merge
 * (change-request-merge.ts). The merge record clears the list
 * (`mergedMetadata`). An attempt whose push git knows did not land clears its
 * own move only (`clearMergePending`): two merges of one request at once each
 * store their own, and the move whose push landed stays when the other clears.
 */
export interface MergePending {
  /** The merge attempt that stored the move: the key `clearMergePending` clears by. */
  attempt: string;
  /** The commit the base moves to: the merge commit, or the head for a fast-forward. */
  commit_sha: string;
  base_sha_before: string;
  head_sha: string;
  fast_forward: boolean;
  /** Who started that merge: the row's `merged_by` when it is recorded. */
  merged_by?: string;
  /** The secret check record of that merge (`secret_override`, `secret_scan_skipped`), if any. Never a value. */
  secrets?: Record<string, unknown>;
}

/**
 * The most moves stored on one request. Each attempt of a merge stores one
 * (`CR_MERGE_ATTEMPTS` per merge), so a few merges of one request at once
 * fit; the oldest drops first. Each merge reads every stored move before it
 * stores its own, so a dropped move was already found not on the base.
 */
export const MERGE_PENDING_MAX = 8;

/**
 * Append the move a merge attempt is about to push. One UPDATE that keeps
 * every other metadata key and every other attempt's move.
 */
export async function recordMergePending(crId: string, pending: MergePending): Promise<void> {
  const stored = sql`${changeRequests.metadata} -> ${MERGE_PENDING_KEY}::text`;
  const list = sql`(case jsonb_typeof(${stored}) when 'array' then ${stored} else '[]'::jsonb end) || jsonb_build_array(${JSON.stringify(pending)}::jsonb)`;
  // The last MERGE_PENDING_MAX entries.
  const kept = sql`jsonb_path_query_array(${list}, ${`$[last - ${MERGE_PENDING_MAX - 1} to last]`}::jsonpath)`;
  await db
    .update(changeRequests)
    .set({ metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || jsonb_build_object(${MERGE_PENDING_KEY}::text, ${kept})` })
    .where(and(eq(changeRequests.crId, crId), eq(changeRequests.status, 'open')));
}

const SHA = /^[0-9a-f]{40}$/;

/** One stored move, or null when it is malformed. */
function mergePendingEntry(raw: unknown): MergePending | null {
  if (!raw || typeof raw !== 'object') return null;
  const { attempt, commit_sha, base_sha_before, head_sha, fast_forward, merged_by, secrets } = raw as Partial<MergePending>;
  if (typeof attempt !== 'string' || attempt.length === 0) return null;
  if (typeof commit_sha !== 'string' || !SHA.test(commit_sha)) return null;
  if (typeof base_sha_before !== 'string' || !SHA.test(base_sha_before)) return null;
  if (typeof head_sha !== 'string' || !SHA.test(head_sha)) return null;
  if (typeof fast_forward !== 'boolean') return null;
  return {
    attempt,
    commit_sha,
    base_sha_before,
    head_sha,
    fast_forward,
    ...(typeof merged_by === 'string' && isUuid(merged_by) ? { merged_by } : {}),
    ...(secrets && typeof secrets === 'object' ? { secrets } : {}),
  };
}

/** The stored moves of a request (`recordMergePending`), oldest first. A malformed entry is skipped. */
export function mergePendingOf(row: Pick<ChangeRequestRow, 'metadata'>): MergePending[] {
  const raw = (row.metadata as Record<string, unknown> | null)?.[MERGE_PENDING_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.map(mergePendingEntry).filter((entry): entry is MergePending => entry !== null);
}

/**
 * Clear the move merge attempt `attempt` stored: git knows its push did not
 * land. Only that move: every other attempt's move stays. The key goes when
 * the list is empty.
 */
export async function clearMergePending(crId: string, attempt: string): Promise<void> {
  const rest = sql`(select coalesce(jsonb_agg(e.value order by e.ord), '[]'::jsonb)
    from jsonb_array_elements(${changeRequests.metadata} -> ${MERGE_PENDING_KEY}::text) with ordinality as e(value, ord)
    where e.value ->> 'attempt' is distinct from ${attempt})`;
  await db
    .update(changeRequests)
    .set({
      metadata: sql`case when ${rest} = '[]'::jsonb then ${changeRequests.metadata} - ${MERGE_PENDING_KEY}::text
        else ${changeRequests.metadata} || jsonb_build_object(${MERGE_PENDING_KEY}::text, ${rest}) end`,
    })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'open'),
        sql`jsonb_typeof(${changeRequests.metadata} -> ${MERGE_PENDING_KEY}::text) = 'array'`,
        sql`${changeRequests.metadata} -> ${MERGE_PENDING_KEY}::text @> jsonb_build_array(jsonb_build_object('attempt', ${attempt}::text))`,
      ),
    );
}

/**
 * Record that auto-merge held an open request (`metadata.auto_merge`), in one
 * UPDATE that keeps every other metadata key. Written only while `token`
 * holds the lease: a run that lost it writes nothing. `keepFinalHold`: a hold
 * that needs a person stays (the branch still holds the commit it describes).
 * Null when nothing was written: the request is no longer open, the lease is
 * not this run's, or a hold was kept.
 */
export async function recordAutoMergeHeld(
  crId: string,
  record: AutoMergeRecord,
  token: string,
  options: { keepFinalHold?: boolean } = {},
): Promise<ChangeRequestRow | null> {
  const now = new Date();
  const [row] = await db
    .update(changeRequests)
    .set({
      // A hold is activity: the session pushed or opened the request (lastActivityOf).
      metadata: withLastActivity(now, sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [AUTO_MERGE_KEY]: record })}::jsonb`),
      updatedAt: now,
    })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'open'),
        sql`${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} ->> 'token' = ${token}`,
        // `coalesce`: a row with no stored record compares to NULL, and it has no hold to keep.
        options.keepFinalHold
          ? sql`not coalesce(
              ${changeRequests.metadata} -> ${AUTO_MERGE_KEY} ->> 'status' = 'held'
              and coalesce(${changeRequests.metadata} -> ${AUTO_MERGE_KEY} ->> 'retryable', 'false') <> 'true',
              false
            )`
          : undefined,
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Take the auto-merge lease of an open request for `ttlMs`: one atomic
 * UPDATE. False when another run holds an unexpired lease, or the request is
 * not open.
 */
export async function takeAutoMergeLease(crId: string, token: string, ttlMs: number): Promise<boolean> {
  const lease = JSON.stringify({ token, expires_at: new Date(Date.now() + ttlMs).toISOString() });
  const rows = await db
    .update(changeRequests)
    .set({ metadata: sql`jsonb_set(coalesce(${changeRequests.metadata}, '{}'::jsonb), ${`{${AUTO_MERGE_LEASE_KEY}}`}::text[], ${lease}::jsonb)` })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'open'),
        sql`(
          ${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} is null
          or coalesce(${leaseEndSql()} < now(), true)
        )`,
      ),
    )
    .returning({ crId: changeRequests.crId });
  return rows.length > 0;
}

/**
 * Extend the lease `token` holds by `ttlMs`. Changes only `expires_at`: a head
 * noted meanwhile stays. False when the lease is not this run's any more.
 */
export async function renewAutoMergeLease(crId: string, token: string, ttlMs: number): Promise<boolean> {
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const rows = await db
    .update(changeRequests)
    .set({
      metadata: sql`jsonb_set(${changeRequests.metadata}, ${`{${AUTO_MERGE_LEASE_KEY},expires_at}`}::text[], to_jsonb(${expiresAt}::text))`,
    })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} ->> 'token' = ${token}`))
    .returning({ crId: changeRequests.crId });
  return rows.length > 0;
}

/**
 * A run that found the lease taken leaves the head it was asked to check for
 * the holder. False when no lease was there (the holder released meanwhile):
 * the caller runs itself.
 */
export async function noteAutoMergePendingHead(crId: string, headSha: string): Promise<boolean> {
  const rows = await db
    .update(changeRequests)
    .set({
      metadata: sql`jsonb_set(${changeRequests.metadata}, ${`{${AUTO_MERGE_LEASE_KEY},pending_head}`}::text[], to_jsonb(${headSha}::text))`,
    })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} is not null`))
    .returning({ crId: changeRequests.crId });
  return rows.length > 0;
}

/**
 * The head another run asked for while `token` held the lease, read and
 * cleared in one statement.
 */
export async function takeAutoMergePendingHead(crId: string, token: string): Promise<string | null> {
  const [row] = await db.execute<{ pending: string | null }>(sql`
    update ${changeRequests} as cr
       set metadata = cr.metadata #- ${`{${AUTO_MERGE_LEASE_KEY},pending_head}`}::text[]
      from (select cr_id, metadata -> ${AUTO_MERGE_LEASE_KEY} ->> 'pending_head' as pending
              from ${changeRequests}
             where cr_id = ${crId} and metadata -> ${AUTO_MERGE_LEASE_KEY} ->> 'token' = ${token}
             for update) as before
     where cr.cr_id = before.cr_id and before.pending is not null
    returning before.pending`);
  return row?.pending ?? null;
}

/**
 * Release the lease `token` holds, whatever the request's status: one
 * statement that removes the lease and returns the head a push noted in it
 * (`pendingHead`), so that head is never removed unread. `row` is the request
 * as it stands after the release. Null when the lease was not this run's.
 */
export async function releaseAutoMergeLease(
  crId: string,
  token: string,
): Promise<{ row: ChangeRequestRow; pendingHead: string | null } | null> {
  // The lease as it stands, locked: a head noted meanwhile is in it.
  const held = db
    .select({
      crId: changeRequests.crId,
      pendingHead: sql<string | null>`${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} ->> 'pending_head'`.as('pending_head'),
    })
    .from(changeRequests)
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata} -> ${AUTO_MERGE_LEASE_KEY} ->> 'token' = ${token}`))
    .for('update')
    .as('held');
  const [released] = await db
    .update(changeRequests)
    .set({ metadata: sql`${changeRequests.metadata} - ${AUTO_MERGE_LEASE_KEY}::text` })
    .from(held)
    .where(eq(changeRequests.crId, held.crId))
    .returning({ ...getTableColumns(changeRequests), pendingHead: held.pendingHead });
  if (!released) return null;
  const { pendingHead, ...row } = released;
  return { row, pendingHead };
}

/** Automatic merges in `projectId` since `since` (the daily brake, change-request-automerge.ts). */
export async function countAutoMergesSince(projectId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'merged'),
        gt(changeRequests.mergedAt, since),
        sql`${changeRequests.metadata} -> 'auto_merge' ->> 'status' = 'merged'`,
      ),
    );
  return row?.count ?? 0;
}

/**
 * The open requests `sessionId` opened from branch `headRef`, oldest first:
 * only those its own credential opened while the flag was on
 * (`auto_merge_origin`). A request a person opened that names the session as
 * its origin is never one of them.
 */
export function openChangeRequestsOfSessionBranch(
  projectId: string,
  headRef: string,
  sessionId: string,
): Promise<ChangeRequestRow[]> {
  return db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.headRef, headRef),
        eq(changeRequests.originSessionId, sessionId),
        sql`${changeRequests.metadata} ->> ${AUTO_MERGE_ORIGIN_KEY} = ${sessionId}`,
        eq(changeRequests.status, 'open'),
      ),
    )
    .orderBy(asc(changeRequests.number))
    .limit(10);
}

/**
 * Close an open request. Lost race: it is merged or closed already, or
 * `guard` no longer holds. `closedBy` null: the platform closed it (the
 * expiry job, change-request-expiry.ts).
 */
export function closeChangeRequest(
  crId: string,
  closedBy: string | null,
  options: { guard?: SQL } = {},
): Promise<TransitionResult<ChangeRequestRow>> {
  const now = new Date();
  return transitionStatus(changeRequests, changeRequests.status, CHANGE_REQUEST_TRANSITIONS.close, {
    where: eq(changeRequests.crId, crId),
    set: { closedAt: now, closedBy, updatedAt: now },
    guard: options.guard,
  });
}

/** Reopen a closed request. Lost race: it is open or merged. A reopen is activity (`lastActivityOf`). */
export function reopenChangeRequest(crId: string): Promise<TransitionResult<ChangeRequestRow>> {
  const now = new Date();
  return transitionStatus(changeRequests, changeRequests.status, CHANGE_REQUEST_TRANSITIONS.reopen, {
    where: eq(changeRequests.crId, crId),
    set: { closedAt: null, closedBy: null, updatedAt: now, metadata: withLastActivity(now) },
  });
}

/** A request a merge carried, with what its merge notice needs (`emitChangeRequestsMerged`). Never served. */
export interface LandedChangeRequest {
  ref: ChangeRequestRef;
  originSessionId: string | null;
  createdBy: string;
}

/** The most open requests on one base a merge checks for carried work. */
const LANDED_CHECK_LIMIT = 200;

/**
 * Marks merged every other open request on `baseRef` whose head the merge
 * carried into the base, and returns them (KRTX-3371): its head is on the new
 * tip and was not on the base before the merge (`resolveLanded` decides). Merging the top of a
 * stack fast-forwards the base past every request below it; those stayed
 * `open` forever. `resolveLanded` maps each head ref that landed to its tip.
 * The update is guarded on `status = 'open'`, so a request closed or merged
 * meanwhile keeps its own outcome.
 *
 * A carried request keeps its own metadata, its auto-merge record included:
 * no check decided it, so it never serves `merge_mode: "auto"`. Only an
 * auto-merge lease a run held on it goes.
 */
export async function markChangeRequestsLanded(input: {
  projectId: string;
  baseRef: string;
  exceptCrId: string;
  mergedBy: string;
  merge: { merge_commit_sha: string; base_sha_before: string };
  resolveLanded: (headRefs: string[]) => Promise<Map<string, string>>;
}): Promise<LandedChangeRequest[]> {
  const open = await db
    .select({ crId: changeRequests.crId, number: changeRequests.number, headRef: changeRequests.headRef })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, input.projectId),
        eq(changeRequests.baseRef, input.baseRef),
        eq(changeRequests.status, 'open'),
        ne(changeRequests.crId, input.exceptCrId),
      ),
    )
    .orderBy(asc(changeRequests.number))
    .limit(LANDED_CHECK_LIMIT);
  if (open.length === 0) return [];
  const landed = await input.resolveLanded([...new Set(open.map((row) => row.headRef))]);
  const marked: LandedChangeRequest[] = [];
  for (const row of open) {
    const tip = landed.get(row.headRef);
    if (!tip) continue;
    const [updated] = await db
      .update(changeRequests)
      .set({
        status: 'merged',
        mergedAt: new Date(),
        mergedBy: input.mergedBy,
        mergeCommitSha: input.merge.merge_commit_sha,
        headCommitSha: tip,
        baseCommitSha: input.merge.base_sha_before,
        metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) - ${AUTO_MERGE_LEASE_KEY}::text`,
        updatedAt: new Date(),
      })
      .where(and(eq(changeRequests.crId, row.crId), eq(changeRequests.status, 'open')))
      .returning({
        crId: changeRequests.crId,
        number: changeRequests.number,
        originSessionId: changeRequests.originSessionId,
        createdBy: changeRequests.createdBy,
      });
    if (updated) {
      marked.push({ ref: { cr_id: updated.crId, number: updated.number }, originSessionId: updated.originSessionId, createdBy: updated.createdBy });
    }
  }
  return marked;
}

/** One merge, as every request it landed records it: same base, merge commit and base before it. */
export interface MergeKey {
  projectId: string;
  baseRef: string;
  mergeCommitSha: string;
  baseCommitSha: string;
}

function sameMerge(key: MergeKey): SQL | undefined {
  return and(
    eq(changeRequests.projectId, key.projectId),
    eq(changeRequests.baseRef, key.baseRef),
    eq(changeRequests.mergeCommitSha, key.mergeCommitSha),
    eq(changeRequests.baseCommitSha, key.baseCommitSha),
    eq(changeRequests.status, 'merged'),
  );
}

/** The merged requests of one merge, lowest number first (at most 200: the most a merge marks). */
export function changeRequestsOfMerge(key: MergeKey): Promise<ChangeRequestRow[]> {
  return db.select().from(changeRequests).where(sameMerge(key)).orderBy(asc(changeRequests.number)).limit(LANDED_CHECK_LIMIT + 1);
}

/**
 * The most revert commits stored for one merge. Each attempt of a revert
 * stores one (`CR_MERGE_ATTEMPTS` per revert), so a few reverts of one merge
 * at once fit; the oldest drops first.
 */
export const REVERT_PENDING_MAX = 8;

/**
 * Store the revert commit the service built for one merge, before it pushes
 * the commit (`change-request-revert.ts`). Appended, never replaced: two
 * reverts of one merge at once each store their own, and the commit whose
 * push landed must stay when the other stores after it. A later revert reads
 * every stored commit (`revertPendingCommitsOf`). The rows of the merge that
 * already have a revert record are left as they are.
 */
export async function recordRevertPending(merge: MergeKey, commitSha: string): Promise<void> {
  const list = sql`array_append(coalesce(${changeRequests.revertPendingCommitShas}, '{}'::text[]), ${commitSha}::text)`;
  await db
    .update(changeRequests)
    .set({
      // The last REVERT_PENDING_MAX entries.
      revertPendingCommitShas: sql`(${list})[greatest(1, cardinality(${list}) - ${REVERT_PENDING_MAX} + 1):]`,
      // Transition: an API build from before the list may still run during a
      // deploy. It reads the single column, so the newest commit goes there too.
      revertPendingCommitSha: commitSha,
      updatedAt: new Date(),
    })
    .where(and(sameMerge(merge), isNull(changeRequests.revertCommitSha)));
}

/**
 * The revert commits stored for a row's merge (`recordRevertPending`), oldest
 * first, then the single column. Transition: an API build from before the list
 * writes only `revert_pending_commit_sha`, so a commit it stored is read too.
 */
export function revertPendingCommitsOf(row: Pick<ChangeRequestRow, 'revertPendingCommitShas' | 'revertPendingCommitSha'>): string[] {
  const list = row.revertPendingCommitShas ?? [];
  const single = row.revertPendingCommitSha;
  return single && !list.includes(single) ? [...list, single] : list;
}

/**
 * Record a revert that landed (`change-request-revert.ts`) on every merged
 * request of that one merge: the request reverted, and the requests its merge
 * carried (`markChangeRequestsLanded` gave them the same merge commit and
 * base). One UPDATE; `status` stays `merged`. A row a revert already recorded
 * keeps its record. Empty when another revert recorded the merge first. The
 * stored revert commits (`recordRevertPending`) are cleared: once the
 * record exists, no revert of the merge reads them again.
 */
export async function recordChangeRequestRevert(
  merge: MergeKey,
  revert: { revertCommitSha: string; revertedBy: string },
): Promise<ChangeRequestRow[]> {
  const now = new Date();
  const rows = await db
    .update(changeRequests)
    .set({
      revertCommitSha: revert.revertCommitSha,
      revertedBy: revert.revertedBy,
      revertedAt: now,
      revertPendingCommitShas: null,
      revertPendingCommitSha: null,
      updatedAt: now,
    })
    .where(and(sameMerge(merge), isNull(changeRequests.revertCommitSha)))
    .returning();
  return rows.sort((a, b) => a.number - b.number);
}

/**
 * Next per-project CR number. The table has a unique index on
 * (project_id, number) so a race between two opens surfaces as 23505.
 */
export async function getNextCrNumber(projectId: string): Promise<number> {
  const [row] = await db
    .select({ max: sql<number>`coalesce(max(${changeRequests.number}), 0)` })
    .from(changeRequests)
    .where(eq(changeRequests.projectId, projectId));
  return (row?.max ?? 0) + 1;
}

/** Insert one change request with its next per-project number, retrying the
 *  allocation on a (project_id, number) unique-index collision — two opens of
 *  the same project can race. The loser re-allocates after the winner's row
 *  lands and inserts. Drizzle wraps every pg failure in a DrizzleQueryError
 *  whose own message is only "Failed query: …"; the pg detail (SQLSTATE 23505,
 *  "duplicate key …") hangs off `cause` (prod, 2026-11-07: a `duplicate key`
 *  regex on the outer message never matched and a racing open paged as an
 *  unhandled 500). Classify with isUniqueViolation, which reads the chain,
 *  like the wallet's duplicate guard does.
 *
 *  `eachAttempt` runs each allocation and insert: inside a transaction, pass
 *  `withDbTransaction` so each attempt is a savepoint (a collision aborts only
 *  that attempt, not the caller's transaction).
 */
export async function insertChangeRequest(
  values: Omit<typeof changeRequests.$inferInsert, 'number'>,
  eachAttempt: <T>(attempt: () => Promise<T>) => Promise<T> = (attempt) => attempt(),
): Promise<typeof changeRequests.$inferSelect | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await eachAttempt(async () => {
        const number = await getNextCrNumber(values.projectId);
        const [row] = await db
          .insert(changeRequests)
          .values({ ...values, number })
          .returning();
        return row;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return null;
}

/** A UUID (the canonical cr_id) or a bare per-project number ("233", "#233"
 *  — the number the UI and the CLI display). Anything else can never match:
 *  returning null instead of handing Postgres a non-UUID is what keeps a
 *  malformed id a 404 rather than a 500 (prod, 2026-10-18: a caller passed
 *  the CR number to the merge route and the uuid cast 500-ed).
 */
export async function getCrById(crId: string, projectId: string) {
  const ref = crId.replace(/^#/, '');
  // `number` is int4: a digit string above 2^31-1 would bind as 22003
  // (integer out of range) — a 500, not the 404 this lookup promises.
  const num = Number(ref);
  const byNumber = /^\d+$/.test(ref) && num <= 2147483647;
  if (!isUuid(ref) && !byNumber) return null;
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        // The (project_id, number) unique index serves the number lookup; a
        // number can never be a UUID, so the two shapes never collide.
        byNumber ? eq(changeRequests.number, num) : eq(changeRequests.crId, ref),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** One human "please change this" note recorded against a CR. */
export interface RequestedChange {
  text: string;
  by: string; // userId
  at: string; // ISO
}

/** Read the requested-changes log off a CR's metadata (safe on any shape). */
export function requestedChangesOf(row: ChangeRequestRow): RequestedChange[] {
  const list = (row.metadata as Record<string, unknown> | null)?.requested_changes;
  return Array.isArray(list) ? (list as RequestedChange[]) : [];
}

/**
 * Append a human "request changes" note to a CR's metadata. CRs have no comment
 * table (git is the source of truth for content), so the review feedback lives
 * here — persistent, and surfaced back in the Review Center detail so the ask is
 * never lost. Returns the updated row, or null if the CR is gone.
 */
export async function recordRequestedChange(
  crId: string,
  projectId: string,
  entry: RequestedChange,
): Promise<ChangeRequestRow | null> {
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  const now = new Date();
  // A merge of its own key, never the whole object read above: auto-merge
  // writes its own keys (lease, record) meanwhile. A request for changes is
  // activity (`lastActivityOf`).
  const [row] = await db
    .update(changeRequests)
    .set({
      metadata: withLastActivity(
        now,
        sql`jsonb_set(
          coalesce(${changeRequests.metadata}, '{}'::jsonb),
          '{requested_changes}',
          (case when jsonb_typeof(${changeRequests.metadata} -> 'requested_changes') = 'array'
                then ${changeRequests.metadata} -> 'requested_changes' else '[]'::jsonb end) || ${JSON.stringify([entry])}::jsonb
        )`,
      ),
      updatedAt: now,
    })
    // crId may be the display number ("233", "#233") that getCrById just
    // resolved — bind the write to the resolved canonical id, never the raw
    // argument, or a numeric id would 22P02 the update it just earned.
    .where(and(eq(changeRequests.crId, cr.crId), eq(changeRequests.projectId, projectId)))
    .returning();
  return row ?? null;
}
