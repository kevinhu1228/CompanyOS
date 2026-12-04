/**
 * A config release built from a config volume version (Config Volume Plan
 * P3.9): the descriptor's `source_version`, and where `obtainRelease` may get
 * such a release. Its only remote source is its archive (the signed store URL,
 * then the API): never the project snapshot and never a git fetch. A git
 * release keeps its five sources in today's order.
 *
 * Real repositories (SHA-256 object format for the volume release, so its ids
 * have the API's shape), real archives, a fake API, a release store on disk.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config } from '@/lib/config/config'
import { createPiConfigReleases } from '@/harness/pi/config-release'
import { readReleaseManifest, releaseDir } from '@/services/config-provider/boot-config'
import { isFeatureDisabledError } from '@/services/config-provider/api-client'
import { parseConfigReleaseDescriptor } from '@/services/config-provider/descriptor'
import { obtainRelease, type ObtainReleaseInput } from '@/services/config-provider/obtain'
import { manifestFromDescriptor } from '@/services/config-provider/release'
import { resetSessionTokenHealthForTests } from '@/lib/kortix-api/session-token-health'
import {
  FEATURE_DISABLED,
  buildRelease,
  buildVolumeRelease,
  commitAll,
  git,
  initRepo,
  publishRelease,
  serveRelease,
  serveSnapshot,
  startFakeApi,
  write,
  type BuiltRelease,
  type FakeApi,
} from './helpers/config-release-fixtures'

const TOKEN = 'sandbox-token'
// Synthetic config volume version ids: `vc_` and 26 Crockford base32 characters.
const VERSION_ONE = `vc_${'0'.repeat(25)}1`
const VERSION_TWO = `vc_${'0'.repeat(25)}2`
const governance = (prompt: string) => JSON.stringify({ schema: 3, default_agent: 'build', agent: { build: { prompt } } })

let api: FakeApi
let tmp: string
let repo: string
let root: string
let noticePath: string

beforeEach(() => {
  api = startFakeApi(TOKEN)
  tmp = mkdtempSync(join(tmpdir(), 'config-release-volume-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'store')
  noticePath = join(tmp, 'notice', 'config-release.md')
  mkdirSync(join(tmp, 'managed'), { recursive: true })
  resetSessionTokenHealthForTests()
})

afterEach(() => {
  api.stop()
  resetSessionTokenHealthForTests()
  // Releases are sealed read-only.
  spawnSync('chmod', ['-R', 'u+w', tmp])
  rmSync(tmp, { recursive: true, force: true })
})

/** One commit with a registered skill; `objectFormat` picks the id shape. */
function commitSkill(skill: string, objectFormat: 'sha1' | 'sha256'): string {
  if (!existsSync(join(repo, '.git'))) initRepo(repo, { objectFormat })
  write(repo, 'kortix.yaml', `skills:\n  ${skill}: skills/${skill}\n`)
  write(repo, `skills/${skill}/SKILL.md`, `---\nname: ${skill}\ndescription: ${skill} skill\n---\nBody.\n`)
  return commitAll(repo, skill)
}

function volumeRelease(skill: string, version: string, prompt = skill): BuiltRelease {
  return buildVolumeRelease(repo, commitSkill(skill, 'sha256'), version, { projectId: 'proj-1', governance: governance(prompt) })
}

function gitRelease(skill: string, prompt = skill): BuiltRelease {
  return buildRelease(repo, commitSkill(skill, 'sha1'), { projectId: 'proj-1', governance: governance(prompt) })
}

const apiOf = (fetchImpl?: typeof fetch) => ({ apiUrl: api.url, projectId: 'proj-1', sessionId: 'sess-1', token: TOKEN, fetchImpl })
const gitOf = (): ObtainReleaseInput['git'] => ({ repoUrl: repo, apiUrl: api.url, projectId: 'proj-1', sandboxToken: TOKEN })

/** A signed archive download that records when obtainRelease reads it. */
function signedArchive(calls: string[], result: Buffer | Error): Promise<Buffer> {
  const read = () => {
    calls.push('signed')
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  }
  const lazy: PromiseLike<Buffer> = { then: (ok, fail) => read().then(ok, fail) }
  return lazy as Promise<Buffer>
}

/** The one-commit Git fetch seam: records its call, then fetches `commit` from the local repository. */
function recordingGitFetch(calls: string[]): NonNullable<ObtainReleaseInput['fetchCommit']> {
  return async (cfg, commit, dir) => {
    calls.push(`git ${commit}`)
    mkdirSync(dir, { recursive: true })
    initRepo(dir, { objectFormat: commit.length === 64 ? 'sha256' : 'sha1' })
    git(dir, 'fetch', '-q', '--depth', '1', cfg.repoUrl!, commit)
    git(dir, 'checkout', '-q', '--detach', commit)
  }
}

