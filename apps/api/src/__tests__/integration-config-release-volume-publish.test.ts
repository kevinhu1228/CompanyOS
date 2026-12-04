/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): publishing config releases built from config volume versions
 * (Config Volume Plan P3.6).
 *
 * - The `config_release_heads` row names the version; the box env carries the
 *   stand-in `source_commit`; a new box never boots the other config kind,
 *   and the env build of a new session gives the release of the served kind.
 * - One rule decides "served from the volume" for writes and releases; a
 *   failing head read is that failure.
 *
 * The publish order is `integration-config-release-volume-publish-order.test.ts`.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { V, GIT, VERSION_1, HEX64, store, rowOf, gitProject, workspace, counted, desired, publishDeps, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const { eq } = await import('drizzle-orm');
const { configVolumes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const commits = await import('../projects/git/commits');
const { buildConfigRelease, toDescriptor, CONFIG_RELEASE_FORMAT_V3 } = await import('../config-releases/builder');
const { volumeServedWriteRule } = await import('../projects/lib/config-volume-head');
const { volumeSourceCommit } = await import('../config-releases/volume-release');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { configReleaseEnvForSession, publishConfigRelease, readReleaseHead } = await import('../config-releases/publish');
const publishModule = await import('../config-releases/publish');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { agentConfigEtag } = await import('../projects/lib/compile-agent-config');
const envBuild = await import('../projects/lib/session-sandbox-env-build');
const { seedSession } = await import('./helpers/integration-fixtures');
const archiveStore = await import('../config-releases/store');

useVolumeReleaseFixture('integration-config-release-volume-publish');

describe('publish', () => {
  test('the head row names the version; the box env carries the stand-in, and the compile check passes', async () => {
    const w = await workspace('crv-publish', true);
    const ledger = new MemoryConfigReleaseLedger();
    const deps = publishDeps({ ledger });
    const run = await counted(() => publishConfigRelease(w.project, 'main', V(2), deps));
    expect([run.value, run.git]).toEqual(['published', 0]);
    const head = (await readReleaseHead(w.projectId, 'main'))!;
    expect(head.sourceCommit).toBe(V(2));
    expect(head.configTreeId).toMatch(HEX64);
    expect(head.roster.defaultAgent).toBe('from-volume');
    expect(ledger.assigned.map((row) => row.sourceCommit)).toEqual([V(2)]);
    const descriptor = JSON.parse(store.objects.get(head.descriptorKey)!.toString());
    expect([descriptor.source_commit, descriptor.source_version]).toEqual([volumeSourceCommit(V(2)), V(2)]);

    const governance = toDescriptor(await buildConfigRelease(w.project, V(2), 'project', { store }), { repositoryAccess: true }).compiled_governance;
    const env = await configReleaseEnvForSession(
      { projectId: w.projectId, ref: 'main', agentName: null, tip: V(2), expectedGovernanceEtag: Promise.resolve(agentConfigEtag(governance)) },
      deps,
    );
    const decoded = JSON.parse(Buffer.from(env!, 'base64').toString());
    expect(decoded.release_id).toBe(head.releaseId);
    expect(decoded.source_commit).toBe(volumeSourceCommit(V(2)));
  });

  test('a new box never boots the other config kind: the env gives no value, and the publish it starts moves the row to the served kind', async () => {
    /** Deps whose background publish runs here, with the same deps, and is collected. */
    const running = () => {
      const publishes: Array<Promise<unknown>> = [];
      const deps = publishDeps({
        schedule: (projectId, ref, commit, stale) => {
          publishes.push(rowOf(projectId).then((row) => publishConfigRelease(gitProject(row), ref, commit, deps, stale ? { staleReleaseId: stale } : {})));
        },
      });
      return { deps, publishes };
    };
    const asFlag = <T extends object>(project: T, flag: boolean) => ({ ...project, metadata: { experimental: { config_volume: flag } } });

    // Flag on, the head row still names the git tip (published while the flag was off).
    const on = await workspace('crv-kind-on', true);
    for (const input of [{ tip: V(2) }, { tip: null, servedKind: 'volume' as const }]) {
      const { deps, publishes } = running();
      expect(await publishConfigRelease(asFlag(on.project, false), 'main', on.sha, deps)).toBe('published');
      // Session create: the pin is the tip. Re-provision: the served kind.
      expect(await configReleaseEnvForSession({ projectId: on.projectId, ref: 'main', agentName: null, ...input }, deps)).toBeNull();
      await Promise.all(publishes);
      expect([input, publishes.length, (await readReleaseHead(on.projectId, 'main'))!.sourceCommit]).toEqual([input, 1, V(2)]);
    }
    // The same kind still serves the row (a control: the check above is the kind, not the store).
    const control = running();
    expect(await publishConfigRelease(asFlag(on.project, false), 'main', on.sha, control.deps)).toBe('published');
    expect(await configReleaseEnvForSession({ projectId: on.projectId, ref: 'main', agentName: null, tip: null, servedKind: 'git' }, control.deps)).not.toBeNull();

    // Flag off, the head row still names the volume version (published while the flag was on).
    const off = await workspace('crv-kind-off', false);
    for (const input of [{ tip: off.sha }, { tip: null, servedKind: 'git' as const }]) {
      const { deps, publishes } = running();
      expect(await publishConfigRelease(asFlag(off.project, true), 'main', null, deps)).toBe('published');
      expect((await readReleaseHead(off.projectId, 'main'))!.sourceCommit).toBe(V(2));
      expect(await configReleaseEnvForSession({ projectId: off.projectId, ref: 'main', agentName: null, ...input }, deps)).toBeNull();
      await Promise.all(publishes);
      expect([input, publishes.length, (await readReleaseHead(off.projectId, 'main'))!.sourceCommit]).toEqual([input, 1, off.sha]);
    }
  });

  test('the env build gives the release of the served kind: the pin at create, the volume head on a re-provision, git with the flag off', async () => {
    const deps = publishDeps();
    /** One env build of a new session, its config release env, and the head row after the publishes it started. */
    const provision = async (projectId: string, configPin: string | null, agentName = 'from-volume') => {
      const publishes: Array<Promise<unknown>> = [];
      const archive = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(store);
      const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((id, ref, commit) => {
        publishes.push(rowOf(id).then((row) => publishConfigRelease(gitProject(row), ref, commit ?? null, deps)));
      });
      try {
        const row = await rowOf(projectId);
        const sessionId = await seedSession({ project_id: projectId, account_id: row.accountId }, crypto.randomUUID());
        const env = await envBuild.buildSessionSandboxEnvVars({
          accountId: row.accountId, projectId, sessionId, userId: crypto.randomUUID(),
          repoUrl: row.repoUrl!, baseRef: row.defaultBranch, agentName,
          defaultBranch: row.defaultBranch, manifestPath: row.manifestPath ?? 'kortix.yaml', projectMetadata: row.metadata, configPin,
        });
        await Promise.all(publishes);
        return { release: 'KORTIX_CONFIG_RELEASE' in env, publishes: publishes.length, row: (await readReleaseHead(projectId, 'main'))!.sourceCommit };
      } finally {
        publish.mockRestore();
        archive.mockRestore();
      }
    };

    // Flag on: the row names V(1), the volume head is V(2). The versions differ in a file only:
    // the same compiled config, so the compile check alone would not republish.
    const on = await workspace('crv-env-on', true, { [V(1)]: VERSION_1, [V(2)]: { ...VERSION_1, 'notes/new.md': 'New.\n' } });
    expect(await publishConfigRelease(on.project, 'main', null, publishDeps({ resolveTip: async () => V(1) }))).toBe('published');
    // Session create pins V(1): the row serves, nothing to publish.
    expect(await provision(on.projectId, V(1))).toEqual({ release: true, publishes: 0, row: V(1) });
    // A re-provision has no pin: the V(1) row (same kind) serves while a publish moves it to the head.
    expect(await provision(on.projectId, null)).toEqual({ release: true, publishes: 1, row: V(2) });

    // Flag off, the row still names a volume version (published while the flag was on): no env, a publish of git.
    // The version holds the git files: the same compiled config, so only the kind check refuses the row.
    const off = await workspace('crv-env-off', false, { [V(1)]: GIT });
    expect(await publishConfigRelease({ ...off.project, metadata: { experimental: { config_volume: true } } }, 'main', null, deps)).toBe('published');
    expect((await readReleaseHead(off.projectId, 'main'))!.sourceCommit).toBe(V(1));
    expect(await provision(off.projectId, null, 'from-git')).toEqual({ release: false, publishes: 1, row: off.sha });
  });
});

describe('the served head', () => {
  test('a failing head read is that failure, not a 409 "base ref could not be resolved"', async () => {
    const w = await workspace('crv-c9', true);
    const failure = new Error('the database is down');
    const run = resolveDesiredRelease(
      { project: w.project, baseRef: 'main', sessionAgent: null, repositoryAccess: true, format: CONFIG_RELEASE_FORMAT_V3, recordAssignment: false },
      {
        ledger: new MemoryConfigReleaseLedger(),
        build: (p, commit, variant) => buildConfigRelease(p, commit, variant, { store }),
        resolveBase: commits.resolveCommitSha,
        readBase: commits.readMirrorCommitSha,
        checkBase: commits.resolveCommitSha,
        loadRoster: loadAgentRosterAtCommit,
        volumeHead: async () => {
          throw failure;
        },
      },
    );
    await expect(run).rejects.toBe(failure);
  });

  test('the write refusal and the release path agree on whether the workspace is served from its volume', async () => {
    const cases: Array<[string, boolean, string | null | 'no volume']> = [
      ['flag off', false, V(2)],
      ['flag on, no volume', true, 'no volume'],
      ['flag on, a head', true, V(2)],
      ['flag on, an invalid head row', true, 'not-a-version'],
    ];
    for (const [label, flag, head] of cases) {
      const w = await workspace(`crv-one-rule-${label.replace(/[^a-z]/g, '')}`, flag);
      if (head === 'no volume') await db.delete(configVolumes).where(eq(configVolumes.projectId, w.projectId));
      else await db.update(configVolumes).set({ headVersionId: head }).where(eq(configVolumes.projectId, w.projectId));
      const row = await rowOf(w.projectId);
      const refused = (await volumeServedWriteRule(row, row.defaultBranch)) !== null;
      // The release path: the tip a publish resolves, and the tip the descriptor route resolves.
      const published = await publishModule.resolvePublishTip(w.project, 'main');
      const released = (await desired(w.project)).baseSha;
      const fromVolume = label === 'flag on, a head';
      const expected = fromVolume ? V(2) : w.sha;
      expect([label, refused, published, released]).toEqual([label, fromVolume, expected, expected]);
    }
  });
});
