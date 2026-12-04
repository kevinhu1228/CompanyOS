import { afterEach, expect, mock, test } from 'bun:test';

// A refreshed OAuth credential is stored by the resolver. A bind that fails
// must not roll that write back, so the resolver runs outside the bind's transaction.
let inTransaction = false;
const resolvedInTransaction: boolean[] = [];
let connectionLive = true;
let sourceLifecycle: 'active' | 'closing' = 'active';
afterEach(() => {
  connectionLive = true;
  sourceLifecycle = 'active';
});
const query = { from: () => query, where: () => query, for: async () => (connectionLive ? [{ id: 'synthetic-connection' }] : []) };
mock.module('../shared/db', () => ({
  db: { select: () => query },
  withDbTransaction: async <T>(run: () => Promise<T>) => {
    inTransaction = true;
    try { return await run(); } finally { inTransaction = false; }
  },
}));
mock.module('../workspaces/resolve', () => ({
  resolveCanonicalWorkspace: async () => ({ accountId: 'source-account', projectId: 'source-project', lifecycle: sourceLifecycle }),
}));
mock.module('./lib/user-identity', () => ({ getAccountMembership: async () => ({ accountRole: 'owner' }) }));
mock.module('../iam/read-models', () => ({ accountRoleFor: async () => 'owner' }));
const realHosting = await import('./git-hosting');
mock.module('./git-hosting', () => ({ ...realHosting,
  resolveGitHostingCredential: async () => { resolvedInTransaction.push(inTransaction); return 'synthetic-token'; },
}));
const { prepareOwnGit } = await import('./own-host-provision');

async function prepared() {
  const out = await prepareOwnGit({ source_workspace_id: '00000000-0000-4000-8000-000000000001', provider: 'gitlab',
    connection_id: 'synthetic-connection', create: { name: 'example' } }, 'user', async () => true);
  if (!('ownGit' in out)) throw new Error('expected a prepared own Git source');
  return out.ownGit;
}

test('bind resolves the credential outside its transaction, so a failed write keeps a refreshed token', async () => {
  const ownGit = await prepared();
  resolvedInTransaction.length = 0;
  await expect(ownGit.bind(async () => { throw new Error('write failed'); })).rejects.toThrow('write failed');
  expect(resolvedInTransaction).toEqual([false]);
});

test('bind refuses a connection that was disconnected after the credential was resolved', async () => {
  const ownGit = await prepared();
  connectionLive = false;
  let wrote = false;
  await expect(ownGit.bind(async () => { wrote = true; })).rejects.toThrow('Git hosting connection not found');
  expect(wrote).toBe(false);
  connectionLive = true;
});

test('prepare refuses a source workspace that is being deleted', async () => {
  sourceLifecycle = 'closing';
  const out = await prepareOwnGit({ source_workspace_id: '00000000-0000-4000-8000-000000000001', provider: 'gitlab',
    connection_id: 'synthetic-connection', create: { name: 'example' } }, 'user', async () => true);
  sourceLifecycle = 'active';
  expect('result' in out && out.result.status).toBe(409);
});

test('bind refuses a source workspace whose deletion started after prepare', async () => {
  const ownGit = await prepared();
  sourceLifecycle = 'closing';
  let wrote = false;
  await expect(ownGit.bind(async () => { wrote = true; })).rejects.toThrow('being deleted');
  expect(wrote).toBe(false);
  sourceLifecycle = 'active';
});
