/**
 * The fixtures of the config reader suites of Config Volume Plan P3.7: the
 * routes with the flag on (`integration-config-volume-readers.test.ts`), off
 * (`integration-config-volume-readers-git.test.ts`), on with no volume head
 * (`integration-config-volume-readers-nohead.test.ts`) and on with a head that
 * names no volume version (`integration-config-volume-readers-badhead.test.ts`),
 * and the readers that no route answers from
 * (`integration-config-volume-reader-jobs.test.ts`).
 *
 * A workspace's git holds `files('gitside')` and its config volume, when it
 * has one, `files('volside')` at `V1`. So every answer names the store it
 * came from (`sideOf`). The modes:
 * - `on`: the flag `config_volume` on and a volume head: served from its volume;
 * - `off`: a volume head and the flag off: git, as before;
 * - `nohead`: the flag on and no config volume: git;
 * - `badhead`: the flag on and a config volume whose head is `head` (no volume
 *   version id, {@link BAD_HEAD}): git, and no Platinum call. Platinum would
 *   read `at=head` as the volume's live head.
 *
 * Git processes are counted with `KORTIX_GIT_TRACE` (one line per git process
 * the API starts). A suite runs its `on` cases before it makes any git read,
 * so a flag-on case proves "no git process at all", not "none attributed".
 *
 * This module loads the app when it is imported. A suite imports it first,
 * so the app loads before the suite installs the Platinum fake.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FakePlatinum } from './fake-config-volume';

const { git } = await import('./config-volume-write-refusal');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projects } = await import('@kortix/db');
const { projectsView } = await import('../../workspaces/rows');
const { config } = await import('../../config');
const { db } = await import('../../shared/db');
const { app } = await import('../../index');
const { fakePlatinum, workspaceWithVolume } = await import('./fake-config-volume');
const { seedProject } = await import('./integration-fixtures');
const { insertIntoView } = await import('./compat-views');
const { createAccountToken } = await import('../../repositories/account-tokens');
const { resetConfigSourceWarnings } = await import('../../projects/config-source');

export type Mode = 'on' | 'off' | 'nohead' | 'badhead';
export type Side = 'gitside' | 'volside';
export const V1 = `vc_${'1'.padStart(26, '0')}`;
/** The head of a `badhead` workspace's config volume row: a value no volume version id has. */
export const BAD_HEAD = 'head';

/**
 * One store's config: an agent with a prompt file and an App grant, a skill,
 * an environment built from a Dockerfile, a webhook, a required secret, an
 * eval suite, and an OpenAPI connector with its spec.
 */
export const files = (side: Side): Record<string, string> => ({
  'kortix.yaml': `default_agent: ${side}-agent
env:
  required: [${side.toUpperCase()}_KEY]
agents:
  ${side}-agent:
    prompt_file: prompts/${side}-agent.md
    apps: "*"
skills:
  ${side}-skill: skills/${side}-skill
environments:
  ${side}-env:
    dockerfile: envs/${side}/Dockerfile
connectors:
  - slug: ${side}-api
    provider: openapi
    spec: specs/${side}.yaml
triggers:
  - slug: ${side}-hook
    type: webhook
    secret_env: ${side.toUpperCase()}_HOOK_SECRET
    prompt: synthetic
evals:
  ${side}-suite:
    tasks: evals/${side}-tasks
`,
  [`prompts/${side}-agent.md`]: `${side} prompt\n`,
  [`skills/${side}-skill/SKILL.md`]: `---\nname: ${side}-skill\ndescription: The ${side} skill.\n---\n\nSynthetic.\n`,
  [`envs/${side}/Dockerfile`]: `FROM example.test/${side}:1\n`,
  [`specs/${side}.yaml`]: `openapi: 3.0.0
info: { title: ${side}, version: "1" }
servers: [{ url: "https://${side}.example.test" }]
components:
  securitySchemes:
    ${side}Key: { type: apiKey, in: header, name: X-${side}-Key }
security: [{ ${side}Key: [] }]
paths:
  /${side}:
    get: { operationId: ${side}Read, responses: { "200": { description: ok } } }
`,
  [`specs/${side}-routes.yaml`]: `routes:\n  - name: ${side}-route\n    method: GET\n    path: /${side}\n`,
  [`evals/${side}-tasks/${side}-task/instruction.md`]: `Synthetic ${side} task.\n`,
  [`evals/${side}-tasks/${side}-task/task.toml`]: 'version = "1.0"\n',
  [`evals/${side}-tasks/${side}-task/tests/test.sh`]: '#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n',
});

/** Which store's config a text names. */
export function sideOf(text: string): Side | 'both' | 'none' {
  const lower = text.toLowerCase();
  const vol = lower.includes('volside');
  const gitSide = lower.includes('gitside');
  return vol && gitSide ? 'both' : vol ? 'volside' : gitSide ? 'gitside' : 'none';
}

