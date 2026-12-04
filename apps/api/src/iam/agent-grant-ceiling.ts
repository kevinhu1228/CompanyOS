/**
 * Non-escalation: a governed agent writes into any agent's grant only what it
 * holds itself.
 *
 * `kortix_permissions` is the real limit of a governed agent (its default
 * ceiling is every grantable action, see agent-principal.ts). A principal that
 * may rewrite a grant without this bound may hand itself `all`: an agent with
 * `project.agent.write` + `project.gitops.merge` merged a CR raising itself to
 * `all`, and one with a narrow `secrets:` list granted itself another secret
 * (Strix, staging promotion #9016, 2026-10-03). People are bounded the same way
 * by `assertWriterMayAssign` in IAM.
 *
 * Every path that writes an agent grant checks the grants before and after
 * the write: a route through `assertNoGrantEscalation`
 * (`middleware/agent-grant-ceiling.ts`), the change request merge service
 * and the config write path through `assertNoGrantEscalationBy` here. Only
 * ADDED items are checked: narrowing, disabling or removing an agent is
 * allowed. An agent dropped from a governed manifest resolves to an empty
 * grant: a narrowing.
 *
 * Two grants are not per agent. Both sides of every write path come from the
 * shared builder (`grantsByAgent`, an `AgentGrantMap`), which carries them:
 * - Governance. A manifest that declares agents (or holds an agent error, or
 *   does not read) governs them; one that declares none runs every agent with
 *   no grant (unrestricted up to the launcher's role, `grantFromLoadedAgents`).
 *   A write from governed to ungoverned is a widening, allowed only to a
 *   writer that holds every grant (`holdsEveryGrant`).
 * - The `default` session. It runs with the grant of `default_agent`, or with
 *   no restriction when none names an enabled agent. It is checked as one
 *   more target: removing `default_agent`, or pointing it at a wider agent,
 *   adds what the writer must hold.
 * Humans and sessions that borrow a human's authority are not affected.
 */
import { canonicalizeGrantActions } from './agent-scope';
import type { AgentGrant } from '@kortix/db';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { AgentGrantMap } from './agent-grant-map';
import { authorize } from './authorize';
import { buildDenialError } from './denial-message';
import type { Actor } from './actor';

// The request readers `isGovernedAgentWriter` and `assertNoGrantEscalation`
// read the Hono context, so they live in `middleware/agent-grant-ceiling.ts`;
// route handlers import them from there. Not re-exported here: the change
// request merge service (projects/change-request-merge.ts) imports this module,
// and the worker must not load the request middleware.

/**
 * `policy_sets` is not a list of things held: rule sets are not ordered by
 * privilege, so ANY change to any agent's `policy_sets` (add, change, remove)
 * needs the writer to hold `project.connector.write` — the trust that edits
 * the rules themselves. Without it an agent with only `project.agent.write`
 * could move itself to a looser set.
 *
 * `subagents` (an explicit list) lets a session with no person behind it start
 * those agents (KRTX-5366). A writer may name only agents it may start that way
 * itself: its own agent or one its own list names.
 *
 * `governance`: the write leaves a governed manifest ungoverned, so every
 * agent runs with no grant (see the header); `item` is `agents`.
 *
 * The `default` session is the target `default` (no agent is ever named so).
 */
export type GrantDimension = 'permissions' | 'connectors' | 'secrets' | 'apps' | 'policy_sets' | 'subagents' | 'governance';
export interface GrantEscalation {
  target: string;
  dimension: GrantDimension;
  item: string;
}
type Items = string[] | 'all';

type ListDimension = Exclude<GrantDimension, 'policy_sets' | 'subagents' | 'governance'>;
const DIMENSIONS: ListDimension[] = ['permissions', 'connectors', 'secrets', 'apps'];
/** The IAM permission that may change `policy_sets` (see `GrantDimension`). Not an audit action. */
export const POLICY_SET_WRITE_PERMISSION = 'project.connector.write';
// Secret identifiers match case-insensitively (agentMayUseEnv), App slugs lowercase (agentMayOpenApp).
const KEY: Record<ListDimension, (item: string) => string> = {
  permissions: (s) => s,
  connectors: (s) => s,
  secrets: (s) => s.toUpperCase(),
  apps: (s) => s.toLowerCase(),
};

function dimensionsOf(grant: AgentGrant | undefined): Record<ListDimension, Items> {
  if (!grant) return { permissions: [], connectors: [], secrets: [], apps: [] };
  // An omitted `env` is `all` and an omitted `apps` is none: the same reading
  // as agentMayUseEnv / agentMayOpenApp at use time.
  const raw = { permissions: canonicalizeGrantActions(grant)?.permissions ?? [], connectors: grant.connectors, secrets: grant.env ?? 'all', apps: grant.apps ?? [] };
  const out = {} as Record<ListDimension, Items>;
  for (const d of DIMENSIONS) out[d] = raw[d] === 'all' || raw[d].includes('*') ? 'all' : raw[d];
  return out;
}

