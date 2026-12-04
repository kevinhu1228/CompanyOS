/**
 * Who besides its creator could reach a session, as SQL over the session rows
 * (Config Volume Plan P6.1). A session that another person could reach at any
 * moment never mounts its creator's personal folders again: another person's
 * turn can leave code and files in its box and its workspace, and they stay
 * after the reach ends. `project_sessions.reached_by_others_at` records that
 * moment. It is set once, here, and never cleared; no route and no client
 * writes it.
 *
 * Set where reach widens (`widenSessionReach` in ./service.ts), where a
 * sharing is written in either direction (connectors/share.ts
 * `setSessionSharing`, projects/trigger-session-access.ts), before a Space
 * narrows (projects/lib/session-groups.ts), on a turn for a person other than
 * the creator (projects/lib/on-behalf-of.ts), and when a session is created
 * reachable (`markSessionReachedAtCreate`). Read by `REACHED_BY_OTHERS`, and so
 * by `isPersonalSession`.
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
 * The sessions a write lets more people reach: a session and the sessions it
 * started, at any depth (its sharing, its filing into a Space); every session
 * of a Space and the sessions those started, at any depth (the Space's
 * sharing). A started session is reached through its starter's agent and its
 * starter's Space (`REACHED_BY_OTHERS`).
 */
export type ReachScope = { sessionAndStarted: string; projectId: string } | { groupId: string; projectId: string };

/**
 * The sessions of `scope` as a `with recursive reached(session_id, depth)`
 * clause: its roots at depth 0, the sessions each one started below, down to
 * `STARTER_DEPTH`.
 */
export function reachScopeCte(scope: ReachScope): SQL {
  const roots = 'sessionAndStarted' in scope ? sql`r.session_id = ${scope.sessionAndStarted}` : sql`r.group_id = ${scope.groupId}::uuid`;
  return sql`
    with recursive reached(session_id, depth) as (
      select r.session_id, 0 from kortix.project_sessions r where r.project_id = ${scope.projectId}::uuid and ${roots}
      union all
      select c.session_id, t.depth + 1
        from reached t
        join kortix.project_sessions c on c.project_id = ${scope.projectId}::uuid and ${sql.raw(STARTER_OF('c'))} = t.session_id
       where t.depth < ${STARTER_DEPTH})`;
}

/**
 * After a write of session `sessionId`'s sharing (connectors/share.ts
 * `setSessionSharing`), in either direction: the session and every session it
 * started, at any depth, that another person reaches now or reached until now
 * carry the mark. A Bot chat's sharing is written so (projects/lib/bots), and
 * so are the sessions it started.
 */
export async function markSessionAndStarted(executor: Executor, sessionId: string): Promise<void> {
  await markReachedSessions(
    executor,
    sql`select session_id from reached`,
    sql`
    with recursive reached(session_id, project_id, depth) as (
      select r.session_id, r.project_id, 0 from kortix.project_sessions r where r.session_id = ${sessionId}
      union all
      select c.session_id, c.project_id, t.depth + 1
        from reached t
        join kortix.project_sessions c on c.project_id = t.project_id and ${sql.raw(STARTER_OF('c'))} = t.session_id
       where t.depth < ${STARTER_DEPTH})`,
  );
}

/**
 * The create's last statements, in its transaction, before any box boots: the
 * new session is marked when it is born reachable (created shared, created in
 * a Space another person sees, started by a session that is reached or
 * marked: `REACHED_BY_OTHERS`), or when it is a fork (`forkSourceId`) of a
 * session that is marked, not private, reached, or another person's: the
 * fork's log holds that session's turns, other people's instructions. First
 * one statement waits until no write that widens the project's reach is open
 * (`SESSION_REACH_LOCK`), so a starter shared at the same moment is read as
 * shared.
 */
export async function markSessionReachedAtCreate(tx: Executor, projectId: string, sessionId: string, forkSourceId: string | null): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${sessionReachLockKey(sql`${projectId}::uuid::text`)})`);
  await tx.execute(sql`
    update kortix.project_sessions n
       set reached_by_others_at = now()
     where n.session_id = ${sessionId}
       and n.reached_by_others_at is null
       and (exists (select 1 from kortix.project_sessions s
                     where s.session_id = n.session_id
                       and (s.visibility <> 'private' or ${REACHED_BY_OTHERS}))
            or exists (select 1 from kortix.project_sessions s
                        where s.session_id = ${forkSourceId}
                          and (s.reached_by_others_at is not null
                               or s.visibility <> 'private'
                               or s.created_by is distinct from n.created_by
                               or ${REACHED_BY_OTHERS})))`);
}
