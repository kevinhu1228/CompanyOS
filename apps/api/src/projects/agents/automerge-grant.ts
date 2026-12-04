/**
 * Does an edit of `kortix.yaml` give an agent an action it did not hold?
 *
 * `project.config.automerge` lets an agent's change request merge with no
 * review (`change-request-automerge.ts`). Whoever adds it to an agent's grant
 * must hold it: the agent config save (`PUT /agents/:name/config`) and a
 * change request merge both ask for it when an agent newly holds it, through
 * an explicit entry, a group wildcard, or a change to `*` / `all`. An edit that
 * leaves what the agent holds unchanged asks nothing. Turning My Kortix on
 * (`builtin_agents.my_kortix`) asks nothing: see {@link grantNewlyHolds}.
 */
import type { AgentGrant } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { agentMayPerform, canonicalizeGrantActions } from '../../iam/agent-scope';

/** True when `grant` holds `action`. No grant (an agent not declared) holds nothing. */
export function grantHolds(grant: AgentGrant | undefined, action: string): boolean {
  if (!grant) return false;
  if (Array.isArray(grant.permissions) && grant.permissions.includes('*')) return true;
  return agentMayPerform(canonicalizeGrantActions(grant), action);
}

/**
 * The first agent that holds `action` after the edit and did not before, or
 * null.
 *
 * My Kortix is not counted. Its grant is `all` (`myKortixAgentGrant`,
 * `lib/my-kortix-agent.ts`), and each session acts as the person who started
 * it, capped by that person's role: the mint gives it no service account, so
 * its token is that person's (`mintSessionToken`,
 * `platform/services/session-sandbox.ts`). It auto-merges only when that
 * person holds `project.config.automerge` (`automergeGate`,
 * `change-request-automerge.ts`), so turning it on gives no one an action
 * they do not hold. The grant ceiling still covers it: a governed agent that
 * turns it on grants `all` (`assertNoGrantEscalationBy`).
 */
export function grantNewlyHolds(
  before: ReadonlyMap<string, AgentGrant>,
  after: ReadonlyMap<string, AgentGrant>,
  action: string,
): string | null {
  for (const [agent, grant] of after) {
    if (agent === MY_KORTIX_AGENT_NAME) continue;
    if (grantHolds(grant, action) && !grantHolds(before.get(agent), action)) return agent;
  }
  return null;
}
