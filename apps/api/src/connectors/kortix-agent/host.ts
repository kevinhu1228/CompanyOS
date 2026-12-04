/**
 * Kortix's own agent-identity MCP servers: Kortix Vault, the password manager
 * and authenticator an agent uses as its own, and Kortix Agentic Payments,
 * the payment cards people give an agent (./payments.ts). Served by this API in-process, like the
 * Google servers (../google/host.ts): `../egress.ts` hands every request for
 * {@link KORTIX_AGENT_MCP_ORIGIN} to `dispatchKortixAgentMcp`, and the name
 * does not resolve in DNS, so a request that bypassed the egress fails closed.
 *
 * They are ordinary `mcp` connectors: grants, tool rules, approvals, held
 * calls and the audit log apply as for any connector. Each account's
 * credential is its own encrypted state (./state.ts); the model never sees it.
 */

export const KORTIX_AGENT_MCP_ORIGIN = 'https://agent.mcp.kortix.com';

export const KORTIX_AGENT_SERVICES = ['vault', 'payments'] as const;
export type KortixAgentService = (typeof KORTIX_AGENT_SERVICES)[number];

const SERVICE_SET: ReadonlySet<string> = new Set(KORTIX_AGENT_SERVICES);

/** Earlier names of a service: the Vault was Kortix Vault until 2026-12-02. */
const SERVICE_ALIASES: Readonly<Record<string, KortixAgentService>> = { authenticator: 'vault' };

/** The connector slug each service installs as. */
export const KORTIX_AGENT_SLUGS: Record<KortixAgentService, string> = {
  vault: 'kortix_vault',
  payments: 'kortix_payments',
};

/** Each service's name, as people read it. */
export const KORTIX_AGENT_TITLES: Record<KortixAgentService, string> = {
  vault: 'Kortix Vault',
  payments: 'Kortix Agentic Payments',
};

export function kortixAgentMcpUrl(service: KortixAgentService): string {
  return `${KORTIX_AGENT_MCP_ORIGIN}/${service}`;
}

/** The service a Kortix agent MCP URL names, or `null` for any other URL. */
export function kortixAgentServiceForUrl(url: string | URL): KortixAgentService | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.origin !== KORTIX_AGENT_MCP_ORIGIN || parsed.search || parsed.hash) return null;
  const service = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (SERVICE_SET.has(service)) return service as KortixAgentService;
  return SERVICE_ALIASES[service] ?? null;
}

/**
 * Slugs only a Kortix agent server may take: kortix.yaml parsing and connector
 * writes refuse them for any other URL ({@link reservedKortixAgentSlugRefusal}),
 * so a gate may trust the slug alone. The Vault's also include its slug from
 * before 2026-12-02 (Agent Authenticator).
 */
const RESERVED_SLUGS: Readonly<Record<string, KortixAgentService>> = {
  'kortix-vault': 'vault',
  kortix_vault: 'vault',
  'kortix-agent-authenticator': 'vault',
  kortix_agent_authenticator: 'vault',
  'kortix-payments': 'payments',
  kortix_payments: 'payments',
};

const reservedService = (slug: string): KortixAgentService | null =>
  Object.prototype.hasOwnProperty.call(RESERVED_SLUGS, slug) ? RESERVED_SLUGS[slug]! : null;

/** Why `slug` may not name this connector, or null when it may. */
export function reservedKortixAgentSlugRefusal(slug: string, provider: string, url: string | null | undefined): string | null {
  const service = reservedService(slug);
  if (!service) return null;
  if (provider === 'mcp' && url && kortixAgentServiceForUrl(url) === service) return null;
  return `"${slug}" is reserved for ${KORTIX_AGENT_TITLES[service]}; install it with \`kortix connectors catalog install kortix:${KORTIX_AGENT_SLUGS[service]}\``;
}

/**
 * Every agent may call these connectors without a `connectors:` grant: which
 * vault or wallet it reaches is decided by the accounts' sharing (each agent's
 * own vault is shared with it alone; a wallet with the agents a person picks),
 * so a grant would protect nothing. Tool rules (Allow / Ask / Block per agent)
 * still apply.
 */
export const isPerCallerConnectorSlug = (slug: string): boolean => reservedService(slug) !== null;