/** The status and the store an answer names; the body too when it is no 200, so a failure shows it. */
export const answer = (got: { status: number; text: string }) =>
  got.status === 200 ? { status: 200, side: sideOf(got.text) } : { status: got.status, side: sideOf(got.text), body: got.text.slice(0, 500) };

/** The routes whose config reads moved onto the config source, as a path of `w`. */
export const READER_ROUTES: Array<[string, (w: Workspace) => string]> = [
  ['GET /detail: the agents, skills and files of the live summary', (w) => `/v1/projects/${w.projectId}/detail`],
  ['GET /triggers', (w) => `/v1/projects/${w.projectId}/triggers`],
  ['GET /agents/:name/config: the manifest for edit and the prompt file', (w) => `/v1/projects/${w.projectId}/agents/${w.side}-agent/config`],
  ['GET /capabilities: the manifest and the SKILL.md descriptions', (w) => `/v1/projects/${w.projectId}/capabilities`],
  ['GET /environments', (w) => `/v1/projects/${w.projectId}/environments`],
  ['GET /secrets: the required secrets of the summary', (w) => `/v1/projects/${w.projectId}/secrets`],
  ['GET /resource-grants: the agents and skills a grant can name', (w) => `/v1/projects/${w.projectId}/resource-grants`],
  ['GET /evals: the suites', (w) => `/v1/projects/${w.projectId}/evals`],
  ['GET /evals/tasks: the tasks of a suite', (w) => `/v1/projects/${w.projectId}/evals/tasks?suite=${w.side}-suite`],
];

export interface Workspace {
  projectId: string;
  accountId: string;
  /** The caller `token` signs in as: the workspace's owner. */
  userId: string;
  token: string;
  /** The bare repository its git reads. */
  bare: string;
  mode: Mode;
  /** The store that serves it. */
  side: Side;
}

/**
 * The workspaces of one suite, in a new temporary directory whose name starts
 * with `prefix`. `install()` installs the Platinum fake, the git trace and a
 * git cache under that directory; `remove()` restores them and deletes it.
 */
