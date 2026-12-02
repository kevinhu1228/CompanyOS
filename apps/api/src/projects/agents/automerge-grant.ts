/**
 * Does an edit of `kortix.yaml` give an agent an action it did not hold?
 *
 * `project.config.automerge` lets an agent's change request merge with no
 * review (`change-request-automerge.ts`). Whoever adds it to an agent's grant
 * must hold it: the agent config save (`PUT /agents/:name/config`) and a
 * change request merge both ask for it when an agent newly holds it, through
 * an explicit entry, a group wildcard, or a change to `*` / `all`. An edit that
 * leaves what the agent holds unchanged asks nothing.
 */
import type { AgentGrant } from '@kortix/db';
import { agentMayPerform, canonicalizeGrantActions } from '../../iam/agent-scope';

/** True when `grant` holds `action`. No grant (an agent not declared) holds nothing. */
export function grantHolds(grant: AgentGrant | undefined, action: string): boolean {
  if (!grant) return false;
  if (Array.isArray(grant.permissions) && grant.permissions.includes('*')) return true;
  return agentMayPerform(canonicalizeGrantActions(grant), action);
}

/** The first agent that holds `action` after the edit and did not before, or null. */
export function grantNewlyHolds(
  before: ReadonlyMap<string, AgentGrant>,
  after: ReadonlyMap<string, AgentGrant>,
  action: string,
): string | null {
  for (const [agent, grant] of after) {
    if (grantHolds(grant, action) && !grantHolds(before.get(agent), action)) return agent;
  }
  return null;
}
