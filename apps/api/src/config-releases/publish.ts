/**
 * Published releases: the config is ready before any box asks for it.
 *
 * When a base ref moves, the API builds the `project` release of the new tip
 * once, writes its descriptor next to the archive in the config archive store,
 * and records both in `config_release_heads`. Session create reads that row and
 * puts signed URLs in the box env (`KORTIX_CONFIG_RELEASE`). A booting box then
 * downloads its config from the store and asks the API nothing.
 *
 * Triggers. Each one is a no-op when the row already names the tip:
 *   - `notifyBaseBranchMoved`: a push through the git proxy, an API write, a
 *     change-request merge, a manifest write, a repository replacement.
 *   - the descriptor route, after it resolved the tip for a box: a push made
 *     directly on the upstream reaches the API only there.
 *   - session create, when the row names a commit other than the tip it read.
 *
 * The row can be one commit behind while a publish runs. A session created
 * then boots on the previous release, and convergence moves it to the new one.
 * Anything the row cannot answer exactly as the descriptor route would (an
 * agent the release does not declare, a quarantined release, a store a box
 * cannot reach) gives no env value, and the box asks the route as before.
 */

import { configReleaseHeads } from '@kortix/db';
import { and, eq, lt, sql } from 'drizzle-orm';
import { config } from '../config';
import { logger } from '../lib/logger';
import { servedConfigVolumeHead, VOLUME_VERSION_ID, type GitBackedProject } from '../projects/surface';
import { db } from '../shared/db';
import { bumpBounded } from '../shared/ttl-memo';
import { loadAgentRosterAtCommit } from './agent-roster';
import { buildConfigRelease, CONFIG_RELEASE_FORMAT_V3, configReleaseId, toDescriptor, type ConfigRelease } from './builder';
import { dbConfigReleaseLedger, PROJECT_QUARANTINE_SESSIONS, type ConfigReleaseLedger } from './quarantine';
import { publicDownloadTarget } from './serve-archive';
import { resolveSessionReleaseAgent, type DeclaredAgentRoster } from './session-agent';
import {
  CONFIG_ARCHIVE_URL_TTL_SECONDS,
  configArchiveKey,
  configReleaseDescriptorKey,
  getConfigArchiveStore,
  type ConfigArchiveStore,
} from './store';
import { projectsView } from '../workspaces/rows';
import { volumeReleaseId, volumeSourceCommit } from './volume-release';

/**
 * A row older than this is published again, and session create gives no env
 * value from it. The bucket lifecycle expires objects at 30 days.
 */
export const REPUBLISH_AFTER_MS = 20 * 24 * 60 * 60 * 1000;

const HEX40 = /^[0-9a-f]{40}$/;

export type HeadRow = typeof configReleaseHeads.$inferSelect;

export interface PublishDeps {
  build: (project: GitBackedProject, commit: string) => Promise<ConfigRelease>;
  roster: (project: GitBackedProject, commit: string) => Promise<DeclaredAgentRoster>;
  resolveTip: (project: GitBackedProject, ref: string) => Promise<string>;
  store: () => ConfigArchiveStore;
  ledger: Pick<ConfigReleaseLedger, 'recordAssigned' | 'quarantined'>;
  now: () => Date;
  /** Start a background publish (`schedulePublish`). `staleReleaseId`: the head release a session refused. */
  schedule: (projectId: string, ref: string, commit: string | null, staleReleaseId?: string) => void;
  /** Rebuild the saved git config summary of `ref` at the git commit `tip` (/detail reads it). Absent: none. */
  summary?: (projectId: string, ref: string, tip: string) => void;
}

/**
 * The tip a publish of `ref` with no given commit builds: the config volume
 * head when the workspace is served from its volume (`servedConfigVolumeHead`;
 * Config Volume Plan P3.6), else the ref's git tip. Read after the publish
 * took its `resolvedAt`, so a row ordered by that time never holds an older
 * head than a row written before it.
 */
export async function resolvePublishTip(project: GitBackedProject & { metadata?: unknown }, ref: string): Promise<string> {
  // Loaded on first use: projects/surface reaches session code that imports the sandbox
  // proxy root, which reaches back here through session-open (an import cycle).
  return (await servedConfigVolumeHead(project)) ?? (await import('../projects/surface')).resolveCommitSha(project, ref);
}

