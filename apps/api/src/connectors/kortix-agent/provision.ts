/**
 * An account of a Kortix agent-identity connector needs no sign-in: Kortix
 * mints its credential, the account's empty encrypted state (./state.ts), the
 * first time the account is set up or used. Idempotent.
 */
import { resolveConnectionCredentialValue, upsertConnectionCredential } from '../credentials';
import { kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { encodeAccountState } from './state';

export async function ensureKortixAgentAccount(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  service: KortixAgentService;
}): Promise<string> {
  const existing = await resolveConnectionCredentialValue({ connectorId: input.connectorId, connectionId: input.connectionId });
  if (existing !== null) return existing;
  const value = encodeAccountState({ ...input, data: {} });
  // Lands only on a live account: minting never turns a revoked account back on.
  await upsertConnectionCredential({ ...input, value });
  return value;
}

/**
 * A person added an account to a connector: when it is a Kortix agent-identity
 * connector, mint the account now, so it is ready with no sign-in step. True
 * when it minted (or found) the credential; false for any other connector.
 */
export async function provisionKortixAgentAccountIfOwn(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  providerType: string;
  config: unknown;
}): Promise<boolean> {
  if (input.providerType !== 'mcp') return false;
  const service = kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''));
  if (!service) return false;
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId: input.connectionId, service });
  return true;
}
