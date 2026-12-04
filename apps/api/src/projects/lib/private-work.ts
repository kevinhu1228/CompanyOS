/**
 * Other people's private work, as a workspace admin reads the workspace-wide
 * logs (the audit log, the gateway log).
 *
 * A private session, a session shared with others but not the reader, and a
 * thread of a private channel the reader is not in are "closed" to the reader.
 * The rule is the session list's (`sessionListViewerSql`), so a log never says
 * more about a session than the list and the session itself would. Account
 * session oversight (`hasAccountSessionOversight`, the owner-only Security
 * setting) opens every one, as it opens the sessions themselves.
 */
import { auditEventsAll, projectSessions } from '@kortix/db';
import { type SQL, and, eq, inArray, or, sql } from 'drizzle-orm';
import { hasAccountSessionOversight } from '../../iam/session-oversight';
import { db } from '../../shared/db';
import { hiddenSpaceIds } from '../../shared/space-access';
import { projectsView } from '../../workspaces/rows';
import { sessionListViewerSql } from './session-list';

export interface PrivateWorkReader {
  userId: string;
  /** The session-bound credential's session (`callerKortixSessionId`), null for a person. */
  bound: string | null;
  /** An agent principal's credential (`isAgentPrincipalActor`): read by the session list's agent rule, never as its launcher. */
  agentPrincipal: boolean;
}

/**
 * Of `sessionIds` in one project, the sessions closed to the reader. A
 * session-bound credential never holds oversight. A session id with no row
 * (purged) is not closed: nothing is known to keep private.
 *
 * `canManageProject`: the reader holds manager standing, which lists the
 * workspace's trigger runs to them in the session list too.
 */
export async function sessionsClosedTo(input: {
  projectId: string;
  accountId: string;
  reader: PrivateWorkReader;
  canManageProject: boolean;
  sessionIds: readonly (string | null | undefined)[];
}): Promise<Set<string>> {
  const ids = [...new Set(input.sessionIds.filter((id): id is string => !!id))];
  const closed = new Set<string>();
  if (ids.length === 0) return closed;
  const { userId, bound } = input.reader;
  if (bound === null && (await hasAccountSessionOversight(userId, input.accountId))) return closed;
  const open = sessionListViewerSql({
    scope: 'project',
    allowDeleted: true,
    viewerId: userId,
    boundCredentialSessionId: bound,
    agentPrincipal: input.reader.agentPrincipal,
    canManageProject: bound === null && input.canManageProject,
    accountSessionOversight: false,
    hiddenSpaceIds: await hiddenSpaceIds(input.projectId, userId, bound),
  });
  // Far below the 65,535 bind-parameter limit per statement.
  for (let i = 0; i < ids.length; i += 5_000) {
    const rows = await db
      .select({ sessionId: projectSessions.sessionId })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.projectId, input.projectId),
          inArray(projectSessions.sessionId, ids.slice(i, i + 5_000)),
          // The rule can be NULL for a row (a NULL `initiator_type` in the
          // trigger clause): NULL is not "open", so it is closed.
          sql`not coalesce((${open}), false)`,
        ),
      );
    for (const row of rows) closed.add(row.sessionId);
  }
  return closed;
}

/**
 * The audit rows a free-text search may return to the reader, as a condition
 * on `audit_events_all`: no row of a session closed to them. It is the rule
 * `redactPrivateAuditRows` applies when `searching`, moved into the query, so
 * the page, `next_cursor` and the export's cursor count only rows the reader
 * is shown: an empty page never carries a cursor past hidden rows.
 * `undefined`: no row is closed (session oversight).
 *
 * A row is judged by the session it names, in that session's own project,
 * whatever project the row names (as `redactPrivateAuditRows` judges it).
 * `projectIds`: the projects whose sessions the rows can name (default: every
 * project of the account). A session outside them is closed: its private
 * channels are not known here. So every row `redactPrivateAuditRows` would
 * drop from a search is already out: a caller need not redact a page this
 * condition selected.
 */