const defaultDeps: PublishDeps = {
  build: (project, commit) => buildConfigRelease(project, commit, 'project'),
  roster: loadAgentRosterAtCommit,
  resolveTip: resolvePublishTip,
  store: () => getConfigArchiveStore(),
  ledger: dbConfigReleaseLedger,
  now: () => new Date(),
  schedule: (projectId, ref, commit, staleReleaseId) => schedulePublish(projectId, ref, commit, staleReleaseId),
  // Imported lazily: this module loads without the projects surface.
  summary: (projectId, ref, tip) =>
    void import('../projects/surface')
      .then(({ scheduleConfigSummary }) => scheduleConfigSummary(projectId, ref, tip))
      .catch(() => {}),
};

export async function readReleaseHead(projectId: string, ref: string): Promise<HeadRow | null> {
  const [row] = await db
    .select()
    .from(configReleaseHeads)
    .where(and(eq(configReleaseHeads.projectId, projectId), eq(configReleaseHeads.ref, ref)))
    .limit(1);
  return row ?? null;
}

function fresh(head: HeadRow, now: Date): boolean {
  return now.getTime() - head.publishedAt.getTime() < REPUBLISH_AFTER_MS;
}

/**
 * Publish the `project` release of `ref`'s tip. Returns what happened. Throws
 * only on a git, store or database error.
 *
 * The tip: `commit` when it is a git commit and git serves the workspace;
 * else the served tip (`deps.resolveTip`: the config volume head, or the git
 * tip), read after the publish took its `resolvedAt`. A caller's commit was
 * read before that time: a box poll that read v2 and lands after a save of v3
 * published v3 would write v2 over it, and a git commit read just before the
 * flag went on would replace the volume head row. A volume version given by a
 * caller is never published as given.
 *
 * Every publish whose tip is a git commit also rebuilds the saved git config
 * summary (`deps.summary`); a volume version has none.
 */
export async function publishConfigRelease(
  project: GitBackedProject & { metadata?: unknown },
  ref: string,
  commit: string | null,
  deps: PublishDeps = defaultDeps,
  opts: {
    /** The head release a session refused as not this API's compile: rebuild even at the same tip. */
    staleReleaseId?: string;
  } = {},
): Promise<'published' | 'current' | 'unpublishable'> {
  const resolvedAt = deps.now();
  const tip = commit && HEX40.test(commit) && !(await servedConfigVolumeHead(project)) ? commit : await deps.resolveTip(project, ref);
  if (HEX40.test(tip)) deps.summary?.(project.projectId, ref, tip);
  const head = await readReleaseHead(project.projectId, ref);
  const refused = !!opts.staleReleaseId && head?.releaseId === opts.staleReleaseId;
  if (head && head.sourceCommit === tip && fresh(head, resolvedAt) && !refused) return 'current';

  // `toDescriptor` with repository access, exactly as the route answers a box.
  const descriptor = toDescriptor(await deps.build(project, tip), { repositoryAccess: true, format: CONFIG_RELEASE_FORMAT_V3 });
  // No release, no archive (a tree over the archive cap), or no files: the box asks the route.
  if (!descriptor.release_id || !descriptor.archive || !descriptor.files || !descriptor.config_tree_id) {
    logger.info('[config-releases] tip not published', { projectId: project.projectId, ref, commit: tip, reason: descriptor.reason });
    return 'unpublishable';
  }
  const roster = await deps.roster(project, tip);
  // A config volume version names its descriptor by the stand-in (the key takes a hex id).
  const descriptorKey = configReleaseDescriptorKey(project.projectId, VOLUME_VERSION_ID.test(tip) ? volumeSourceCommit(tip) : tip, resolvedAt);
  await deps.store().putIfAbsent(descriptorKey, Buffer.from(JSON.stringify(descriptor)), 'application/json');
  // The ledger row a box's proof updates (`recordProof`); the route writes it when it assigns.
  await deps.ledger.recordAssigned({
    projectId: project.projectId,
    releaseId: descriptor.release_id,
    variant: 'project',
    sourceCommit: tip,
  });
  const row = {
    projectId: project.projectId,
    ref,
    releaseId: descriptor.release_id,
    sourceCommit: tip,
    configTreeId: descriptor.config_tree_id,
    descriptorKey,
    roster: {
      enabled: [...roster.enabled],
      defaultAgent: roster.defaultAgent,
      readable: roster.readable,
      governed: roster.governed,
      ...(roster.onlyDeclared ? { onlyDeclared: true } : {}),
    },
    resolvedAt,
    publishedAt: resolvedAt,
  };
  await db
    .insert(configReleaseHeads)
    .values(row)
    .onConflictDoUpdate({
      target: [configReleaseHeads.projectId, configReleaseHeads.ref],
      set: { ...row },
      // A slower publish of an older tip never replaces a newer one.
      setWhere: lt(configReleaseHeads.resolvedAt, sql`excluded.resolved_at`),
    });
  logger.info('[config-releases] published', { projectId: project.projectId, ref, commit: tip, releaseId: descriptor.release_id });
  return 'published';
}

