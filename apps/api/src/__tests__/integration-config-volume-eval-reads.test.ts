/**
 * Integration test (real Postgres, Platinum faked at `fetch`): two eval paths
 * of a workspace served from its config volume read the volume and resolve no
 * git credential, as the eval reads #13661 moved. Config Volume Plan P3.7
 * follow-up 2.
 *
 * - A job start by a caller who may not make sandbox templates lists the
 *   workspace's templates (`assertTemplatesAllowed`): that list reads the
 *   environments of `kortix.yaml`, which the volume serves.
 * - The detail of a trial whose job has no commit (`commit_sha` null) reads
 *   the task at the default branch, which the volume serves.
 *
 * The git credential lookup fails in every case: a path that resolves it
 * before a volume read fails with that error instead of reading.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { evalJobs, evalTrials } = await import('@kortix/db');
const { db } = await import('../shared/db');
const gitAuth = await import('../projects/lib/git');
const { EvalForbiddenError, createJob, trialDetail } = await import('../projects/evals/service');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-eval-reads-');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-eval-reads');
  fx.install();
});
afterAll(() => fx.remove());

/** `run()` with the git credential lookup failing. */
async function withoutGitCredential<T>(run: () => Promise<T>): Promise<T> {
  const lookup = spyOn(gitAuth, 'withProjectGitAuth').mockRejectedValue(new Error('synthetic: the git credential lookup failed'));
  try {
    return await run();
  } finally {
    lookup.mockRestore();
  }
}

describe('eval paths of a workspace served from its config volume need no git credential', () => {
  test('a job start that must check the sandbox templates reads them from the volume: refused for the missing template, not for git', async () => {
    const w = await fx.workspace('on');
    // The task runs on its own image: a template the workspace does not have yet.
    (await fx.volumeFiles(w)).set('evals/volside-tasks/volside-task/task.toml', 'version = "1.0"\n\n[environment]\ndocker_image = "example.test/eval:1"\n');
    const requester = {
      userId: w.userId,
      idempotencyKey: null,
      startedBy: { principal_type: 'human' as const, auth_type: null, api_key_type: null, in_session: false, caller_session_id: null, may_create_templates: false },
    };
    const started = await withoutGitCredential(async () => createJob(await fx.rowOf(w), requester, { suite: 'volside-suite' }).catch((error: unknown) => error));
    expect(started).toBeInstanceOf(EvalForbiddenError);
    expect((started as Error).message).toContain('example.test/eval:1');
  });

  test('the detail of a trial whose job has no commit reads the task instruction from the volume', async () => {
    const w = await fx.workspace('on');
    const [job] = await db
      .insert(evalJobs)
      .values({ projectId: w.projectId, accountId: w.accountId, suite: 'volside-suite', jobName: 'synthetic-job', commitSha: null, config: {}, folder: '/Evals/synthetic-job' })
      .returning({ jobId: evalJobs.jobId });
    const [trial] = await db
      .insert(evalTrials)
      .values({ jobId: job!.jobId, projectId: w.projectId, trialName: 'volside-task__volside-agent__1', taskName: 'volside-task', taskRef: { kind: 'repo', path: 'evals/volside-tasks/volside-task' }, agent: 'volside-agent', attempt: 1 })
      .returning({ trialId: evalTrials.trialId });
    const detail = await withoutGitCredential(async () => trialDetail(await fx.rowOf(w), job!.jobId, trial!.trialId, true).catch((error: unknown) => error));
    // The volume's instruction.md, trimmed as every task instruction is (the git side holds "Synthetic gitside task.").
    expect((detail as { instruction?: unknown }).instruction).toBe('Synthetic volside task.');
  });
});