export async function auditSearchOpenToSql(input: {
  accountId: string;
  reader: PrivateWorkReader;
  projectIds?: readonly string[];
  managesProject: (projectId: string) => Promise<boolean>;
}): Promise<SQL | undefined> {
  const { userId, bound } = input.reader;
  if (bound === null && (await hasAccountSessionOversight(userId, input.accountId))) return undefined;
  const projectIds = input.projectIds
    ?? (await db.select({ projectId: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, input.accountId))).map((row) => row.projectId);
  // A session's private channel belongs to its project, so one union serves every project.
  const hidden = new Set<string>();
  const managed: string[] = [];
  const unmanaged: string[] = [];
  // One project at a time: the IAM memos the first check fills serve the next ones.
  for (const projectId of projectIds) {
    for (const id of await hiddenSpaceIds(projectId, userId, bound)) hidden.add(id);
    (bound === null && (await input.managesProject(projectId)) ? managed : unmanaged).push(projectId);
  }
  const s = projectSessions;
  const inProjects = (ids: string[], canManageProject: boolean) =>
    ids.length === 0
      ? undefined
      : and(
          inArray(s.projectId, ids),
          sessionListViewerSql({
            scope: 'project',
            allowDeleted: true,
            viewerId: userId,
            boundCredentialSessionId: bound,
            agentPrincipal: input.reader.agentPrincipal,
            canManageProject,
            accountSessionOversight: false,
            hiddenSpaceIds: hidden,
          }),
        );
  const open = or(inProjects(managed, true), inProjects(unmanaged, false)) ?? sql`false`;
  // NULL is not "open" (see `sessionsClosedTo`). The lookup is one primary-key probe per candidate row.
  return sql`(${auditEventsAll.sessionId} is null or not exists (
    select 1 from ${projectSessions}
     where ${s.sessionId} = ${auditEventsAll.sessionId}
       and not coalesce((${open}), false)))`;
}

type AuditLikeRow = {
  accountId: string | null;
  resourceId: string | null;
  sourceRecordId: string | null;
  projectId: string | null;
  sessionId: string | null;
  inputSummary: unknown;
  outputSummary: unknown;
  inputSha256: string | null;
  outputSha256: string | null;
  errorMessage: string | null;
  before: unknown;
  after: unknown;
  metadata: Record<string, unknown> | null;
};

/**
 * Audit rows of sessions closed to the reader keep their metadata (who, what
 * action, when, outcome, error code) and lose their content: tool input and
 * output summaries, their SHA-256 digests (unsalted: a guess could be
 * confirmed), the error text, before and after, the resource and source
 * record ids (a message event names its text's digest there), and the
 * metadata (request targets, secret names). With a free-text search the rows go entirely:
 * a match would say what the closed content holds.
 *
 * `managesProject`: does the reader hold manager standing in this project
 * (`project.members.manage`)? It lists the project's trigger runs to them, as
 * the session list does. `audit.read` alone is not that standing.
 */
export async function redactPrivateAuditRows<T extends AuditLikeRow>(
  rows: T[],
  reader: PrivateWorkReader,
  opts: { searching: boolean; managesProject: (projectId: string) => Promise<boolean> },
): Promise<T[]> {
  // A row is judged by its session's own project, never by the project the
  // row names: the two can differ (a request path names one project, its
  // credential's session lives in another), and a row with no project still
  // names its session. The row's account is the log being read: session
  // oversight there opens it.
  const accountOf = new Map<string, string>();
  for (const row of rows) if (row.sessionId && row.accountId && !accountOf.has(row.sessionId)) accountOf.set(row.sessionId, row.accountId);
  const named = [...accountOf.keys()];
  const byProject = new Map<string, { accountId: string; sessionIds: string[] }>();
  // Far below the 65,535 bind-parameter limit per statement.
  for (let i = 0; i < named.length; i += 5_000) {
    const placed = await db
      .select({ sessionId: projectSessions.sessionId, projectId: projectSessions.projectId })
      .from(projectSessions)
      .where(inArray(projectSessions.sessionId, named.slice(i, i + 5_000)));
    for (const row of placed) {
      const entry = byProject.get(row.projectId) ?? { accountId: accountOf.get(row.sessionId)!, sessionIds: [] };
      entry.sessionIds.push(row.sessionId);
      byProject.set(row.projectId, entry);
    }
  }
  const closed = new Set<string>();
  for (const [projectId, { accountId, sessionIds }] of byProject) {
    const canManageProject = await opts.managesProject(projectId);
    for (const id of await sessionsClosedTo({ projectId, accountId, reader, canManageProject, sessionIds })) closed.add(id);
  }
  if (closed.size === 0) return rows;
  const isClosed = (row: T) => row.sessionId !== null && closed.has(row.sessionId);
  if (opts.searching) return rows.filter((row) => !isClosed(row));
  return rows.map((row) =>
    isClosed(row)
      ? {
          ...row,
          inputSummary: null,
          outputSummary: null,
          inputSha256: null,
          outputSha256: null,
          errorMessage: null,
          before: null,
          after: null,
          resourceId: null,
          sourceRecordId: null,
          metadata: {},
        }
      : row,
  );
}
