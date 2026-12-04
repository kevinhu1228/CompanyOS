/**
 * The fixtures that the config-volume write-refusal suites share: the commit
 * writer (`integration-config-volume-write-refusal.test.ts`), the merge
 * (`integration-config-volume-merge-refusal.test.ts`) and the git proxy
 * (`integration-config-volume-push-refusal.test.ts`).
 *
 * A workspace keeps `MANIFEST` in a bare repository under the suite's
 * temporary directory. With the flag `config_volume` on, a volume head holds
 * `MANIFEST` too: the workspace is served from its volume. With the flag off,
 * it is served from git. Each workspace has an owner and an account token.
 *
 * This module loads the app when it is imported. A suite imports it first,
 * so the app loads before the suite installs the Platinum fake or changes
 * the environment.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FakePlatinum } from './fake-config-volume';

import { eq, sql } from 'drizzle-orm';
import { accountMembers, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { workspaceWithVolume } from './fake-config-volume';
import { seedProject } from './integration-fixtures';
import { insertIntoView } from './compat-views';
import { createAccountToken } from '../../repositories/account-tokens';
import { resetConfigSourceWarnings } from '../../projects/config-source';
import { app } from '../../index';

const V1 = `vc_${'1'.padStart(26, '0')}`;
export const SERVED = 'served_from_config_volume';

/** The same config in git and on the volume, as an import leaves it. */
export const MANIFEST = `default_agent: worker
agents:
  worker:
    connectors: [side-conn]
    secrets: [SIDE_KEY]
connectors:
  - slug: side-conn
    provider: mcp
    url: http://127.0.0.1:9/mcp
triggers:
  - slug: side-hook
    type: webhook
    secret_env: SIDE_HOOK_SECRET
    prompt: synthetic
  - slug: side-cron
    type: cron
    cron: "0 9 * * *"
    prompt: synthetic
`;

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

export interface Workspace {
  projectId: string;
  accountId: string;
  owner: string;
  token: string;
  bare: string;
  label: string;
}

/** Writes `files` (path → content) into the checkout `work`. */
function writeFiles(work: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
}

/**
 * The repositories and workspaces of one suite, in a new temporary directory
 * `root` whose name starts with `prefix`. `httpUpstream(label)` is the URL
 * that serves the repository `<label>.git` of `root` over HTTP, for a
 * workspace made with `over: 'http'`. `remove()` deletes `root`.
 */
export function writeRefusalFixtures(fake: FakePlatinum, suite: { prefix: string; httpUpstream?: (label: string) => string }) {
  const root = mkdtempSync(join(tmpdir(), suite.prefix));
  let labels = 0;

  /**
   * A bare repository under `root`: `MANIFEST` and a README on `main`, with
   * `main` added or replacing; a branch per entry of `branches`, each from `main`.
   */
  function bareRepo(label: string, branches: Record<string, Record<string, string>> = {}, main: Record<string, string> = {}): string {
    const bare = join(root, `${label}.git`);
    const work = join(root, `${label}-work`);
    git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
    git(root, 'init', '-q', '--initial-branch=main', work);
    writeFiles(work, { 'kortix.yaml': MANIFEST, 'README.md': '# synthetic\n', ...main });
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'seed');
    git(work, 'push', '-q', bare, 'main');
    for (const [branch, files] of Object.entries(branches)) {
      git(work, 'checkout', '-q', '-b', branch, 'main');
      writeFiles(work, files);
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', `seed ${branch}`);
      git(work, 'push', '-q', bare, branch);
    }
    return bare;
  }

  const tipOf = (bare: string, branch = 'main') => git(root, '--git-dir', bare, 'rev-parse', `refs/heads/${branch}`);
  const fileAt = (bare: string, path: string, branch = 'main') => git(root, '--git-dir', bare, 'show', `refs/heads/${branch}:${path}`);

  /** The URL that serves `label`'s repository over HTTP. */
  function httpUrl(label: string): string {
    if (!suite.httpUpstream) throw new Error(`${label}: over 'http' needs the suite's httpUpstream`);
    return suite.httpUpstream(label);
  }

  /**
   * A workspace whose git holds `MANIFEST` (and `main`), with the flag on (a
   * volume head holding `MANIFEST`: served from its volume) or off. `over:
   * 'http'` makes git reach it through `httpUpstream` (the git proxy's
   * upstream). `volume` adds files to (or replaces) the volume head's.
   */
  async function workspace(
    flag: 'on' | 'off',
    opts: { over?: 'path' | 'http'; branches?: Record<string, Record<string, string>>; main?: Record<string, string>; volume?: Record<string, string> } = {},
  ): Promise<Workspace> {
    const label = `cvwr-${flag}-${++labels}`;
    const bare = bareRepo(label, opts.branches, opts.main);
    const projectId =
      flag === 'on'
        ? (await workspaceWithVolume(fake, label, { [V1]: { 'kortix.yaml': MANIFEST, ...opts.volume } })).projectId
        : (await seedProject(label)).project_id;
    const repoUrl = opts.over === 'http' ? httpUrl(label) : bare;
    await db
      .update(projects)
      .set({ repoUrl, metadata: { experimental: { config_volume: flag === 'on' } } })
      .where(eq(projects.projectId, projectId));
    resetConfigSourceWarnings();
    const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, projectId));
    const owner = crypto.randomUUID();
    await db.execute(
      sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${owner}::uuid, ${`cvwr-${owner.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
    );
    await insertIntoView(db, accountMembers, { userId: owner, accountId: row!.accountId, accountRole: 'owner' });
    const token = (await createAccountToken({ accountId: row!.accountId, userId: owner, name: 'synthetic-write-refusal' })).secretKey;
    return { projectId, accountId: row!.accountId, owner, token, bare, label };
  }

  return { root, tipOf, fileAt, workspace, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** A request to the API as `w`'s owner: the status and the JSON body (`{ text }` when the body is not JSON). */
export async function call(w: Workspace, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
}
