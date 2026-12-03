/**
 * Work that must not run inside a DB transaction, but must finish before the
 * request that caused it answers.
 *
 * A SCIM write runs in one transaction that holds the directory lock
 * (scim/app.ts, iam/directory-transaction.ts). Bringing a box's Files in line
 * after an access change calls the sandbox provider: inside that transaction
 * it would hold the lock and the rows it wrote over the provider calls, read
 * a level a concurrent request may have cached before the commit, and keep a
 * detach that a rollback undoes in the database only. So it runs after the
 * commit, and the SCIM answer still waits for it.
 *
 * `waitForAfterCommitWork(action)` runs `action`, then waits for the work that
 * `runAfterCommit` started after a commit inside it. A rollback starts none:
 * `afterDbCommit` (shared/db-context.ts) runs its queue only after a commit.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
// A namespace import with an optional call: unit tests that mock `./db`
// without `afterDbCommit` still load this module (as iam/cache-invalidation.ts).
import * as database from './db';

const startedAfterCommit = new AsyncLocalStorage<Array<Promise<void>>>();

/** Runs `action`, then waits for the work `runAfterCommit` started after a commit inside it. The first failure of that work is thrown. */
export async function waitForAfterCommitWork<T>(action: () => Promise<T>): Promise<T> {
  const started: Array<Promise<void>> = [];
  const result = await startedAfterCommit.run(started, action);
  const failed = (await Promise.allSettled(started)).find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failed) throw failed.reason;
  return result;
}

/**
 * Inside a transaction under `waitForAfterCommitWork`: starts `work` once the
 * transaction commits, never before and never after a rollback, and that call
 * waits for it. Anywhere else (no transaction, or a transaction nobody waits
 * on after its commit): runs `work` now.
 */
export async function runAfterCommit(work: () => Promise<void>): Promise<void> {
  const started = startedAfterCommit.getStore();
  if (started && database.afterDbCommit?.(() => started.push(Promise.resolve().then(work)))) return;
  await work();
}
