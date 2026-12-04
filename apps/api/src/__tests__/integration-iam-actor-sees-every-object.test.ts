/**
 * Integration test (real local DB): `actorSeesEveryObject` answers true for
 * exactly the callers `filterAccessibleObjects` passes every object to,
 * whatever the grants. The agent and skill scope of the file routes returns
 * early for such a caller, so the two must not drift: each case checks both.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projects, serviceAccounts } from '@kortix/db';
import { db } from '../shared/db';
import { actorSeesEveryObject, filterAccessibleObjects, upsertResourceGrant } from '../iam';
import { actorForServiceAccount, actorForUser, type Actor } from '../iam/actor';
import { insertIntoView } from './helpers/compat-views';
import { runWithContext } from '../lib/request-context';
import { setImpersonationContext } from '../shared/impersonation';

const ACCOUNT = crypto.randomUUID();
const OTHER_ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const SERVICE = crypto.randomUUID();
const OPERATOR = crypto.randomUUID();
const GRANTED = 'granted-bot';
const AGENTS = [GRANTED, 'open-bot'];

async function seedMember(role: 'owner' | 'admin' | 'member', opts: { superAdmin?: boolean } = {}) {
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, {
    userId,
    accountId: ACCOUNT,
    accountRole: role,
    ...(opts.superAdmin ? { isSuperAdmin: true } : {}),
  });
  return userId;
}

/** The predicate, and whether `filterAccessibleObjects` passes every agent. */
async function verdicts(actor: Actor): Promise<{ seesEvery: boolean; filterPassesAll: boolean }> {
  const [seesEvery, passed] = await Promise.all([
    actorSeesEveryObject(actor),
    filterAccessibleObjects(actor, PROJECT, 'agent', AGENTS),
  ]);
  return { seesEvery, filterPassesAll: passed.length === AGENTS.length };
}

/** The same, inside a request where a platform operator acts as `target`. */
function actingAs<T>(target: string, run: () => Promise<T>): Promise<T> {
  return runWithContext('GET', '/v1/projects', () => {
    setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: target, impersonatorUserId: OPERATOR });
    return run();
  });
}

let grantee = '';

beforeAll(async () => {
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'sees-every-object-test' },
    { accountId: OTHER_ACCOUNT, name: 'sees-every-object-other' },
  ]);
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'p', repoUrl: 'https://example.com/p.git' });
  await db.insert(serviceAccounts).values({
    serviceAccountId: SERVICE,
    accountId: ACCOUNT,
    name: 'sees-every-object-sa',
    secretHash: 'x',
    publicPrefix: `ksa_${SERVICE.slice(0, 8)}`,
  });
  // One grant scopes GRANTED: a project member who does not hold it is scoped out.
  grantee = await seedMember('member');
  await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: grantee, projectRole: 'member' });
  await upsertResourceGrant({
    accountId: ACCOUNT, projectId: PROJECT, resourceType: 'agent', resourceId: GRANTED,
    principalType: 'member', principalId: grantee, grantedBy: grantee,
  });
});

afterAll(async () => {
  await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, SERVICE));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, OTHER_ACCOUNT));
});

const EVERY = { seesEvery: true, filterPassesAll: true };
const SCOPED = { seesEvery: false, filterPassesAll: false };

describe('actorSeesEveryObject', () => {
  test('an account owner and an account admin see every object', async () => {
    expect(await verdicts(actorForUser(await seedMember('owner'), ACCOUNT))).toEqual(EVERY);
    expect(await verdicts(actorForUser(await seedMember('admin'), ACCOUNT))).toEqual(EVERY);
  });

  test('a super admin sees every object, with only the member role', async () => {
    expect(await verdicts(actorForUser(await seedMember('member', { superAdmin: true }), ACCOUNT))).toEqual(EVERY);
  });

  test('a principal that is not an account member sees every object: a service account and an activated agent session', async () => {
    expect(await verdicts(actorForServiceAccount(SERVICE, ACCOUNT))).toEqual(EVERY);
    const agentSession: Actor = {
      userId: crypto.randomUUID(),
      accountId: ACCOUNT,
      credential: {
        kind: 'agent_session',
        tokenId: crypto.randomUUID(),
        projectId: PROJECT,
        sessionId: crypto.randomUUID(),
        agentGrant: null,
        serviceAccountId: SERVICE,
        activated: true,
      },
      ctx: {},
    };
    expect(await verdicts(agentSession)).toEqual(EVERY);
  });

  test('a platform operator acting as the account sees every object; acting as another account, none', async () => {
    expect(await actingAs(ACCOUNT, () => verdicts(actorForUser(OPERATOR, ACCOUNT)))).toEqual(EVERY);
    expect(await actingAs(OTHER_ACCOUNT, () => verdicts(actorForUser(OPERATOR, ACCOUNT)))).toEqual(SCOPED);
  });

  test('a project member goes on to the object grants, with or without the grant', async () => {
    const outsider = await seedMember('member');
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: outsider, projectRole: 'member' });
    expect(await verdicts(actorForUser(outsider, ACCOUNT))).toEqual(SCOPED);
    // The grantee passes the granted agent by its grant, not by the gate.
    expect(await actorSeesEveryObject(actorForUser(grantee, ACCOUNT))).toBe(false);
    expect(await filterAccessibleObjects(actorForUser(grantee, ACCOUNT), PROJECT, 'agent', [GRANTED])).toEqual([GRANTED]);
  });

  test('a person outside the account sees nothing', async () => {
    expect(await verdicts(actorForUser(crypto.randomUUID(), ACCOUNT))).toEqual(SCOPED);
  });
});
