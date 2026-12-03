/**
 * The `app` label every connector event carries. The label is an id of our
 * catalog (gmail, linear, slack), never the connector's slug or name: those are
 * a customer's own words (rule 1 of the product-analytics skill).
 *
 * Pure: no route, middleware or Hono import, so a scheduled job
 * (analytics/usage-daily.ts) can import it (unit-worker-entry-imports.test.ts).
 */
import { mcpAppForUrl } from './mcp-apps';

/** A catalog id: lowercase letters, digits, `_` and `-`, as Composio and our channels name apps. */
const CATALOG_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function catalogId(value: unknown): string {
  return typeof value === 'string' && CATALOG_ID.test(value) ? value : 'other';
}

/**
 * The catalog app of a connector. `config` is the stored connector config, or
 * the create request's body. Null: no provider.
 *
 *   composio, pipedream  the toolkit id (`app`)
 *   mcp                  our MCP catalog entry for the URL; `app` of a catalog
 *                        install; else `custom` (a server the customer named)
 *   channel              the platform (slack, teams, email, …)
 *   computer             `computer`
 *   openapi, http, …     `custom`
 */
export function connectorAppLabel(
  provider: string | null | undefined,
  config: { app?: unknown; url?: unknown; platform?: unknown } | null | undefined,
): string | null {
  if (!provider) return null;
  const c = config ?? {};
  switch (provider) {
    case 'composio':
    case 'pipedream':
      return catalogId(c.app);
    case 'mcp': {
      const listed = typeof c.url === 'string' ? mcpAppForUrl(c.url) : null;
      if (listed) return listed.slug;
      return typeof c.app === 'string' && CATALOG_ID.test(c.app) ? c.app : 'custom';
    }
    case 'channel':
      return catalogId(c.platform);
    case 'computer':
      return 'computer';
    default:
      return 'custom';
  }
}