/** A snapshot transfer that records its call and answers 404: no snapshot. */
const missingSnapshot = (calls: string[]): typeof fetch =>
  (async () => {
    calls.push('snapshot')
    return new Response('missing', { status: 404 })
  }) as unknown as typeof fetch

describe('the descriptor: source_version', () => {
  test('absent (an older API, a git release) and null read as null; a version id is kept; anything else is refused', () => {
    const { descriptor } = gitRelease('deploy')
    const { source_version: _omitted, ...older } = descriptor
    expect(parseConfigReleaseDescriptor(older).source_version).toBeNull()
    expect(parseConfigReleaseDescriptor({ ...descriptor, source_version: null }).source_version).toBeNull()
    expect(parseConfigReleaseDescriptor({ ...descriptor, source_version: VERSION_ONE }).source_version).toBe(VERSION_ONE)
    for (const bad of ['vc_short', `vc_${'I'.repeat(26)}`, 'a'.repeat(40), 42]) {
      expect(() => parseConfigReleaseDescriptor({ ...descriptor, source_version: bad })).toThrow(/source_version/)
    }
  })

  test("the API's volume descriptor parses: the stand-in source_commit, 64-hex ids, an archive URL with ?version=", () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    const parsed = parseConfigReleaseDescriptor(JSON.parse(JSON.stringify(one.descriptor)))
    expect(parsed.source_version).toBe(VERSION_ONE)
    expect(parsed.config_tree_id).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.files!.every(([, , blob]) => blob.length === 64)).toBe(true)
    expect(parsed.archive!.url).toEndWith(`?version=${VERSION_ONE}`)
  })

  test('the release manifest keeps source_version for a volume release only; the store refuses a malformed one', async () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    const volumeManifest = manifestFromDescriptor(one.descriptor, one.descriptor.release_id!)
    expect(volumeManifest.source_version).toBe(VERSION_ONE)
    const gitManifest = manifestFromDescriptor({ ...one.descriptor, source_version: null }, one.descriptor.release_id!)
    expect('source_version' in gitManifest).toBe(false)

    await obtainRelease({ root, manifest: volumeManifest, snapshot: null, api: apiOf(), signedArchive: Promise.resolve(one.archive), git: null })
    const id = one.descriptor.release_id!
    expect((await readReleaseManifest(root, id))?.source_version).toBe(VERSION_ONE)
    const path = join(root, `${id}.json`)
    const onDisk = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...onDisk, source_version: 'not-a-version' }))
    expect(await readReleaseManifest(root, id)).toBeNull()
    // A manifest from a daemon that predates the field reads as a git release.
    const { source_version: _gone, ...older } = onDisk
    writeFileSync(path, JSON.stringify(older))
    const read = await readReleaseManifest(root, id)
    expect(read).toMatchObject({ release_id: id })
    expect(read?.source_version).toBeUndefined()
  })
})