// replica-local: one publish per (project, ref) at a time in this process; a trigger during it runs one more.
const running = new Map<string, { again: string | null | undefined; stale?: string }>();

/**
 * Publish in the background. Never throws, never waits. A trigger that arrives
 * while a publish of the same ref runs makes it run once more afterwards. The
 * publish decides the tip and the config summary (`publishConfigRelease`).
 */
export function schedulePublish(projectId: string, ref: string, commit: string | null = null, staleReleaseId?: string): void {
  const key = `${projectId}\0${ref}`;
  const busy = running.get(key);
  if (busy) {
    busy.again = commit;
    if (staleReleaseId) busy.stale = staleReleaseId;
    return;
  }
  const state: { again: string | null | undefined; stale?: string } = { again: undefined, stale: staleReleaseId };
  running.set(key, state);
  void (async () => {
    let next: string | null | undefined = commit;
    while (next !== undefined) {
      state.again = undefined;
      const stale = state.stale;
      state.stale = undefined;
      try {
        const project = await loadPublishProject(projectId);
        if (project) await publishConfigRelease(project, ref, next, defaultDeps, stale ? { staleReleaseId: stale } : {});
      } catch (error) {
        // Drizzle wraps the driver error: its `cause` holds what Postgres said.
        const cause = (error as { cause?: Error }).cause?.message;
        logger.warn('[config-releases] publish failed', { projectId, ref, error: (error as Error).message.split('\n')[0], cause });
      }
      next = state.again;
    }
    running.delete(key);
  })();
}

async function loadPublishProject(projectId: string): Promise<(GitBackedProject & { metadata: unknown }) | null> {
  const [row] = await db
    .select({
      projectId: projectsView.projectId,
      repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch,
      manifestPath: projectsView.manifestPath,
      // The `config_volume` flag resolves from it with no query (`servedConfigVolumeHead`).
      metadata: projectsView.metadata,
      status: projectsView.status,
    })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!row || row.status === 'archived' || !row.repoUrl) return null;
  return {
    projectId: row.projectId,
    repoUrl: row.repoUrl,
    defaultBranch: row.defaultBranch,
    manifestPath: row.manifestPath ?? 'kortix.yaml',
    gitAuthToken: null,
    metadata: row.metadata,
  };
}

// replica-local: the tip this process last saw published per (project, ref), so a hot route reads no row.
const seenTips = new Map<string, string>();

/**
 * The descriptor route resolved `tip` for a box. Publish it unless this
 * process already saw that tip published. A push made directly on the
 * upstream reaches the API only through such a read.
 */
export function notePublishedTip(projectId: string, ref: string, tip: string): void {
  const key = `${projectId}\0${ref}`;
  if (seenTips.get(key) === tip) return;
  bumpBounded(seenTips, key, tip, 10_000);
  schedulePublish(projectId, ref, tip);
}

/** What the box reads from `KORTIX_CONFIG_RELEASE` (base64 of this JSON). */
export interface PublishedReleaseEnv {
  release_id: string;
  source_commit: string;
  descriptor_url: string;
  archive_url: string;
  expires_at: string;
}

/**
 * The `KORTIX_CONFIG_RELEASE` value for a session that runs the `project`
 * variant, or null when the box must ask the descriptor route. `tip` is the
 * base tip session create resolved, when it has one: a row on another commit
 * still serves, and a publish of the tip starts.
 *
 * A new box never boots the other config kind (a git release for a
 * workspace served from its config volume, or the reverse): a head row whose
 * kind differs from the tip's, or from `servedKind` when there is no tip,
 * gives no env value (the box asks the descriptor route) and starts a
 * publish. The publish reads the served tip itself: a volume pin, which can
 * be older than the head (the last valid version), is never published.
 */
