/**
 * Kortix's agent-identity MCP servers: MCP Streamable HTTP, JSON responses.
 *
 * `POST /<service>` with `Authorization: Bearer <the account's credential>`
 * (./state.ts). Answers `initialize`, `ping`, `tools/list` and `tools/call`;
 * HTTP 401 when the credential is missing or not this service's, so the
 * gateway marks it rejected; a tool error (`isError`) for a refused call,
 * and for every call while the workspace's flag for the service is off
 * (`agent_vault`, `agent_payments`): however the connector was added, nothing stored is read.
 *
 * {@link dispatchKortixAgentMcp} is the in-process entry `../egress.ts` uses
 * for every request to `https://agent.mcp.kortix.com` (./host.ts).
 */
import { featureDisabledBody } from '../../feature-flags/gate';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import type { FeatureFlagKey } from '../../feature-flags/registry';
import { bearerToken } from '../../shared/bearer-token';
import { logger } from '../../lib/logger';
import { kortixAgentTools, toolListing } from './catalog';
import { kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { type AccountState, decodeAccountState, InvalidAccountToken, updateAccountState } from './state';
import { type AgentTool, ToolInputError } from './tool';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const SERVICE_TITLES: Record<KortixAgentService, string> = {
  vault: 'Kortix Vault',
  payments: 'Kortix Agentic Payments',
};

/** The workspace flag each service ships behind. */
const SERVICE_FLAGS: Record<KortixAgentService, FeatureFlagKey> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
};

let flagEnabled: (projectId: string, key: FeatureFlagKey) => Promise<boolean> = projectFeatureFlagEnabled;
/** Tests answer the flag; never called in production. */
export function setKortixAgentFlagForTests(fn: ((projectId: string, key: FeatureFlagKey) => Promise<boolean>) | null): void {
  flagEnabled = fn ?? projectFeatureFlagEnabled;
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
interface Rpc { id: string | number; method: string; params: Record<string, unknown> }

const rpcError = (id: unknown, code: number, message: string, status = 400): Answer => ({
  status,
  body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
});

const UNAUTHORIZED = (description: string): Answer => ({
  status: 401,
  body: { error: 'invalid_token', error_description: description },
  headers: { 'WWW-Authenticate': `Bearer error="invalid_token", error_description="${description}"` },
});

function toolResult(output: unknown): Record<string, unknown> {
  const structured = output && typeof output === 'object' && !Array.isArray(output) ? (output as Record<string, unknown>) : { result: output };
  return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
}

const toolError = (message: string) => ({ content: [{ type: 'text', text: message }], isError: true });

let clock = () => Date.now();
let sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tests fix the clock and make waits advance it; never called in production. */
export function setKortixAgentClockForTests(fn: (() => number) | null, wait?: (ms: number) => Promise<void>): void {
  clock = fn ?? (() => Date.now());
  sleep = wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

async function callTool(service: KortixAgentService, rpc: Rpc, state: AccountState): Promise<Answer> {
  const name = rpc.params.name;
  if (typeof name !== 'string') return rpcError(rpc.id, -32602, 'Invalid params: name must be a tool name');
  const tool = kortixAgentTools(service).find((t) => t.name === name) as AgentTool<Record<string, unknown>> | undefined;
  if (!tool) return rpcError(rpc.id, -32602, `Unknown tool: ${name}. tools/list names the ${SERVICE_TITLES[service]} tools.`);
  if (!(await flagEnabled(state.projectId, SERVICE_FLAGS[service]))) {
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(featureDisabledBody(SERVICE_FLAGS[service]).error) } };
  }
  const args = rpc.params.arguments && typeof rpc.params.arguments === 'object' ? (rpc.params.arguments as Record<string, unknown>) : {};
  let current = state;
  const ctx = {
    get state() { return current; },
    update: async (mutate: (data: Record<string, unknown>) => Record<string, unknown>) => {
      current = await updateAccountState(current, mutate);
      return current.data;
    },
    now: () => clock(),
    sleep: (ms: number) => sleep(ms),
  };
  try {
    const output = await tool.run(args, ctx);
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolResult(output) } };
  } catch (error) {
    if (error instanceof ToolInputError) {
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(error.message) } };
    }
    logger.warn('[kortix-agent-mcp] tool failed', { service, tool: name, error: error instanceof Error ? error.message : String(error) });
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(`${SERVICE_TITLES[service]} ${name} failed: ${error instanceof Error ? error.message : String(error)}`) } };
  }
}

async function answer(service: KortixAgentService, request: Request): Promise<Answer> {
  if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' }, headers: { Allow: 'POST' } };
  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (Array.isArray(message)) return rpcError(null, -32600, 'Invalid Request: batches are not supported');
  if (!message || typeof message !== 'object' || (message as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    return rpcError(null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
  }
  const record = message as Record<string, unknown>;
  if (typeof record.method !== 'string') return { status: 202, body: null };
  if (record.id === undefined || record.id === null) return { status: 202, body: null };
  const rpc: Rpc = {
    id: record.id as string | number,
    method: record.method,
    params: record.params && typeof record.params === 'object' ? (record.params as Record<string, unknown>) : {},
  };
  const token = bearerToken(request.headers.get('authorization') ?? undefined);
  if (!token) return UNAUTHORIZED('A Kortix agent account credential is required');
  let state: AccountState;
  try {
    state = decodeAccountState(token, service);
  } catch (error) {
    if (error instanceof InvalidAccountToken) return UNAUTHORIZED(error.message);
    throw error;
  }
  switch (rpc.method) {
    case 'initialize': {
      const requested = String(rpc.params.protocolVersion ?? '');
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
            serverInfo: { name: `kortix-${service}`, title: SERVICE_TITLES[service], version: '1' },
            capabilities: { tools: {} },
          },
        },
      };
    }
    case 'ping':
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: {} } };
    case 'tools/list':
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { tools: kortixAgentTools(service).map(toolListing) } } };
    case 'tools/call':
      return callTool(service, rpc, state);
    default:
      return rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`);
  }
}

/** Serve one request to a Kortix agent MCP URL in-process. */
export async function dispatchKortixAgentMcp(request: Request): Promise<Response> {
  const service = kortixAgentServiceForUrl(request.url);
  if (!service) return Response.json({ error: 'not_found' }, { status: 404 });
  const result = await answer(service, request);
  if (result.status === 202 || result.body === null) return new Response(null, { status: result.status, headers: result.headers });
  return Response.json(result.body, { status: result.status, headers: result.headers });
}
