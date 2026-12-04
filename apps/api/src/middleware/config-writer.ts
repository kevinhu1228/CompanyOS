/**
 * The writer of a config change made by a request: its Actor and what the
 * request says about it, handed to the config writers as a plain value
 * (`ConfigWriterRef`, projects/lib/config-save.ts). Resolved only when the
 * change goes to the config volume, so a git write builds nothing here.
 */
import type { Context } from 'hono';
import type { ConfigWriterRef } from '../projects/surface';
import { actorOf } from './actor';
import { isProjectSessionPrincipal } from './agent-scope';

/** The writer of `c`, asked about `accountId` (the workspace's account). */
export function requestConfigWriter(c: Context, accountId: string): ConfigWriterRef {
  return async () => ({
    actor: await actorOf(c, accountId),
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
  });
}