/** What `after` holds that `before` did not, per dimension (`all` when it widens to all). */
export function grantAdditions(before: AgentGrant | undefined, after: AgentGrant): Record<ListDimension, Items> {
  const was = dimensionsOf(before);
  const now = dimensionsOf(after);
  const added = {} as Record<ListDimension, Items>;
  for (const d of DIMENSIONS) {
    const a = now[d];
    const b = was[d];
    if (a === 'all') added[d] = b === 'all' ? [] : 'all';
    else if (b === 'all') added[d] = [];
    else {
      const had = new Set(b.map(KEY[d]));
      added[d] = a.filter((item) => !had.has(KEY[d](item)));
    }
  }
  return added;
}

/** The `default` target: no agent is ever named so (`DEFAULT_AGENT_SENTINEL`). */
const DEFAULT_TARGET = 'default';
/** The grant of a session with no restriction (an ungoverned agent, a `default` session with no `default_agent`). */
const UNRESTRICTED: AgentGrant = { agent: DEFAULT_TARGET, permissions: 'all', connectors: 'all', env: 'all', apps: 'all' };

/** The first item some agent's grant gains that the writer does not hold, or null. */
export async function findGrantEscalation(input: {
  writer: AgentGrant;
  writerMayPerform: (action: string) => Promise<boolean>;
  /** What a permissions grant of `all` confers. */
  allPermissions: Iterable<string>;
  before: Map<string, AgentGrant>;
  after: Map<string, AgentGrant>;
}): Promise<GrantEscalation | null> {
  const mine = dimensionsOf(input.writer);
  const mayStart = new Set([input.writer.agent, ...(input.writer.subagents ?? [])]);
  // What one target's grant gains from `was` to `now` that the writer does not hold.
  const gains = async (target: string, was: AgentGrant | undefined, now: AgentGrant): Promise<GrantEscalation | null> => {
    const added = grantAdditions(was, now);
    const actions = added.permissions === 'all' ? [...input.allPermissions] : added.permissions;
    for (const action of actions) {
      if (!(await input.writerMayPerform(action))) return { target, dimension: 'permissions', item: action };
    }
    for (const d of ['connectors', 'secrets', 'apps'] as const) {
      const held = mine[d];
      if (held === 'all') continue;
      if (added[d] === 'all') return { target, dimension: d, item: 'all' };
      const keys = new Set(held.map(KEY[d]));
      const missing = (added[d] as string[]).find((item) => !keys.has(KEY[d](item)));
      if (missing !== undefined) return { target, dimension: d, item: missing };
    }
    const had = new Set(was?.subagents ?? []);
    const named = (now.subagents ?? []).find((agent) => agent !== target && !had.has(agent) && !mayStart.has(agent));
    if (named !== undefined) return { target, dimension: 'subagents', item: named };
    const changed = changedPolicySet(was, now);
    if (changed !== null && !(await input.writerMayPerform(POLICY_SET_WRITE_PERMISSION))) {
      return { target, dimension: 'policy_sets', item: changed };
    }
    return null;
  };
  const governance = input.before instanceof AgentGrantMap && input.after instanceof AgentGrantMap ? { before: input.before.governance, after: input.after.governance } : null;
  // Governed before, ungoverned after: every agent runs with no grant (a widening).
  if (governance?.before.governed && !governance.after.governed && !(await holdsEveryGrant(input.writer, input.writerMayPerform))) {
    return { target: [...input.before.keys()].sort()[0] ?? DEFAULT_TARGET, dimension: 'governance', item: 'agents' };
  }
  for (const [target, grant] of input.after) {
    const escalation = await gains(target, input.before.get(target), grant);
    if (escalation) return escalation;
  }
  // Removing an agent that runs under a set removes that set: without this,
  // delete-then-declare-again moves the agent onto the base rules.
  for (const [target, grant] of input.before) {
    if (input.after.has(target)) continue;
    const slug = Object.keys(grant.policySets ?? {}).sort()[0];
    if (slug !== undefined && !(await input.writerMayPerform(POLICY_SET_WRITE_PERMISSION))) {
      return { target, dimension: 'policy_sets', item: slug };
    }
  }
  // The `default` session: the grant of `default_agent` before and after (no restriction when none resolves).
  if (governance) return gains(DEFAULT_TARGET, governance.before.defaultGrant ?? UNRESTRICTED, governance.after.defaultGrant ?? UNRESTRICTED);
  return null;
}

