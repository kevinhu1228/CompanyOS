import { drives } from '@kortix/db';
import { and, eq } from 'drizzle-orm';

import { DataBoundaryError, projectDataBoundary } from '../../accounts/data-boundary';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { isPlatinumConfigured } from '../../shared/platinum';
import { db } from '../../shared/db';
import { platinumUsRegion } from '../../shared/platinum-region';

/**
 * The region the project's `us_region` flag asks for, or `undefined` for the
 * provider's home region. Provider-neutral on purpose: it rides in
 * `CreateSandboxOpts.location`, which only the Platinum provider reads.
 *
 * The flag chooses compute placement, not API, database, or archive
 * residency. It also chooses where a project's Files are created
 * (drives/service.ts ensureProjectDrive). Where a box runs is
 * {@link resolveSessionPlacement}, which a project's Files can override.
 */
export function resolveSessionSandboxRegion(projectMetadata: unknown): string | undefined {
  if (!resolveFeatureFlag(projectMetadata, 'us_region')) return undefined;
  return platinumUsRegion() ?? undefined;
}

/**
 * {@link resolveSessionSandboxRegion} with the account's EU data boundary
 * applied: a project whose account keeps its data in the EU
 * (accounts/data-boundary.ts) gets the home region (EU), whatever its
 * `us_region` flag or the deployment's default says. Where a NEW volume of the
 * project is created (its Files, its config volume). Reads the boundary only
 * when the flag asks for another region.
 */
export async function resolveProjectSandboxRegion(projectId: string, projectMetadata: unknown): Promise<string | undefined> {
  const preferred = resolveSessionSandboxRegion(projectMetadata);
  if (preferred === undefined || !projectId) return preferred;
  return (await projectDataBoundary(projectId)) ? undefined : preferred;
}

export interface SessionPlacement {
  /** The region a new box is created in; `undefined` = the provider's home region. */
  location: string | undefined;
  /** The box must run in `location`, with no home-region fallback: it mounts a volume of that region. */
  required: boolean;
}

/**
 * Where a new box of the project's sessions runs. Resolved at every
 * provisioning; an existing box keeps its region.
 *
 * A box mounts only volumes of its own region: Platinum refuses any other
 * (`409 volume_in_other_region`). So with Files on, every box runs where the
 * project's drive volume lives (`drives.platinum_volume_region`), whatever the
 * `us_region` flag says now. A project with no drive yet gets one where the
 * flag says, so the flag's region is the answer then too. Without Files the
 * flag decides, and the provider may fall back to the home region.
 *
 * EU data boundary: the flag yields to the home region (EU). Files already in
 * another region throw {@link DataBoundaryError} (`sandbox_region`): such a
 * box could neither run in the EU with its Files nor without them unnoticed.
 * The switch's turn-on refuses such Files first, so this is a backstop.
 */
export async function resolveSessionPlacement(projectId: string, projectMetadata: unknown): Promise<SessionPlacement> {
  if (!projectId || !isPlatinumConfigured()) return { location: resolveSessionSandboxRegion(projectMetadata), required: false };
  const [drive] = await db
    .select({ region: drives.platinumVolumeRegion })
    .from(drives)
    .where(and(eq(drives.projectId, projectId), eq(drives.kind, 'project')))
    .limit(1);
  if (drive?.region) {
    if (await projectDataBoundary(projectId)) throw new DataBoundaryError('sandbox_region');
    return { location: drive.region, required: true };
  }
  const location = drive ? undefined : await resolveProjectSandboxRegion(projectId, projectMetadata);
  return { location, required: location !== undefined };
}
