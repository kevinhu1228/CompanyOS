import { config } from '../config';
import { logger } from '../lib/logger';

let lookup: Promise<string | null> | null = null;

/**
 * This process's private `host:port`, where the other API replicas reach it
 * inside the VPC, or null when it runs alone (local dev, self-host). On ECS
 * Fargate the container metadata endpoint names the task's private IPv4
 * address. A failed lookup is retried on the next call.
 */
export function replicaPrivateHost(): Promise<string | null> {
  lookup ??= readEcsAddress().then((host) => {
    if (!host && config.ECS_CONTAINER_METADATA_URI_V4) lookup = null;
    return host;
  });
  return lookup;
}

async function readEcsAddress(): Promise<string | null> {
  const uri = config.ECS_CONTAINER_METADATA_URI_V4;
  if (!uri) return null;
  try {
    const res = await fetch(uri, { signal: AbortSignal.timeout(2_000) });
    const container = (await res.json()) as { Networks?: Array<{ IPv4Addresses?: string[] }> };
    const ip = container.Networks?.flatMap((n) => n.IPv4Addresses ?? [])[0];
    if (ip) return `${ip}:${config.PORT}`;
    logger.warn('[replica] the ECS container metadata names no IPv4 address');
  } catch (err) {
    logger.warn('[replica] ECS container metadata lookup failed', { error: err instanceof Error ? err.message : String(err) });
  }
  return null;
}