describe('obtainRelease: a config volume release', () => {
  test('from the signed archive: no project snapshot, no API archive, no git fetch', async () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    const calls: string[] = []
    const snapshot = serveSnapshot(api, repo, git(repo, 'rev-parse', 'HEAD'))

    const result = await obtainRelease({
      root,
      manifest: manifestFromDescriptor(one.descriptor, one.descriptor.release_id!),
      snapshot,
      api: apiOf(),
      signedArchive: signedArchive(calls, one.archive),
      git: gitOf(),
      fetchImpl: missingSnapshot(calls),
      fetchCommit: recordingGitFetch(calls),
    })

    expect(result.transport).toBe('archive')
    expect(calls).toEqual(['signed'])
    expect(api.archiveRequests).toEqual([])
    expect(existsSync(join(releaseDir(root, one.descriptor.release_id!), 'skills', 'deploy', 'SKILL.md'))).toBe(true)
  })

  test('from the API archive, by version, when the signed archive fails', async () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    api.archives.set(one.descriptor.config_tree_id!, one.archive)
    const calls: string[] = []

    const result = await obtainRelease({
      root,
      manifest: manifestFromDescriptor(one.descriptor, one.descriptor.release_id!),
      snapshot: null,
      api: apiOf(),
      signedArchive: signedArchive(calls, new Error('signed archive answered 403')),
      git: gitOf(),
      fetchCommit: recordingGitFetch(calls),
    })

    expect(result.transport).toBe('archive')
    expect(calls).toEqual(['signed'])
    expect(api.archiveRequests).toHaveLength(1)
    expect(api.archiveRequests[0]!.path).toBe(`/v1/projects/proj-1/config-archives/${one.descriptor.config_tree_id}`)
    expect(api.archiveRequests[0]!.query).toBe(`?version=${VERSION_ONE}`)
  })

  test('no archive delivers it: it throws with every reason, and neither the snapshot nor git is asked', async () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    // A snapshot and a project remote that WOULD deliver the commit are both offered.
    const snapshot = serveSnapshot(api, repo, git(repo, 'rev-parse', 'HEAD'))
    api.archiveOverride = { status: 500, json: { error: 'store down' } }
    const calls: string[] = []
    const input = {
      root,
      manifest: manifestFromDescriptor(one.descriptor, one.descriptor.release_id!),
      snapshot,
      api: apiOf(),
      git: gitOf(),
      fetchImpl: missingSnapshot(calls),
      fetchCommit: recordingGitFetch(calls),
    }

    const failed = await obtainRelease({ ...input, signedArchive: signedArchive(calls, new Error('signed archive answered 403')) }).catch((err: Error) => err)
    expect(failed).toBeInstanceOf(Error)
    expect((failed as Error).message).toContain('the published archive did not deliver it: signed archive answered 403')
    expect((failed as Error).message).toContain('the API archive did not deliver it')
    expect(calls).toEqual(['signed'])
    expect(api.storageRequests).toEqual([])

    // A descriptor with no archive: nothing to download, and still no other source.
    const bare = { ...input.manifest, archive_url: '', archive_bytes: 0 }
    const noArchive = await obtainRelease({ ...input, manifest: bare }).catch((err: Error) => err)
    expect((noArchive as Error).message).toBe(`config version ${VERSION_ONE}: the API sent no archive`)
    expect(calls).toEqual(['signed'])
    expect(existsSync(releaseDir(root, one.descriptor.release_id!))).toBe(false)
  })

  test('feature_disabled from the API archive is one more reason, never a revert to /workspace', async () => {
    const one = volumeRelease('deploy', VERSION_ONE)
    api.archiveOverride = FEATURE_DISABLED
    const failed = await obtainRelease({
      root,
      manifest: manifestFromDescriptor(one.descriptor, one.descriptor.release_id!),
      snapshot: null,
      api: apiOf(),
      git: null,
    }).catch((err: unknown) => err)
    expect(isFeatureDisabledError(failed)).toBe(false)
    expect((failed as Error).message).toStartWith(`config version ${VERSION_ONE}: the API archive did not deliver it:`)
    expect((failed as Error).message).toContain('not enabled for this project')
  })
})

describe('obtainRelease: a git release keeps its five sources in order', () => {
  test('disk, then the snapshot, then the signed archive, then the API archive, then git', async () => {
    const one = gitRelease('deploy')
    const manifest = manifestFromDescriptor(one.descriptor, one.descriptor.release_id!)
    const commit = one.descriptor.source_commit!
    const snapshot = serveSnapshot(api, repo, commit)
    api.archives.set(one.descriptor.config_tree_id!, one.archive)

    // 1. The snapshot fails, the signed archive fails, the API archive delivers.
    const calls: string[] = []
    const viaApi = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push('api')
      return fetch(url, init)
    }) as typeof fetch
    const first = await obtainRelease({
      root,
      manifest,
      snapshot,
      api: apiOf(viaApi),
      signedArchive: signedArchive(calls, new Error('signed archive answered 403')),
      git: gitOf(),
      fetchImpl: missingSnapshot(calls),
      fetchCommit: recordingGitFetch(calls),
    })
    expect(first.transport).toBe('archive')
    expect(calls).toEqual(['snapshot', 'signed', 'api'])

    // 2. The copy on disk is first: nothing else is asked.
    calls.length = 0
    const again = await obtainRelease({ root, manifest, snapshot, api: apiOf(viaApi), signedArchive: signedArchive(calls, one.archive), git: gitOf(), fetchImpl: missingSnapshot(calls), fetchCommit: recordingGitFetch(calls) })
    expect(again.transport).toBe('disk')
    expect(calls).toEqual([])

    // 3. A tree over the archive cap (no archive) on a new box: the snapshot, then git, by its commit.
    root = join(tmp, 'store-2')
    const noArchive = { ...manifest, archive_url: '', archive_bytes: 0 }
    const viaGit = await obtainRelease({ root, manifest: noArchive, snapshot, api: apiOf(viaApi), git: gitOf(), fetchImpl: missingSnapshot(calls), fetchCommit: recordingGitFetch(calls) })
    expect(viaGit.transport).toBe('git')
    expect(calls).toEqual(['snapshot', `git ${commit}`])

    // 4. The snapshot that holds the commit wins over every archive.
    root = join(tmp, 'store-3')
    calls.length = 0
    const viaSnapshot = await obtainRelease({ root, manifest, snapshot, api: apiOf(viaApi), signedArchive: signedArchive(calls, one.archive), git: gitOf(), fetchCommit: recordingGitFetch(calls) })
    expect(viaSnapshot.transport).toBe('snapshot')
    expect(calls).toEqual([])
  })

  test('a failing API archive still throws its own error, as before', async () => {
    const one = gitRelease('deploy')
    api.archiveOverride = { status: 500, json: { error: 'store down' } }
    const calls: string[] = []
    const failed = await obtainRelease({
      root,
      manifest: manifestFromDescriptor(one.descriptor, one.descriptor.release_id!),
      snapshot: null,
      api: apiOf(),
      git: gitOf(),
      fetchCommit: recordingGitFetch(calls),
    }).catch((err: Error) => err)
    expect((failed as Error).name).toBe('ConfigReleaseApiError')
    expect(calls).toEqual([])
  })
})