export async function configReleaseEnvForSession(
  input: {
    projectId: string;
    ref: string;
    agentName: string | null;
    tip: string | null;
    /**
     * The config kind the workspace is served from now, for a caller with no
     * tip: `volume` or `git`. Ignored when `tip` is set: its form names the
     * kind. A re-provision passes the served volume head as `tip`, and `git`
     * here when git serves the workspace.
     */
    servedKind?: 'git' | 'volume';
    /**
     * The etag of the agent config this API compiled for the session (`agentConfigEtag`).
     * A head whose release this compile would not produce is refused: another API
     * version built it (a compile change since), or it is another commit.
     */
    expectedGovernanceEtag?: Promise<string | null>;
  },
  deps: Pick<PublishDeps, 'store' | 'ledger' | 'now' | 'schedule'> = defaultDeps,
): Promise<string | null> {
  const head = await readReleaseHead(input.projectId, input.ref);
  // A git commit, or a config volume version (a workspace served from its volume).
  const tip = input.tip && (HEX40.test(input.tip) || VOLUME_VERSION_ID.test(input.tip)) ? input.tip : null;
  const servedFromVolume = tip ? VOLUME_VERSION_ID.test(tip) : input.servedKind ? input.servedKind === 'volume' : null;
  const schedule = (staleReleaseId?: string) => deps.schedule(input.projectId, input.ref, tip, staleReleaseId);
  // The flag flipped since the head was published: a git release for a workspace now served from its
  // volume, or the reverse. The box asks the descriptor route at boot; the publish replaces the row.
  const otherKind = !!head && servedFromVolume !== null && servedFromVolume !== VOLUME_VERSION_ID.test(head.sourceCommit);
  if (!head || (tip && head.sourceCommit !== tip) || otherKind) schedule();
  if (!head || otherKind) return null;
  const now = deps.now();
  if (!fresh(head, now)) {
    schedule();
    return null;
  }
  // The route re-points a session whose agent the release does not declare. Only the route does.
  if (resolveSessionReleaseAgent(input.agentName, head.roster).kind !== 'declared') return null;
  const quarantined = await deps.ledger.quarantined(input.projectId, [head.releaseId], PROJECT_QUARANTINE_SESSIONS);
  if (quarantined.size > 0) return null;
  // The box would run the head's compiled config, not the one this API just
  // compiled into its env. They differ after a deploy that changed the compile
  // (the head was built by the old API) or when the tip moved: republish, and
  // let the box run the provisioned config.
  const expectedEtag = input.expectedGovernanceEtag ? await input.expectedGovernanceEtag.catch(() => null) : null;
  const fromVolume = VOLUME_VERSION_ID.test(head.sourceCommit);
  const compiledId = (etag: string) =>
    fromVolume ? volumeReleaseId(head.configTreeId, etag, head.sourceCommit) : configReleaseId(head.configTreeId, etag);
  if (expectedEtag && compiledId(expectedEtag) !== head.releaseId) {
    schedule(head.releaseId);
    logger.info('[config-releases] the published release differs from this compile; the box runs the provisioned config', {
      projectId: input.projectId,
      releaseId: head.releaseId,
    });
    return null;
  }

  const store = deps.store();
  const [descriptorSigned, archiveSigned] = await Promise.all([
    store.signedUrl(head.descriptorKey, CONFIG_ARCHIVE_URL_TTL_SECONDS),
    store.signedUrl(configArchiveKey(input.projectId, head.configTreeId), CONFIG_ARCHIVE_URL_TTL_SECONDS),
  ]);
  // A store a cloud box cannot reach (local Supabase): the route streams through the API instead.
  const descriptorUrl = publicDownloadTarget(descriptorSigned, config.KORTIX_CONFIG_ARCHIVE_PUBLIC_URL);
  const archiveUrl = publicDownloadTarget(archiveSigned, config.KORTIX_CONFIG_ARCHIVE_PUBLIC_URL);
  if (!descriptorUrl || !archiveUrl) return null;
  const env: PublishedReleaseEnv = {
    release_id: head.releaseId,
    // A volume release: the stand-in, as in its descriptor (`toDescriptor`). Not a git object; plan task P9 removes it.
    source_commit: fromVolume ? volumeSourceCommit(head.sourceCommit) : head.sourceCommit,
    descriptor_url: descriptorUrl,
    archive_url: archiveUrl,
    expires_at: new Date(now.getTime() + CONFIG_ARCHIVE_URL_TTL_SECONDS * 1000).toISOString(),
  };
  return Buffer.from(JSON.stringify(env)).toString('base64');
}
