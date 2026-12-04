import { expect, test } from 'bun:test';
import { extractConnectors } from '../../projects/connectors';
import { kortixAgentMcpUrl } from './host';

const parse = (row: Record<string, unknown>) => extractConnectors({ path: 'kortix.yaml', raw: { connectors: [row] } });

test('the Kortix Vault slugs are reserved for the Vault URL, so a gate may trust them', () => {
  expect(parse({ slug: 'kortix-vault', provider: 'mcp', url: kortixAgentMcpUrl('vault') }).errors).toEqual([]);
  expect(parse({ slug: 'kortix-agent-authenticator', provider: 'mcp', url: 'https://agent.mcp.kortix.com/authenticator' }).errors).toEqual([]);
  for (const row of [
    { slug: 'kortix-vault', provider: 'mcp', url: 'https://mcp.example.test/vault' },
    { slug: 'kortix_vault', provider: 'http', baseUrl: 'https://api.example.test' },
  ]) {
    const loaded = parse(row);
    expect(loaded.specs).toEqual([]);
    expect(loaded.errors[0]?.error).toContain('reserved for Kortix Vault');
  }
  // Any other slug may point anywhere.
  expect(parse({ slug: 'my-vault', provider: 'mcp', url: 'https://mcp.example.test/vault' }).errors).toEqual([]);
});
