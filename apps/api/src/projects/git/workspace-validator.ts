import { manifestCandidatePaths, parseManifestText } from '@kortix/manifest-schema';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { and, asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { treeJobs } from '../../config-releases/builder';
import { getProvider, isProviderName } from '../../platform/providers';
import { db } from '../../shared/db';
import { getRequestContext } from '../../lib/request-context';
import { ManifestWriteRefusedError } from '../manifest-io';
import { readManifestFromRepo } from './files';
import { ensureTreeContents, runGitBuffer } from './mirror';
import type { GitBackedProject } from './types';

const DEADLINE_MS = 30_000;
const MAX_BYTES = 32 * 1024 * 1024;
const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export interface ValidatorBox {
  exec(command: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** Runs outside the API process; the existing project's sandbox is the trust boundary. */
export async function runWorkspaceValidator(box: ValidatorBox, command: string, archive: Uint8Array, base: Uint8Array): Promise<void> {
  const dir = `/var/tmp/kortix-config-${randomUUID()}`;
  const exec = async (script: string) => {
    const result = await box.exec(['env', '-u', 'BASH_ENV', '-u', 'ENV', 'bash', '--noprofile', '--norc', '-c', script], DEADLINE_MS);
    if (result.exitCode !== 0) throw new Error((result.stderr || result.stdout || `Validator exited ${result.exitCode}`).slice(0, 4000));
    return result;
  };
  const unpack = async (bytes: Uint8Array, name: string) => {
    const tar = `${dir}/${name}.tar`;
    for (let offset = 0; offset < bytes.byteLength; offset += 48 * 1024) {
      const chunk = Buffer.from(bytes.subarray(offset, offset + 48 * 1024)).toString('base64');
      await exec(`printf %s ${q(chunk)} | base64 -d >> ${q(tar)}`);
    }
    await exec(`mkdir -- ${q(`${dir}/${name}`)} && tar -xf ${q(tar)} -C ${q(`${dir}/${name}`)}`);
  };
  try {
    await exec(`mkdir -m 700 -- ${q(dir)}`);
    await unpack(base, 'base');
    await unpack(archive, 'tree');
    await exec(`cd -- ${q(`${dir}/base`)} && timeout --kill-after=2s 20s env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=${q(dir)} KORTIX_CANDIDATE_ROOT=${q(`${dir}/tree`)} bash --noprofile --norc -c ${q(command)}`);
  } finally {
    await box.exec(['rm', '-rf', '--', dir], 5000).catch(() => undefined);
  }
}

export async function projectBox(projectId: string): Promise<ValidatorBox> {
  // Authentication populates this context before any route adapter runs.
  // No context (background callers) fails closed instead of borrowing a box.
  const caller = getRequestContext();
  if (!caller?.userId) throw new Error('Required workspace validator unavailable: no authenticated caller.');
  const [box] = await db.select({ provider: sessionSandboxes.provider, externalId: sessionSandboxes.externalId })
    .from(sessionSandboxes)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
    .where(and(
      eq(sessionSandboxes.projectId, projectId),
      eq(projectSessions.projectId, projectId),
      eq(sessionSandboxes.status, 'active'),
      eq(projectSessions.createdBy, caller.userId),
      caller.authType === 'pat' && caller.authSessionId ? eq(sessionSandboxes.sessionId, caller.authSessionId) : undefined,
    ))
    .orderBy(asc(sessionSandboxes.activeSince), asc(sessionSandboxes.sessionId)).limit(1);
  if (!box?.externalId || !isProviderName(box.provider)) throw new Error('Required workspace validator unavailable: no running project sandbox.');
  const externalId = box.externalId;
  const provider = getProvider(box.provider);
  const exec = provider.exec?.bind(provider);
  if (!exec) throw new Error('Required workspace validator unavailable: sandbox has no exec channel.');
  return { exec: (command, timeoutMs) => exec(externalId, command, { timeoutMs }) };
}

let resolveBox = projectBox;
/** Replace only the provider/DB boundary; validation and Git operations stay real. */
export function setValidatorBoxForTests(resolve: typeof projectBox | null): void {
  resolveBox = resolve ?? projectBox;
}

/** Read the policy from the parent, not from a candidate that can remove its own gate. */
export async function validateWorkspaceCommit(project: GitBackedProject, repoPath: string, parent: string | null, candidate: string): Promise<boolean> {
  if (!parent) return false;
  // git-only: validates a git commit against its git parent; a served workspace's config write is refused before (`assertConfigWriteAllowed`).
  const manifest = await readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), parent, { strictRef: true });
  if (!manifest) return false;
  const raw = parseManifestText(manifest.content);
  if (raw.config_validator === undefined) return false;
  try {
    if (typeof raw.config_validator !== 'string' || !raw.config_validator.trim()) throw new Error('config_validator must be a non-empty command.');
    // git-only: the candidate git commit this validation gates.
    const nextManifest = await readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), candidate, { strictRef: true });
    if (!nextManifest || parseManifestText(nextManifest.content).config_validator !== raw.config_validator) {
      throw new Error('Platform writes cannot change or remove config_validator.');
    }
    const box = await resolveBox(project.projectId);
    await ensureTreeContents(repoPath, candidate, { maxBytes: MAX_BYTES, timeoutMs: DEADLINE_MS });
    const tree = await runGitBuffer(['rev-parse', `${candidate}^{tree}`], repoPath, false);
    // Reuse the release archive builder: scratch attributes preserve every blob.
    const archive = await treeJobs.run(project.projectId, 'archive', { mirror: repoPath, treeId: tree.stdout.toString().trim(), limit: MAX_BYTES });
    await ensureTreeContents(repoPath, parent, { maxBytes: MAX_BYTES, timeoutMs: DEADLINE_MS });
    const baseTree = await runGitBuffer(['rev-parse', `${parent}^{tree}`], repoPath, false);
    const baseArchive = await treeJobs.run(project.projectId, 'archive', { mirror: repoPath, treeId: baseTree.stdout.toString().trim(), limit: MAX_BYTES });
    await runWorkspaceValidator(box, raw.config_validator, archive, baseArchive);
    // A command may load arbitrary repository dependencies. Inferring those
    // from shell text is unsafe: only existing manifest data is editable via
    // the platform; every other policy input needs the reviewed Git path.
    const dataPaths = new Set((manifest.imports?.files ?? [{ path: manifest.path }]).map(file => file.path));
    const nextPaths = nextManifest.imports?.files ?? [{ path: nextManifest.path }];
    const changed = await runGitBuffer(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', parent, candidate], repoPath, false);
    if (nextPaths.some(file => !dataPaths.has(file.path)) ||
        changed.stdout.toString().split('\0').some(path => path !== '' && !dataPaths.has(path))) {
      throw new Error('Workspace policy inputs require a reviewed Git change; platform writes may edit only existing manifest sources.');
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ManifestWriteRefusedError(`Workspace validator refused the change: ${message.slice(0, 4000)}`, [{ path: 'config_validator', message: message.slice(0, 4000), severity: 'error' }]);
  }
}