describe('pi boot and convergence on a config volume release', () => {
  function create(checkout: Partial<Config> = {}) {
    const env: NodeJS.ProcessEnv = { KORTIX_SESSION_ID: 'sess-1', KORTIX_COMPILED_AGENT_CONFIG: governance('provisioned') }
    const releases = createPiConfigReleases({
      cfg: { apiUrl: api.url, projectId: 'proj-1', sandboxToken: TOKEN, ...checkout } as Config,
      env,
      root,
      noticePath,
      managedSkillsDir: join(tmp, 'managed'),
    })
    return { releases, env }
  }
  const idleRuntime = { idle: () => true, reconfigure: async () => undefined, restart: async () => undefined }

  test('a published release boots from the store alone; a restart boots it from disk; the notice names the version', async () => {
    const one = volumeRelease('deploy', VERSION_ONE, 'version one')
    const marks: string[] = []
    const first = create({ configRelease: publishRelease(api, one), repoUrl: repo })
    await first.releases.boot((label) => marks.push(label))

    const id = one.descriptor.release_id!
    expect(first.releases.report()).toMatchObject({ release_id: id, source: 'release', proven: true, fallback_reason: null })
    expect(first.env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('version one'))
    expect(marks).toEqual(['config-release-published', 'config-release-archive', 'config-release-proven'])
    expect(api.descriptorRequests).toEqual([])
    expect(api.archiveRequests).toEqual([])
    const notice = readFileSync(noticePath, 'utf8')
    expect(notice).toContain(`at config version ${VERSION_ONE}`)
    expect(notice).not.toContain(one.descriptor.source_commit!.slice(0, 12))

    marks.length = 0
    const restarted = create({ configRelease: publishRelease(api, one), repoUrl: repo })
    await restarted.releases.boot((label) => marks.push(label))
    expect(marks).toEqual(['config-release-published', 'config-release-disk', 'config-release-proven'])
  })

  test('the descriptor route: the archive by version; with no archive the box keeps its running config and git is never asked', async () => {
    const one = volumeRelease('deploy', VERSION_ONE, 'version one')
    serveRelease(api, one)
    const marks: string[] = []
    const { releases } = create({ repoUrl: repo })
    await releases.boot((label) => marks.push(label))
    expect(marks).toEqual(['config-release-fetched', 'config-release-archive', 'config-release-proven'])
    expect(api.archiveRequests.map((r) => r.query)).toEqual([`?version=${VERSION_ONE}`])

    // The next version reaches the box at its next convergence.
    const two = volumeRelease('review', VERSION_TWO, 'version two')
    serveRelease(api, two)
    expect(await releases.converge(idleRuntime)).toMatchObject({ ok: true, outcome: 'applied' })
    expect(releases.report().release_id).toBe(two.descriptor.release_id)
    expect(readFileSync(noticePath, 'utf8')).toContain(`at config version ${VERSION_TWO}`)

    // A version the API cannot deliver: the running config stays, and the reason says why.
    const three = volumeRelease('triage', `vc_${'0'.repeat(25)}3`, 'version three')
    api.respond({ status: 200, json: three.descriptor })
    api.archiveOverride = { status: 500, json: { error: 'store down' } }
    const kept = await releases.converge(idleRuntime)
    expect(kept).toMatchObject({ ok: false, outcome: 'failed' })
    expect(kept.reason).toContain('the API archive did not deliver it')
    expect(releases.report().release_id).toBe(two.descriptor.release_id)
    // With git in the list, the project remote would have been tried and named here.
    expect(kept.reason).not.toContain('project remote')
  })
})
