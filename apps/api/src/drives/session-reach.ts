/**
 * Who besides its creator could reach a session, as SQL over the session rows
 * (Config Volume Plan P6.1). A session that another person could reach at any
 * moment never mounts its creator's personal folders again: another person's
 * turn can leave code and files in its box and its workspace, and they stay
 * after the reach ends. `project_sessions.reached_by_others_at` records that
 * moment. It is set once, here, and never cleared; no route and no client
 * writes it.
 *
 * Set where reach widens (`widenSessionReach` in ./service.ts, the session's
 * own sharing in connectors/share.ts `setSessionSharing`) and when a session is
 * created reachable (`markSessionReachedAtCreate`). Read by
 * `REACHED_BY_OTHERS`, and so by `isPersonalSession`.
 */
import { type SQL, sql } from 'drizzle-orm';

/** The session that started a session row aliased `a`, or null. */
export const STARTER_OF = (a: string) => `coalesce(${a}.parent_session_id, ${a}.metadata->>'spawned_by_session')`;

/**
 * How many starters a walk of the started sessions goes, up or down. A chain
 * longer than this is never made, and a cycle ends here. A walk that reaches
 * it fails closed: a session with a starter that far up counts as reached
 * (`REACHED_BY_OTHERS`), and a write whose sessions go that far down is not
 * made (`widenSessionReach`).
 */
export const STARTER_DEPTH = 32;

/**
 * SQL over a session row aliased `s`: a person other than the session's
 * creator could reach it, through the chain of sessions that started it (the
 * session, its starter, the starter's starter, up to the root):
 * - a session of the chain carries the mark, the session itself too: another
 *   person could reach it once, and the folders never come back;
 * - a session that started it is not private: whoever may prompt that
 *   session prompts its agent, and the agent prompts the sessions it started;
 * - the Space of one of them is seen by another person. A Space shares the
 *   sessions in it, and the sessions they started, with everyone who sees it
 *   (shared/session-group-access.ts): a `project` Space, a Space another
 *   person created, or one shared with another person. Counted whatever
 *   `session_groups` says: a Space that shares nothing while the flag is off
 *   shares again when it is turned on, and nothing follows that flip;
 * - the chain goes on past `STARTER_DEPTH`: not known, so reached.
 * The session's own `visibility` is not read here (`isPersonalSession` does).
 */
export const REACHED_BY_OTHERS = sql.raw(`exists (
  with recursive chain(session_id, starter, visibility, group_id, marked, depth) as (
    select s.session_id, ${STARTER_OF('s')}, s.visibility::text, s.group_id, s.reached_by_others_at is not null, 0
    union all
    select p.session_id, ${STARTER_OF('p')}, p.visibility::text, p.group_id, p.reached_by_others_at is not null, c.depth + 1
      from chain c
      join kortix.project_sessions p on p.project_id = s.project_id and p.session_id = c.starter
     where c.depth < ${STARTER_DEPTH})
  select 1 from chain c
   where c.marked
      or (c.depth > 0 and c.visibility <> 'private')
      or (c.depth = ${STARTER_DEPTH} and c.starter is not null)
      or exists (select 1 from kortix.project_session_groups g
                  where g.project_id = s.project_id
                    and g.group_id = c.group_id
                    and (g.visibility = 'project'
                         or g.created_by is distinct from s.created_by
                         or exists (select 1 from kortix.project_session_group_members m
                                     where m.group_id = g.group_id and m.user_id is distinct from s.created_by))))`);

/**
 * Prefix of a project's reach lock, an advisory lock keyed by project. A write
 * that lets more people reach the project's sessions holds it until it commits
 * (`widenSessionReach`), so two such writes never overlap. A mount pass that
 * can add a person's folder to a box waits on it before it reads the session
 * (`sessionFacts`), and so does a session create before it marks the new row.
 */
export const SESSION_REACH_LOCK = 'session-reach:';
export const sessionReachLockKey = (projectId: SQL) => sql`hashtextextended(${SESSION_REACH_LOCK} || ${projectId}, 0)`;

/** An executor that runs one statement: `db` or an open transaction. */
type Executor = { execute: (query: SQL) => Promise<unknown> };

/**
 * Marks each session that `sessionIds` (SQL that selects session ids) names
 * and that another person can reach now: it is not private, or
 * `REACHED_BY_OTHERS`. A marked session keeps its first mark. `prefix`: a
 * `with` clause the selection reads.
 */
export async function markReachedSessions(executor: Executor, sessionIds: SQL, prefix: SQL = sql``): Promise<void> {
  await executor.execute(sql`
    ${prefix}
    update kortix.project_sessions s
       set reached_by_others_at = now()
     where s.session_id in (${sessionIds})
       and s.reached_by_others_at is null
       and (s.visibility <> 'private' or ${REACHED_BY_OTHERS})`);
}

/**
 * In the create's transaction, after the insert and before any box boots: a
 * session born reachable is marked (created shared, created in a Space
 * another person sees, or started by a session that is reached or marked).
 * First one statement waits until no write that widens the project's reach is
 * open (`SESSION_REACH_LOCK`), so a starter shared at the same moment is read
 * as shared. Returns the mark, or null.
 */
export async function markSessionReachedAtCreate(tx: Executor, projectId: string, sessionId: string): Promise<Date | null> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${sessionReachLockKey(sql`${projectId}::uuid::text`)})`);
  await markReachedSessions(tx, sql`${sessionId}`);
  const rows = (await tx.execute(sql`
    select reached_by_others_at as "at" from kortix.project_sessions where session_id = ${sessionId}`)) as unknown as Array<{ at: Date | string | null }>;
  const at = rows[0]?.at ?? null;
  return at === null ? null : new Date(at);
}
