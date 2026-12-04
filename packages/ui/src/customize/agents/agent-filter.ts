import type { ProjectConfigSummary } from '@kortix/sdk';

type Agent = ProjectConfigSummary['agents'][number];

/**
 * The agents a search box keeps: name, title or description contains the
 * query, case-insensitively. An empty query matches everything. The page
 * splits the result by `isPrimaryAgent` (`@kortix/sdk`).
 */
export function filterAgents(agents: readonly Agent[], opts: { query: string }): Agent[] {
  const q = opts.query.trim().toLowerCase();
  if (!q) return [...agents];
  return agents.filter(
    (agent) =>
      agent.name.toLowerCase().includes(q) ||
      (agent.title ?? '').toLowerCase().includes(q) ||
      (agent.description ?? '').toLowerCase().includes(q),
  );
}
