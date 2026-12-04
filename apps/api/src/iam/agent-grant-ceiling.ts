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
 * through `assertNoGrantEscalationBy` here. Only ADDED items are checked:
 * narrowing or removing an agent is always allowed. Humans and sessions that
 * borrow a human's authority are not affected.
 */
import type { AgentGrant } from '@kortix/db';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { authorize } from './authorize';
import { buildDenialError } from './denial-message';
import type { Actor } from './actor';
import { findGrantEscalation, POLICY_SET_WRITE_PERMISSION } from './grant-escalation';

// The request readers `isGovernedAgentWriter` and `assertNoGrantEscalation`
// read the Hono context, so they live in `middleware/agent-grant-ceiling.ts`;
// route handlers import them from there. Not re-exported here: the change
// request merge service (projects/change-request-merge.ts) imports this module,
// and the worker must not load the request middleware.

// The grant comparison lives in `grant-escalation.ts`, which loads no HTTP layer.
export {
  changedPolicySet,
  findGrantEscalation,
  grantAdditions,
  holdsEveryGrant,
  POLICY_SET_WRITE_PERMISSION,
  type GrantDimension,
  type GrantEscalation,
} from './grant-escalation';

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
