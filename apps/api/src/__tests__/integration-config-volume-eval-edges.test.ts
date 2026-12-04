/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): two eval edges of a workspace served
 * from its config volume. Config Volume Plan P3.7 follow-up 3.
 *
 * - The eval runner reads a trial's task from the store that serves it. On
 *   the config volume it resolves no git credential, so a failed credential
 *   lookup does not stop the trial. With git serving, the lookup fails the
 *   trial as before.
 * - A path that Platinum's path rule refuses (`400`: here a name over 255
 *   bytes) is not on the config volume. `GET /evals` and `GET /evals/tasks`
 *   answer it as git answers a path it does not hold (a suite `error`,
 *   `422 eval_invalid`), never `500`. The request's `path`, or a suite's
 *   `config` or `tasks` path in `kortix.yaml`, names it.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Workspace } from './helpers/config-volume-readers';

const { readerFixtures, files } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { git } = await import('./helpers/config-volume-write-refusal');
const { EvalJobConfigSchema } = await import('@kortix/api-contract');
const { eq } = await import('drizzle-orm');
const { evalJobs, evalTrials } = await import('@kortix/db');
const { db } = await import('../shared/db');
const gitAuth = await import('../projects/lib/git');
const { runEvalRunnerTick } = await import('../projects/evals/runner');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-eval-edges-');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-eval-edges');
  fx.install();
});
afterAll(() => fx.remove());

const CREDENTIAL_FAILED = 'synthetic: the git credential lookup failed';

/** `run()` with the git credential lookup failing. */
async function withoutGitCredential<T>(run: () => Promise<T>): Promise<T> {
  const lookup = spyOn(gitAuth, 'withProjectGitAuth').mockRejectedValue(new Error(CREDENTIAL_FAILED));
  try {
    return await run();
  } finally {
    lookup.mockRestore();
  }
}

/** `files` as the config of `w`: the volume's version, or one more commit on its own repository. */
async function setConfig(w: Workspace, changed: Record<string, string>): Promise<void> {
  if (w.mode === 'on') {
    const volume = await fx.volumeFiles(w);
    for (const [path, content] of Object.entries(changed)) volume.set(path, content);
    return;
  }
  const work = mkdtempSync(join(fx.root, 'clone-'));
  git(fx.root, 'clone', '-q', w.bare, work);
  for (const [path, content] of Object.entries(changed)) writeFileSync(join(work, path), content);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'synthetic change');
  git(work, 'push', '-q', 'origin', 'main');
}

describe('the eval runner reads a trial task from the store that serves it', () => {
  /**
   * A job of `w` with no commit (it reads the default branch) and one trial
   * in `starting`, whose task runs on an image the workspace has no template
   * for. Whoever started the job may not make one.
   */
  async function startingTrial(w: Workspace): Promise<string> {
    const [job] = await db
      .insert(evalJobs)
      .values({
        projectId: w.projectId,
        accountId: w.accountId,
        suite: `${w.side}-suite`,
        jobName: `synthetic-${w.mode}`,
        commitSha: null,
        status: 'running',
        config: EvalJobConfigSchema.parse({ agents: [{ name: `${w.side}-agent` }] }) as unknown as Record<string, unknown>,
        folder: `/Evals/synthetic-${w.mode}`,
        createdBy: w.userId,
        startedBy: { principal_type: 'human', auth_type: null, api_key_type: null, in_session: false, caller_session_id: null, may_create_templates: false },
      })
      .returning({ jobId: evalJobs.jobId });
    const [trial] = await db
      .insert(evalTrials)
      .values({
        jobId: job!.jobId,
        projectId: w.projectId,
        trialName: `${w.side}-task__${w.side}-agent__1`,
        taskName: `${w.side}-task`,
        taskRef: { kind: 'repo', path: `evals/${w.side}-tasks/${w.side}-task` },
        agent: `${w.side}-agent`,
        attempt: 1,
        status: 'starting',
      })
      .returning({ trialId: evalTrials.trialId });
    return trial!.trialId;
  }

  /** The trial's status and its exception, after one runner tick with the git credential lookup failing. */
  async function tickWithoutGitCredential(trialId: string) {
    await withoutGitCredential(() => runEvalRunnerTick());
    const [row] = await db.select({ status: evalTrials.status, exception: evalTrials.exception }).from(evalTrials).where(eq(evalTrials.trialId, trialId));
    const exception = row!.exception as { exception_type?: string; exception_message?: string } | null;
    return { status: row!.status, type: exception?.exception_type ?? null, message: exception?.exception_message ?? null };
  }

  test('config volume on, the credential lookup fails: the trial reads its task from the volume and stops at the template check', async () => {
    const w = await fx.workspace('on', { ownRepo: true });
    await setConfig(w, { 'evals/volside-tasks/volside-task/task.toml': 'version = "1.0"\n\n[environment]\ndocker_image = "example.test/volside:1"\n' });
    const got = await tickWithoutGitCredential(await startingTrial(w));
    // The image comes from the volume's task.toml: the trial read its config, and no git credential stopped it.
    expect(got.status).toBe('errored');
    expect(got.type).toBe('SandboxBuildFailedError');
    expect(got.message).toContain('example.test/volside:1');
  });

  test('git serves, the credential lookup fails: the trial fails on the lookup, as before the config volume', async () => {
    const w = await fx.workspace('off', { ownRepo: true });
    await setConfig(w, { 'evals/gitside-tasks/gitside-task/task.toml': 'version = "1.0"\n\n[environment]\ndocker_image = "example.test/gitside:1"\n' });
    const got = await tickWithoutGitCredential(await startingTrial(w));
    expect(got).toEqual({ status: 'errored', type: 'RuntimeRequestError', message: CREDENTIAL_FAILED });
  });
});