/** The first connector slug whose policy set differs between two grants, or null. */
export function changedPolicySet(before: AgentGrant | undefined, after: AgentGrant): string | null {
  const was = before?.policySets ?? {};
  const now = after.policySets ?? {};
  const slugs = new Set([...Object.keys(was), ...Object.keys(now)]);
  for (const slug of [...slugs].sort()) {
    // Every entry counts, also one on a connector the agent does not hold now:
    // an un-grant keeps the entry, and it applies again on re-grant. Skipping
    // un-granted slugs let un-grant, drop the entry, re-grant reach the base rules.
    const a = Object.hasOwn(was, slug) ? was[slug] : undefined;
    const b = Object.hasOwn(now, slug) ? now[slug] : undefined;
    if (a !== b) return slug;
  }
  return null;
}

/**
 * True when the writer holds everything a grant can confer, so nothing it
 * writes can exceed it. Used where the written grant cannot be read before it
 * lands (a push straight to the default branch).
 */
export async function holdsEveryGrant(
  writer: AgentGrant,
  writerMayPerform: (action: string) => Promise<boolean>,
): Promise<boolean> {
  // A writer bound by a policy set could push a commit that moves it off that
  // set: it never holds everything.
  if (writer.policySets && Object.keys(writer.policySets).length > 0) return false;
  // `policySets` on the target makes the check ask for POLICY_SET_WRITE_PERMISSION.
  // No `subagents`: a writer holding every grant above gives an agent it names nothing it lacks.
  const everything: AgentGrant = {
    agent: '*',
    permissions: 'all',
    connectors: 'all',
    env: 'all',
    apps: 'all',
    policySets: { '*': '*' },
  };
  const escalation = await findGrantEscalation({
    writer,
    writerMayPerform,
    allPermissions: AGENT_DEFAULT_CEILING,
    before: new Map(),
    after: new Map([['*', everything]]),
  });
  return escalation === null;
}

/**
 * The 403 text for the `default` target, worded from the outcome: what a
 * default session would run with after the change, and why (`default_agent`
 * is missing, names no enabled agent, or names an agent with a wider grant).
 */
function defaultSessionDenial(writer: string, escalation: GrantEscalation, after: AgentGrantMap['governance'] | null): string {
  const item = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  const unrestricted = after !== null && after.defaultGrant === null;
  const name = after?.defaultAgent ?? null;
  const why = !after
    ? 'default_agent changed'
    : name === null
      ? 'kortix.yaml sets no default_agent'
      : unrestricted
        ? `default_agent "${name}" names no enabled agent`
        : `default_agent "${name}" names an agent with a wider grant`;
  const runs = unrestricted ? `no restriction (it would gain ${item})` : item;
  return `After this change a default session would run with ${runs}, which agent "${writer}" does not hold: ${why}. Only a writer that holds it may make this change.`;
}

/** A governed agent principal that writes a grant: the request's actor and its own agent grant. */
export interface GovernedAgentWriter {
  actor: Actor;
  grant: AgentGrant;
}

/**
 * 403 `agent_grant_escalation` when a governed agent's write would give any
 * agent a permission, connector, secret, App or subagent the writer does not hold. A
 * no-op when `governed` is null (every other caller).
 */
export async function assertNoGrantEscalationBy(
  governed: GovernedAgentWriter | null,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  if (!governed) return;
  const { actor } = governed;
  const writer = governed.grant;
  const escalation = await findGrantEscalation({
    writer,
    writerMayPerform: async (action) => (await authorize(actor, action, { type: 'project', id: projectId })).allowed,
    allPermissions: AGENT_DEFAULT_CEILING,
    before,
    after,
  });
  if (!escalation) return;
  if (escalation.dimension === 'governance') {
    throw buildDenialError(
      'project.agent.write',
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot leave the workspace with no agent in its agents map: every agent would then run with no grant. Only a writer that holds every grant may.`,
    );
  }
  if (escalation.target === DEFAULT_TARGET && escalation.dimension !== 'policy_sets') {
    throw buildDenialError(
      escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
      'agent_grant_escalation',
      defaultSessionDenial(writer.agent, escalation, after instanceof AgentGrantMap ? after.governance : null),
    );
  }
  if (escalation.dimension === 'policy_sets') {
    throw buildDenialError(
      POLICY_SET_WRITE_PERMISSION,
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot change the policy set of agent "${escalation.target}" on connector "${escalation.item}": changing policy_sets needs ${POLICY_SET_WRITE_PERMISSION}.`,
    );
  }
  const what = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  throw buildDenialError(
    escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
    'agent_grant_escalation',
    `Agent "${writer.agent}" cannot grant ${what} to agent "${escalation.target}": it does not hold it. An agent grants only what it holds.`,
  );
}
