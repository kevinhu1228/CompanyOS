import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { syncProjectConnectors, type SyncResult } from './sync';
import { commitManifest, loadManifestForEdit } from '../projects/lib/triggers';
import { manifestReadRefusal, rethrowConfigVolumeUnavailable, type ConfigWriterRef } from '../projects/surface';
import { rethrowDatabaseError } from '../shared/database-errors';

export type ManifestMutationResult =
  | { ok: true; commitMessage: string | null }
  | {
      ok: false;
      error: string;
      status: number;
      code?: string;
      remediation?: string;
      /** Replaces the default `{ error }` response envelope. */
      body?: Record<string, unknown>;
    };

export type ManifestCommitResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      status: number;
      code?: string;
      remediation?: string;
      /** Replaces the default `{ error }` response envelope. */
      body?: Record<string, unknown>;
    };

export type EditableManifest = Awaited<ReturnType<typeof loadManifestForEdit>>;
type ManifestProject = Parameters<typeof loadManifestForEdit>[0];

function isRevisionConflict(result: ManifestCommitResult): boolean {
  return (
    !result.ok &&
    result.status === 409 &&
    /^File ".+" changed since it was read$/.test(result.error)
  );
}

const MAX_ATTEMPTS = 4;

/** The wait between attempts. Tests replace `sleep`, so no test waits on the clock. */
export const manifestRetry = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Reload and retry a manifest compare-and-swap conflict: up to 4 attempts,
 * waiting 50–100 ms × the attempt number between them, so writers that
 * collided (the web saving two rules at once, a trigger and a user) spread out
 * instead of colliding again.
 */
export async function mutateManifestWithRetry(
  project: ManifestProject,
  operation: string,
  mutate: (manifest: EditableManifest) => ManifestMutationResult | Promise<ManifestMutationResult>,
  /** Who writes: a manifest read from the config volume is saved there as this writer (`commitManifest`). */
  writer?: ConfigWriterRef,
): Promise<ManifestCommitResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await manifestRetry.sleep(Math.floor(50 * attempt * (1 + Math.random())));
    let manifest: EditableManifest;
    try {
      manifest = await loadManifestForEdit(project);
    } catch (error) {
      // A database error answers the generic 500 (the global handler): its message holds the statement and its parameters (KRTX-3422).
      rethrowDatabaseError(error);
      // A config volume outage answers its 503 (the global handler), never a 400 "cannot read".
      rethrowConfigVolumeUnavailable(error);
      // Any other failed volume read keeps its status and code: never a retry, never a save.
      const refused = manifestReadRefusal(error);
      if (refused) return { ok: false, error: refused.body.error, status: refused.status, code: refused.body.code, body: refused.body };
      return {
        ok: false,
        error: (error as Error).message || 'failed to read manifest',
        status: 400,
      };
    }

    const change = await mutate(manifest);
    if (!change.ok) return change;
    if (change.commitMessage === null) return { ok: true };

    const committed = await commitManifest(project, manifest, change.commitMessage, writer);
    const result: ManifestCommitResult =
      'error' in committed
        ? {
            ok: false,
            error: committed.error,
            status: committed.status,
            ...(committed.code ? { code: committed.code } : {}),
            ...(committed.body ? { body: committed.body } : {}),
          }
        : { ok: true };
    if (!isRevisionConflict(result)) return result;
    if (attempt === MAX_ATTEMPTS - 1) {
      return {
        ok: false,
        error: `kortix.yaml changed ${MAX_ATTEMPTS} times while ${operation}. Retry the command.`,
        status: 409,
      };
    }
  }
  throw new Error('unreachable connector manifest retry state');
}

export type CrudResult =
  | { ok: true; sync?: SyncResult }
  // `body` overrides the default `{ error }` envelope when the failure has a
  // machine-readable contract (today: the `feature_disabled` 403).
  | { ok: false; error: string; status: number; body?: Record<string, unknown> };

export async function loadRow(projectId: string) {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ?? null;
}

export async function mutateProjectConnectorManifest(
  projectId: string,
  accountId: string,
  operation: string,
  mutate: (manifest: EditableManifest) => ManifestMutationResult,
  /** The one connector the edit touches: only it is synced. Omit to sync all. */
  onlySlug?: string,
  /** Who writes (`mutateManifestWithRetry`). */
  writer?: ConfigWriterRef,
): Promise<CrudResult> {
  const row = await loadRow(projectId);
  if (!row) return { ok: false, error: 'project not found', status: 404 };
  const result = await mutateManifestWithRetry(row, operation, mutate, writer);
  if (!result.ok) return result;
  const sync = await syncProjectConnectors(projectId, accountId, onlySlug ? { onlySlugs: new Set([onlySlug]) } : {});
  return { ok: true, sync };
}