describe('a path Platinum refuses reads as not there, as git answers it', () => {
  /** A name of 300 bytes: Platinum's path rule refuses a name over 255 bytes (`400 bad_request`). */
  const LONG = 'n'.repeat(300);
  /** The request, and every Platinum call it makes for the long name (`<route> <path>`, as `fake.calls` records it). */
  const REQUESTS: Array<[string, (w: Workspace) => string, string[]]> = [
    ['GET /evals: a suite whose config file has the long name', (w) => `/v1/projects/${w.projectId}/evals`, [`content /evals/${LONG}.yaml`]],
    ['GET /evals/tasks?path=<long name>', (w) => `/v1/projects/${w.projectId}/evals/tasks?path=${LONG}`, [`list /${LONG}`, `content /${LONG}/README.md`]],
    ['GET /evals/tasks?path=evals/<long name>', (w) => `/v1/projects/${w.projectId}/evals/tasks?path=evals/${LONG}`, [`list /evals/${LONG}`, `content /evals/${LONG}/README.md`]],
    ["GET /evals/tasks?suite=: the suite's tasks path has the long name", (w) => `/v1/projects/${w.projectId}/evals/tasks?suite=long-tasks`, [`list /evals/${LONG}`, `content /evals/${LONG}/README.md`]],
    ["GET /evals/tasks?suite=: the suite's config file has the long name", (w) => `/v1/projects/${w.projectId}/evals/tasks?suite=long-config`, [`content /evals/${LONG}.yaml`]],
  ];

  /** A workspace whose kortix.yaml declares the two suites with a long path. */
  async function workspace(mode: 'on' | 'off'): Promise<Workspace> {
    const w = await fx.workspace(mode, { ownRepo: true });
    const yaml = files(w.side)['kortix.yaml']!.replace('evals:\n', `evals:\n  long-config:\n    config: evals/${LONG}.yaml\n  long-tasks:\n    tasks: evals/${LONG}\n`);
    await setConfig(w, { 'kortix.yaml': yaml });
    return w;
  }

  /** The status, the error code and the message of an answer, with the version it names and the long name cut out. */
  async function answerOf(w: Workspace, path: string) {
    const got = await fx.request(w, 'GET', path);
    const body = JSON.parse(got.text) as { error?: string; message?: string; suites?: Array<{ name: string; error: string | null }> };
    const clean = (text: string | null | undefined) => (text ?? null)?.replaceAll(LONG, '<long>').replace(/ at [^ .]+\./g, ' at <version>.') ?? null;
    if (body.suites) return { status: got.status, suite: clean(body.suites.find((suite) => suite.name === 'long-config')?.error) };
    return { status: got.status, error: body.error ?? null, message: clean(body.message) };
  }

  for (const [name, path, longCalls] of REQUESTS) {
    test(`${name}: the config volume answers as git does, never 500`, async () => {
      const volume = await workspace('on');
      const gitServed = await workspace('off');
      const calls = fake.calls.length;
      const fromVolume = await answerOf(volume, path(volume));
      // Platinum was asked for exactly this long path, and its path rule refused it (`400 bad_request`).
      expect(fake.calls.slice(calls).filter((call) => call.includes(LONG)).sort()).toEqual([...longCalls].sort());
      expect(fromVolume.status).not.toBe(500);
      expect(fromVolume).toEqual(await answerOf(gitServed, path(gitServed)));
    });
  }
});
