/**
 * Who uses which connector under which rules: every declared agent × every
 * connector profile. The Rules page and a connector's Agents tab read it.
 */
import type { AgentGrant } from '@kortix/db';
import { agentPolicySet } from '../iam/agent-scope';
import { principalMayUseConnector } from './principal-access';
import { canonicalConnectorAlias } from '../shared/connector-alias';

interface RulesMatrixCell {
  /** The agent's grant lists this connector (or `all`). */
  granted: boolean;
  /** The rule set it runs under here; null = the base rules. */
  policy_set: string | null;
  /** It names a set this connector does not define: every call is blocked. */
  policy_set_missing: boolean;
}

export interface RulesMatrix {
  connectors: Array<{ slug: string; name: string; policy_sets: string[] }>;
  agents: Array<{ agent: string; cells: Record<string, RulesMatrixCell> }>;
}

export function rulesMatrix(
  connectors: RulesMatrix['connectors'],
  grants: ReadonlyMap<string, AgentGrant>,
): RulesMatrix {
  const agents = [...grants.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([agent, grant]) => {
      const cells: Record<string, RulesMatrixCell> = {};
      for (const connector of connectors) {
        const slug = canonicalConnectorAlias(connector.slug);
        // The one access predicate: it also answers for Kortix Vault, which every agent reaches.
        const granted = principalMayUseConnector({ agentGrant: grant }, slug);
        const set = granted ? agentPolicySet(grant, slug) : null;
        cells[connector.slug] = {
          granted,
          policy_set: set,
          policy_set_missing: set !== null && !connector.policy_sets.includes(set),
        };
      }
      return { agent, cells };
    });
  return { connectors, agents };
}

/** One SHARED account of a connector and its allowlist (`connections share --agent`). */
export interface ConnectorAccountAudience {
  connection_id: string;
  label: string;
  is_default: boolean;
  /** Signed in: a call can run as it now. */
  connected: boolean;
  /** No allowlist, or a grant to everyone: every agent granted the connector may use it. */
  shared_with_everyone: boolean;
  /** The agents its allowlist names. Empty when `shared_with_everyone`. */
  allowed_agents: string[];
  /** People and groups its allowlist names: they reach it only in their own private sessions. */
  allowed_people: number;
}

/** What the gateway lets each agent reach on one connector (`getConnectorAgentReach`). */
export interface ConnectorAgentReach {
  accounts: ConnectorAccountAudience[];
  /** Active private accounts: each one is reachable only in its owner's private sessions. */
  private_accounts: number;
  /** Agent -> the shared accounts (connection ids) it may use in every session of the agent. */
  reachable: Record<string, string[]>;
}

/** Why an agent cannot call a connector. null: it can. */
export type AgentCallBlocker = 'not_granted' | 'policy_set_missing' | 'no_account' | 'not_signed_in';

/**
 * `GET …/connectors/{slug}/agents`: every agent, its grant and rule set, and
 * whether it can call the profile through an account it may use. A grant alone
 * is not enough: a shared account with an allowlist refuses every agent it does
 * not name. Without `reach` (a server with no account data) the answer is the
 * grant view only.
 */
export function connectorAgentsView(slug: string, matrix: RulesMatrix, reach: ConnectorAgentReach | null) {
  const connector = matrix.connectors.find((row) => row.slug === slug);
  const policySets = connector?.policy_sets ?? [];
  const cells = matrix.agents.map(({ agent, cells: byConnector }) => ({ agent, ...byConnector[slug]! }));
  if (!reach) return { slug, policy_sets: policySets, agents: cells };
  const accountById = new Map(reach.accounts.map((account) => [account.connection_id, account]));
  const agents = cells.map((cell) => {
    const accounts = cell.granted
      ? (reach.reachable[cell.agent] ?? []).flatMap((id) => accountById.get(id) ?? [])
      : [];
    const blocker: AgentCallBlocker | null = !cell.granted
      ? 'not_granted'
      : cell.policy_set_missing
        ? 'policy_set_missing'
        : accounts.length === 0
          ? 'no_account'
          : accounts.some((account) => account.connected)
            ? null
            : 'not_signed_in';
    return {
      ...cell,
      /** Granted, and at least one shared account allows it (signed in or not). */
      may_use: cell.granted && accounts.length > 0,
      /** It can call now: may use a signed-in account, under a defined rule set. */
      can_call: blocker === null,
      blocked_by: blocker,
      accounts: accounts.map(({ connection_id, label, connected }) => ({ connection_id, label, connected })),
    };
  });
  return {
    slug,
    policy_sets: policySets,
    agents,
    accounts: reach.accounts.map((account) => ({
      ...account,
      agents: agents
        .filter((agent) => agent.accounts.some((usable) => usable.connection_id === account.connection_id))
        .map((agent) => agent.agent),
    })),
    private_accounts: reach.private_accounts,
  };
}
