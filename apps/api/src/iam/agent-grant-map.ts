/**
 * The grants a manifest declares, per enabled agent, with what the runtime
 * resolves beyond them (`grantFromLoadedAgents`):
 *
 * - `governed`: the manifest declares agents (enabled or not) or holds an
 *   agent error, or does not read. Governed, an unlisted agent gets no grant
 *   (default-deny). Not governed, every agent runs with no restriction.
 * - `defaultAgent`: the agent `default_agent` names, or null.
 * - `defaultGrant`: the grant of a session booted as `default`: the grant of
 *   `default_agent`, a deny-all grant on an error, null (no restriction) when
 *   no `default_agent` names an enabled agent.
 * - My Kortix (`mykortix`) is an entry when `builtin_agents.my_kortix` is on,
 *   with the platform's grant.
 *
 * Iteration and lookup are a plain `Map`'s, so readers that need only the
 * per-agent grants are unchanged. The grant ceiling (`agent-grant-ceiling.ts`)
 * reads the rest when both sides of a write carry it.
 */
import type { AgentGrant } from '@kortix/db';

export interface AgentGovernance {
  governed: boolean;
  /** The agent `default_agent` names, or null (none set). Absent on a map that does not say. */
  defaultAgent?: string | null;
  /** Null: the default session runs with no restriction. */
  defaultGrant: AgentGrant | null;
}

export class AgentGrantMap extends Map<string, AgentGrant> {
  constructor(
    entries: Iterable<readonly [string, AgentGrant]>,
    readonly governance: AgentGovernance,
  ) {
    super(entries);
  }
}