export function readerFixtures(fake: FakePlatinum, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const traceFile = join(root, 'git.trace');
  const previous = { trace: config.KORTIX_GIT_TRACE, cache: process.env.KORTIX_GIT_CACHE_DIR };
  let shared: string | null = null;
  let labels = 0;

  /** A bare repository with `files('gitside')` on `main`. */
  function bareRepo(label: string): string {
    const bare = join(root, `${label}.git`);
    const work = join(root, `${label}-work`);
    git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
    git(root, 'init', '-q', '--initial-branch=main', work);
    for (const [path, content] of Object.entries(files('gitside'))) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'seed');
    git(work, 'push', '-q', bare, 'main');
    return bare;
  }

  /**
   * A workspace in `mode`, with an owner and an account token. Workspaces
   * share one bare repository (each has its own mirror); `ownRepo` gives it
   * its own, for a write. `owner` makes an existing user its owner.
   */
  async function workspace(mode: Mode, opts: { ownRepo?: boolean; owner?: string } = {}): Promise<Workspace> {
    const label = `cvr-${mode}-${++labels}`;
    const bare = opts.ownRepo ? bareRepo(label) : (shared ??= bareRepo('shared'));
    const projectId =
      mode === 'nohead'
        ? (await seedProject(label)).project_id
        : (await workspaceWithVolume(fake, label, { [V1]: files('volside') })).projectId;
    await db
      .update(projects)
      .set({ repoUrl: bare, metadata: { experimental: { config_volume: mode !== 'off', evals: true } } })
      .where(eq(projects.projectId, projectId));
    if (mode === 'badhead') await db.execute(sql`UPDATE kortix.config_volumes SET head_version_id = ${BAD_HEAD} WHERE project_id = ${projectId}::uuid`);
    resetConfigSourceWarnings();
    const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, projectId));
    const caller = await ownerOf(row!.accountId, opts.owner);
    return { projectId, accountId: row!.accountId, ...caller, bare, mode, side: mode === 'on' ? 'volside' : 'gitside' };
  }

  /** `userId` (a new user when absent) as an owner of the account, with an account token. */
  async function ownerOf(accountId: string, userId?: string): Promise<{ userId: string; token: string }> {
    const owner = userId ?? crypto.randomUUID();
    if (!userId) {
      await db.execute(
        sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${owner}::uuid, ${`cvr-${owner.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
      );
    }
    await insertIntoView(db, accountMembers, { userId: owner, accountId, accountRole: 'owner' });
    const token = (await createAccountToken({ accountId, userId: owner, name: 'synthetic-readers' })).secretKey;
    return { userId: owner, token };
  }

  /** `w` as a second owner of it signs in: another caller of the same workspace. */
  async function colleague(w: Workspace): Promise<Workspace> {
    return { ...w, ...(await ownerOf(w.accountId)) };
  }

  /** The workspace's project row, as the API reads it. */
  async function rowOf(w: Workspace) {
    const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, w.projectId));
    return row!;
  }

  /** The files of `w`'s config volume at `V1`, as the Platinum fake serves them: a file set here is on the volume. */
  async function volumeFiles(w: Workspace): Promise<Map<string, string | Uint8Array>> {
    const [row] = await db.select({ volumeId: configVolumes.volumeId }).from(configVolumes).where(eq(configVolumes.projectId, w.projectId));
    return fake.volumes.get(row!.volumeId)!.get(V1)!;
  }

  /** Git processes the API started so far. */
  const gitCalls = () => (existsSync(traceFile) ? readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).length : 0);

  /** `run()`, with the git processes and Platinum calls it made. */
  async function measured<T>(run: () => Promise<T>) {
    const git0 = gitCalls();
    const platinum0 = fake.calls.length;
    const value = await run();
    return { value, git: gitCalls() - git0, platinum: fake.calls.length - platinum0 };
  }

  /** `method path` as `w`'s owner: status, body bytes and text, headers, git processes and Platinum calls. */
  async function request(w: Workspace, method: string, path: string, body?: unknown) {
    const { value, git: gitDelta, platinum } = await measured(async () => {
      const res = await app.request(path, {
        method,
        headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, bytes, text: new TextDecoder().decode(bytes) };
    });
    return { ...value, git: gitDelta, platinum };
  }

  /** `method path` as `w`'s owner, with the response body left unread. */
  function open(w: Workspace, method: string, path: string): Promise<Response> {
    return Promise.resolve(app.request(path, { method, headers: { Authorization: `Bearer ${w.token}` } }));
  }

  let archives = 0;
  /** The files of a zip (name → text), as `unzip` reads them: the archive opens in a real zip tool. Folder entries are left out. */
  function unzipped(bytes: Uint8Array): Record<string, string> {
    const file = join(root, `archive-${++archives}.zip`);
    writeFileSync(file, bytes);
    const names = execFileSync('unzip', ['-Z1', file]).toString().split('\n').filter((name) => name && !name.endsWith('/'));
    return Object.fromEntries(names.map((name) => [name, execFileSync('unzip', ['-p', file, name]).toString()]));
  }

  return {
    root,
    install() {
      fake.install();
      config.KORTIX_GIT_TRACE = traceFile;
      process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
    },
    remove() {
      config.KORTIX_GIT_TRACE = previous.trace;
      if (previous.cache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
      else process.env.KORTIX_GIT_CACHE_DIR = previous.cache;
      fake.uninstall();
      rmSync(root, { recursive: true, force: true });
    },
    workspace,
    colleague,
    rowOf,
    volumeFiles,
    gitCalls,
    measured,
    request,
    open,
    unzipped,
    tipOf: (bare: string) => git(root, '--git-dir', bare, 'rev-parse', 'refs/heads/main'),
    fileAt: (bare: string, path: string) => git(root, '--git-dir', bare, 'show', `refs/heads/main:${path}`),
  };
}

/**
 * The suite of a workspace git serves (`off`, `nohead` or `badhead`): each
 * reader route and the folder archive answer git's config, and start git
 * processes. With a head that names no volume version (`badhead`), no route
 * calls Platinum: every reader asks the one head check.
 */
export function gitRouteSuite(mode: 'off' | 'nohead' | 'badhead', prefix: string): void {
  const fake = fakePlatinum();
  const fx = readerFixtures(fake, prefix);
  beforeAll(() => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only <this file>');
    fx.install();
  });
  afterAll(() => fx.remove());

  describe(`${mode}: git, as before`, () => {
    for (const [name, path] of READER_ROUTES) {
      test(name, async () => {
        const w = await fx.workspace(mode);
        const got = await fx.request(w, 'GET', path(w));
        expect(answer(got)).toEqual({ status: 200, side: 'gitside' });
        expect(got.git).toBeGreaterThan(0);
        if (mode === 'badhead') expect(got.platinum).toBe(0);
      });
    }

    test('GET /files/archive: git archive of the folder', async () => {
      const w = await fx.workspace(mode);
      const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=skills`);
      expect({ status: got.status, type: got.headers.get('Content-Type') }).toEqual({ status: 200, type: 'application/zip' });
      expect(fx.unzipped(got.bytes)).toEqual({ 'gitside-skill/SKILL.md': files('gitside')['skills/gitside-skill/SKILL.md']! });
      expect(got.git).toBeGreaterThan(0);
      if (mode === 'badhead') expect(got.platinum).toBe(0);
    });

    test('GET /files/content?path=kortix.yaml: the file from git', async () => {
      const w = await fx.workspace(mode);
      const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=kortix.yaml`);
      expect(answer(got)).toEqual({ status: 200, side: 'gitside' });
      expect(got.git).toBeGreaterThan(0);
      if (mode === 'badhead') expect(got.platinum).toBe(0);
    });
  });
}
