import { env as processEnv } from 'node:process';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { UpstreamGit } from '../git-backends/types';

const exec = promisify(execFile);

export class GitMigrationCopyError extends Error {}

/** Strict public SaaS URLs only: no userinfo, redirects to private hosts or custom ports. */
export function canonicalMigrationUrl(provider: string, value: string): string {
  const hosts: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };
  let url: URL;
  try { url = new URL(value); } catch { throw new GitMigrationCopyError('Invalid destination repository URL'); }
  const path = url.pathname.replace(/\.git\/?$/, '').replace(/\/$/, '');
  if (url.protocol !== 'https:' || url.hostname !== hosts[provider] || url.port || url.username || url.password || url.search || url.hash ||
      !/^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
    throw new GitMigrationCopyError('Use a public provider HTTPS repository URL without credentials');
  }
  return `https://${url.hostname}${path}.git`;
}

/** Copy every advertised ref: create absent refs, fast-forward earlier copies under a lease. Never rewrite or delete. */
export async function copyMigrationRefs(source: UpstreamGit, destination: UpstreamGit, sourceProvider?: string): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), 'kortix-migrate-'));
  // Entire transfer, not each subprocess, fits the route's 95 s deadline with
  // time left for the cutover (middleware/request-deadline.ts, GIT_MIGRATE).
  // ponytail: synchronous 70 s transfer, a background job if large repositories time out.
  const deadline = performance.now() + 70_000;
  const run = async (args: string[], remote?: UpstreamGit) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new GitMigrationCopyError('Git migration timed out; source retained, retry');
    const env = { PATH: processEnv.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '6', GIT_CONFIG_KEY_0: 'http.followRedirects', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/dev/null',
      GIT_CONFIG_KEY_3: 'http.proxy', GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'protocol.allow', GIT_CONFIG_VALUE_4: 'never',
      GIT_CONFIG_KEY_5: 'protocol.https.allow', GIT_CONFIG_VALUE_5: 'always' };
    // Bare local transports are used by the hermetic contract checks.
    if (!source.url.startsWith('https://') && !destination.url.startsWith('https://')) {
      Object.assign(env, { GIT_CONFIG_KEY_6: 'protocol.file.allow', GIT_CONFIG_VALUE_6: 'always' });
      env.GIT_CONFIG_COUNT = '7';
    }
    if (remote) {
      let i = Number(env.GIT_CONFIG_COUNT);
      for (const [key, value] of Object.entries(remote.headers)) {
        Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: `http.${remote.url}.extraHeader`, [`GIT_CONFIG_VALUE_${i}`]: `${key}: ${value}` });
        i++;
      }
      env.GIT_CONFIG_COUNT = String(i);
    }
    try {
      return (await exec('git', args, { cwd: dir, env, timeout: remaining, maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch {
      // Neither the subprocess message nor stderr is safe: both can echo credentials.
      throw new GitMigrationCopyError('Git migration transfer failed; verify repository access and retry');
    }
  };
  const refs = (text: string) => new Map(text.trim().split('\n').filter(Boolean).map(line => {
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref || !/^[a-f0-9]{40,64}$/.test(sha) || !ref.startsWith('refs/')) throw new GitMigrationCopyError('Invalid remote ref advertisement');
    return [ref, sha];
  }));
  try {
    await run(['init', '--bare', '.']);
    await run(['fetch', '--no-tags', source.url, '+refs/*:refs/*'], source);
    const userRefs = (values: Map<string, string>) => {
      // GitHub owns refs/pull/* and rejects their creation on destinations.
      // Preserve every user ref (including custom namespaces); retain the
      // managed source as the archive of provider-owned pull-request refs.
      if (sourceProvider === 'github') for (const ref of values.keys()) {
        if (ref.startsWith('refs/pull/')) values.delete(ref);
      }
      return values;
    };
    const sourceRefs = userRefs(refs(await run(['for-each-ref', '--format=%(objectname) %(refname)'])));
    if (!sourceRefs.size) throw new GitMigrationCopyError('Managed repository has no refs to migrate');
    const before = refs(await run(['ls-remote', '--refs', destination.url], destination));
    // A retry after a failed cutover finds earlier copies; the still-canonical source may
    // have advanced since. Fast-forward those (never a tag), refuse anything else.
    // An ancestor check that fails for lack of the object is a refusal; one that ran out of time is a timeout.
    const isAncestor = (from: string, to: string) => run(['merge-base', '--is-ancestor', from, to]).then(() => true, (error: unknown) => {
      if (performance.now() >= deadline) throw error;
      return false;
    });
    const leases = new Map<string, string>();
    for (const [ref, sha] of before) {
      const want = sourceRefs.get(ref);
      if (want === sha) continue;
      if (!want || ref.startsWith('refs/tags/') || !(await isAncestor(sha, want))) {
        throw new GitMigrationCopyError('Destination contains unrelated refs; choose an empty repository');
      }
      leases.set(ref, sha);
    }
    for (const ref of sourceRefs.keys()) if (!before.has(ref)) leases.set(ref, '');
    if (leases.size) {
      // Atomic leases (create-only, or exactly the observed ancestor) also reject a concurrent destination writer.
      await run(['push', '--atomic', ...[...leases].map(([ref, sha]) => `--force-with-lease=${ref}:${sha}`), destination.url,
        ...[...leases.keys()].map(ref => `${ref}:${ref}`)], destination);
    }
    const after = refs(await run(['ls-remote', '--refs', destination.url], destination));
    const sourceAfter = userRefs(refs(await run(['ls-remote', '--refs', source.url], source)));
    if (after.size !== sourceRefs.size || sourceAfter.size !== sourceRefs.size ||
        [...sourceRefs].some(([ref, sha]) => after.get(ref) !== sha || sourceAfter.get(ref) !== sha)) {
      throw new GitMigrationCopyError('Repository refs changed during migration; source retained, retry');
    }
    return sourceRefs.size;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
