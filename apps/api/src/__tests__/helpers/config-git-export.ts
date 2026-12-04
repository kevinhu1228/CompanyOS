/**
 * The fixtures the config git export suites share
 * (`integration-config-git-export.test.ts`,
 * `integration-config-git-export-retries.test.ts`): Platinum faked at
 * `fetch`, workspaces whose remote is a local bare repository, and readers
 * of that repository and of the status row.
 *
 * Every git repository lives under one temporary directory, removed by
 * `remove()`; the API's mirror cache points into it too.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { configGitExports, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { setConfigExportBeforePush } from '../../projects/config-git-export/writer';
import { fakePlatinum, workspaceWithVolume } from './fake-config-volume';
import { createLocalGitUpstream } from './local-git-upstream';

export const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-git-export');
export const root = mkdtempSync(join(tmpdir(), 'kortix-config-git-export-'));
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

/** Install the fake and let the export push to a local bare repository without a token. */
export function install(): void {
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
}

export function remove(): void {
  setConfigExportBeforePush(null);
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  fake.uninstall();
  cache.remove();
  rmSync(root, { recursive: true, force: true });
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd, stdio: 'pipe' });
export const out = (cwd: string, ...args: string[]) => git(cwd, ...args).toString().trim();

export const v = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const MINUTE = 60_000;
/** The test's clock: every tick names its time. */
export const T0 = new Date('2026-12-04T10:00:00.000Z');
export const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE);

export const MANIFEST = 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: agents/writer.md\n';
/** What git holds before the export: config, a config file the volume does not hold, and files that are not config. */
export const GIT_FILES: Record<string, string> = {
  'kortix.yaml': MANIFEST,
  'agents/writer.md': 'You write.\n',
  'workflows/old.yaml': 'steps: []\n',
  'apps/site/index.html': '<p>site</p>\n',
  'notes/plan.txt': 'not config\n',
};
export const BASE = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'You write.\n' };

let labels = 0;

/** A bare repository under `root` holding GIT_FILES (and a README) on `main`. */
export function bareRepo(label: string): string {
  const bare = join(root, `${label}.git`);
  const work = join(root, `${label}-seed`);
  git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
  git(root, 'init', '-q', '--initial-branch=main', work);
  for (const [path, content] of Object.entries({ ...GIT_FILES, 'README.md': '# synthetic\n' })) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'seed');
  git(work, 'push', '-q', bare, 'main');
  return bare;
}

/**
 * A workspace whose volume holds `versions` (oldest first; the first is the
 * volume's creation commit and holds nothing), its git in a bare repository,
 * the flag `config_volume` on. `managed`: the repository is Kortix's.
 */
export async function workspace(versions: Array<Record<string, string | Uint8Array>>, opts: { managed?: boolean; repo?: boolean } = {}) {
  const label = `cvexp-${++labels}`;
  const bare = bareRepo(label);
  const { projectId, cv } = await workspaceWithVolume(fake, label, Object.fromEntries(versions.map((files, i) => [v(i), files])));
  await db
    .update(projects)
    .set({
      repoUrl: opts.repo === false ? '' : bare,
      metadata: {
        experimental: { config_volume: true },
        ...(opts.managed === false ? {} : { git: { managed: true, provider: 'generic', auth: { method: 'none' } } }),
      },
    })
    .where(eq(projects.projectId, projectId));
  return { projectId, bare, volumeId: cv.volume.name };
}

export interface Commit {
  sha: string;
  author: string;
  email: string;
  body: string;
}

/** The commits of `ref` newest first, `n` of them. */
export function log(bare: string, ref: string, n: number): Commit[] {
  return out(root, '--git-dir', bare, 'log', `-${n}`, '--format=%H%x1f%an%x1f%ae%x1f%B%x1e', ref)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, author, email, body] = record.split('\x1f');
      return { sha: sha!, author: author!, email: email!, body: body!.trim() };
    });
}
export const filesAt = (bare: string, ref: string) => out(root, '--git-dir', bare, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean).sort();
export const fileAt = (bare: string, ref: string, path: string) => git(root, '--git-dir', bare, 'cat-file', 'blob', `${ref}:${path}`);
export const tipOf = (bare: string, ref = 'main') => out(root, '--git-dir', bare, 'rev-parse', `refs/heads/${ref}`);
/** The Postgres head, moved as a save records it. */
export const setHead = (projectId: string, head: string) =>
  db.execute(sql`UPDATE kortix.config_volumes SET head_version_id = ${head} WHERE project_id = ${projectId}::uuid`);
/** The status row, its times as ISO strings: `toMatchObject` treats two Dates as equal whatever their time. */
export async function statusOf(projectId: string) {
  const [row] = await db.select().from(configGitExports).where(eq(configGitExports.projectId, projectId));
  return row ? { ...row, nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null, updatedAt: row.updatedAt.toISOString() } : undefined;
}

/** Volume: creation, then a version that adds a skill, one that edits the agent prompt, one that removes the skill. */
export const THREE = [
  {},
  { ...BASE, 'skills/notes/SKILL.md': '# Notes\n' },
  { ...BASE, 'agents/writer.md': 'You write well.\n', 'skills/notes/SKILL.md': '# Notes\n' },
  { ...BASE, 'agents/writer.md': 'You write well.\n' },
];
