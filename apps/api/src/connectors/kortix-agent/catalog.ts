/**
 * The tool list of each Kortix agent-identity server. It is code: the sync
 * sweep builds an installed connector's catalog from it, and its hash is part
 * of the connector's stored manifest hash, so a release that changes a tool
 * re-materializes every installed copy once (../sync.ts `builtCatalog`).
 */
import { AUTHENTICATOR_TOOLS } from './authenticator';
import type { KortixAgentService } from './host';
import type { AgentTool } from './tool';

const TOOLS: Record<KortixAgentService, readonly AgentTool<never>[]> = {
  authenticator: AUTHENTICATOR_TOOLS as readonly AgentTool<never>[],
};

export function kortixAgentTools(service: KortixAgentService): readonly AgentTool<never>[] {
  return TOOLS[service];
}

/** A tool as MCP `tools/list` names it. */
export function toolListing(tool: AgentTool<never>): Record<string, unknown> {
  return { name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: { title: tool.title, ...tool.annotations } };
}
