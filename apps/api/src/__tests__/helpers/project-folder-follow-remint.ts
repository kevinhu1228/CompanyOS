/**
 * Shared fixtures of the tests that a re-minted session grant brings the
 * session's box in line before the prompt or the gateway call goes on (Config
 * Volume Plan P6.1, projects/lib/session-token-grant.ts
 * `remintSessionAgentGrant`).
 *
 * `remintWorld()` is the `world()` of ./project-folder-follow.ts with a real
 * git upstream, so each re-mint resolves the grant from the project's
 * kortix.yaml. Its agents: `helper` lands a change on the default branch (a
 * session that runs it writes `/Project`), `reader` reads only (it reads
 * `/Project`), `outsider` holds no action (it has no `/Project`).
 */
import { expect } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { accountTokens, readStoredAgentGrant, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { ensureProjectDrive, openVolumeFor } from '../../drives/service';
import { db } from '../../shared/db';
import { type Fixture, platinum, workspace } from './config-import';
import { seedProject } from './integration-fixtures';
import { type Box, MADE, MERGE_GRANT, type Person, type World, mountOf, person, projectRequests, recordedProject, startSession } from './project-folder-follow';

/** The permissions of `helper`, as {@link MERGE_GRANT} names them: it opens and self-merges its change request. */
export const HELPER_PERMISSIONS = ['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.file.read'];
/** The permissions of `reader`: it reads the project and lands nothing. */
export const READER_PERMISSIONS = ['project.gitops.read', 'project.file.read'];

/** The project's kortix.yaml; `helper` holds `helperPermissions`. */
export function manifest(helperPermissions: readonly string[] = HELPER_PERMISSIONS): string {
  return [
    'default_agent: helper',
    'agents:',
    '  helper:',
    `    kortix_permissions: [${helperPermissions.join(', ')}]`,
    '  reader:',
    `    kortix_permissions: [${READER_PERMISSIONS.join(', ')}]`,
    '  outsider:',
    '    kortix_permissions: []',
    '',
  ].join('\n');
}

export interface RemintWorld extends World {
  /** The project's git upstream. */
  repo: Fixture;
}

/**
 * A legacy multi-project account whose project reads {@link manifest} from a
 * real git upstream, with its Drive volume open. By default the flag
 * `config_volume` is on and the project folder is made: the folder is live.
 */
export async function remintWorld(label: string, opts: { flag?: boolean; folderMade?: boolean } = {}): Promise<RemintWorld> {
  const metadata = { experimental: { config_volume: opts.flag ?? true }, ...(opts.folderMade === false ? {} : { project_folder: MADE }) };
  const { projectId, accountId, repo } = await workspace(`remint-${label}`, { 'kortix.yaml': manifest() }, { metadata });
  // A second project makes the account a legacy multi-project one, as in `world()`: membership alone grants no project right.
  const other = await seedProject(`remint-${label}-other`, { accountId });
  const w: RemintWorld = { accountId, projectId, otherProjectId: other.project_id, owner: null as unknown as Person, repo };
  w.owner = await person(w, 'owner', { accountRole: 'owner' });
  await openVolumeFor(await ensureProjectDrive(accountId, projectId));
  return w;
}

/** A session of `helper` started by `launcher`, and its running box, which no mount pass planned yet. Platinum's request log starts empty. */
export async function unplannedBox(w: World, launcher: Person): Promise<Box> {
  const { sessionId, tokenId } = await startSession(w, launcher);
  const ext = `sbx-remint-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: ext, status: 'active' });
  platinum.sandboxes.set(ext, new Map());
  platinum.reset();
  return { sessionId, ext, tokenId, mountRequest: `/v1/sandboxes/${ext}/volumes/${encodeURIComponent('/drives/project')}` };
}

/** The grant the session's token holds now. */
export async function storedGrantOf(box: Box): Promise<AgentGrant | null> {
  const [row] = await db.select({ agentGrant: accountTokens.agentGrant }).from(accountTokens).where(eq(accountTokens.tokenId, box.tokenId));
  return readStoredAgentGrant(row?.agentGrant);
}

/** The box remounted `/drives/project` read-write, and the API recorded it so. */
export async function expectReadWrite(box: Box): Promise<void> {
  expect(projectRequests(box)).toEqual([`DELETE ${box.mountRequest}`, `POST ${box.mountRequest}`]);
  expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  expect(await recordedProject(box)).toMatchObject({ readOnly: false, mountPath: '/drives/project' });
}
