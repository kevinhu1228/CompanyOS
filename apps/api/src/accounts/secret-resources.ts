import { createRoute, z } from '@hono/zod-openapi';
import { SecretValueStatusSchema } from '@kortix/api-contract';
import { accountSecretGrants, accountSecretResources, sessionProviderSecretPools } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { auth, errors, json } from '../openapi';
import { db } from '../shared/db';
import { accountMemberRow } from '../iam/membership-read';
import { clearAccountSecretCooldown, encryptAccountSecret, memberMayReadProject, probeAccountSecret, secretReachesOthers, secretUsableInProject, setAccountSecretControls } from '../secrets/account-resource';
import { ACCOUNT_ACTIONS, actorOf, authorize, PROJECT_ACTIONS } from '../iam';
import { hasAccountSessionOversight } from '../iam/session-oversight';
import { callerKortixSessionId } from '../middleware/caller-session';
import { personRequestUserId } from '../middleware/actor';
import { analyticsSource } from '../middleware/analytics-source';
import { captureProductEvent } from '../shared/product-analytics';
import { analyticsProviderId, resolveCatalogUpstream } from '../llm-gateway/models/provider-registry';
import { type KeyVerification, verifyAndRecordAccountKey } from '../llm-gateway/provider-verify';
import { customProviderSecretName, readCustomProviders } from '../llm-gateway/custom-providers';
import { isAwsRegion } from '../llm-gateway/resolution/aws-region';
import { seedProjectDefaultModelOnConnect } from '../llm-gateway/models/seed-default';
import { BEDROCK_PROVIDER_ID, BEDROCK_REGION_NAME } from '../secrets/llm-credential-names';
import { SUBSCRIPTION_PROVIDERS, SubscriptionAccountSchema, SubscriptionUsageSchema, refreshSubscriptionUsage, storedSubscriptionUsage, subscriptionAccount } from '../llm-gateway/subscription-usage';
import { AccountIdParam, accountsRouter, getMembership } from './core/app';
import { readJsonObject } from '../shared/http-body';
import { projectInAccount } from '../secrets/project-account';
import { listLegacySubscriptionConnections, refreshLegacySubscriptionUsage } from '../llm-gateway/legacy-subscription-usage';
import { accountIdParam } from '../shared/route-params';
import { PATH_WORKSPACE_ID_VAR, isCanonicalWorkspacePath } from '../middleware/workspace-account';
import { projectsView } from '../workspaces/rows';
import { workspaceFactsOf } from '../iam/workspace-facts';

const KeyVerificationSchema = z.object({
  status: z.enum(['verified', 'invalid', 'unknown']),
  message: z.string(),
  checked_at: z.string(),
});
const SecretIdParam = AccountIdParam.extend({ secretId: z.string().uuid() });
const GrantParam = SecretIdParam.extend({ userId: z.string().uuid() });
const View = z.object({
  secret_id: z.string(), account_id: z.string(), project_id: z.string().nullable(),
  access_mode: z.enum(['project', 'members']), label: z.string(), provider_id: z.string().nullable(),
  name: z.string(), consumer: z.string(), strategy: z.string(), active: z.boolean(),
  cooldown_until: z.string().nullable(),
  /** When the stored login first stopped working; null while it works. */
  needs_reauth_at: z.string().nullable(),
  /** A subscription login's last seen plan usage (5-hour and weekly windows); null for keys and before first use. */
  usage: SubscriptionUsageSchema.nullable(),
  /** Who a ChatGPT or Claude login signs in as (email, plan); null for keys and when the provider does not say. */
  provider_account: SubscriptionAccountSchema.nullable(),
  created_by: z.string(), created_at: z.string(), updated_at: z.string(),
  granted_user_ids: z.array(z.string()), can_use: z.boolean(),
  /** Can the server decrypt the stored value? Never carries the value. */
  status: SecretValueStatusSchema,
  /** The last check of a provider API key against its provider (on save, on
   *  rotate, or on request); null for a key never checked. A Claude login:
   *  `invalid` with Anthropic's words while Anthropic forbids it (403), else null. */
  verification: KeyVerificationSchema.nullable(),
  /** When a person paused it; null while it serves. The gateway skips a paused account. */
  paused_at: z.string().nullable(),
  paused_by: z.string().nullable(),
  /** A subscription login stops serving while a plan window is at or above this share; null: no limit. */
  usage_limit_percent: z.number().int().nullable(),
});
const Controls = z.object({
  paused: z.boolean().optional(),
  usage_limit_percent: z.number().int().min(1).max(99).nullable().optional(),
}).strict().refine((body) => body.paused !== undefined || body.usage_limit_percent !== undefined, {
  message: 'Set paused, usage_limit_percent, or both',
});
const Create = z.object({
  project_id: z.string().uuid().optional(),
  access_mode: z.enum(['project', 'members']).optional(),
  user_ids: z.array(z.string().uuid()).max(200).optional(),
  label: z.string().trim().min(1).max(100),
  provider_id: z.string().trim().min(1).max(100),
  name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  value: z.string().min(1).max(65536),
  consumer: z.literal('llm_gateway'),
  strategy: z.literal('broker'),
}).strict();

async function loadSecret(accountId: string, secretId: string) {
  const [row] = await db.select().from(accountSecretResources)
    .where(and(eq(accountSecretResources.accountId, accountId), eq(accountSecretResources.secretId, secretId))).limit(1);
  return row ?? null;
}
/**
 * A person's own ChatGPT or Claude login: a subscription login kept to chosen
 * people (`members`), not shared with the whole workspace. Who it signs in as,
 * its plan and its usage are its creator's. Only they change it, and a manager
 * sees it only when it was shared with them. The account's owner can open it
 * to admins with session oversight (Security, `hasAccountSessionOversight`).
 * A login whose creator left the account, or can no longer read its
 * workspace, is nobody's: managers may see and remove it.
 */
async function personalLoginClosedTo(c: Context<AppEnv>, row: ResourceRow): Promise<boolean> {
  const userId = c.get('userId');
  if (!SUBSCRIPTION_PROVIDERS.has(row.providerId ?? '') || row.accessMode !== 'members') return false;
  if (row.createdBy === userId) return false;
  if (!(await getMembership(row.createdBy, row.accountId))) return false;
  if (row.projectId && !(await memberMayReadProject(row.accountId, row.projectId, row.createdBy))) return false;
  // Oversight is a person's power: a session-bound credential never holds it.
  if (callerKortixSessionId(c) !== null) return true;
  return !(await hasAccountSessionOversight(userId, row.accountId));
}

/**
 * A ChatGPT or Claude login spends its creator's own plan. Oversight lets an
 * admin see and manage one (pause, revoke, remove), never use or share it:
 * only its creator gives anyone use of it, so no grant outlives the setting.
 */
const LOGIN_SHARE_CREATOR_ONLY = {
  error: 'Only the person who connected this login can share it.',
  code: 'login_share_creator_only',
} as const;

const PERSONAL_LOGIN = {
  error: "This is another person's own login. Only they can change it. A workspace owner can let admins manage people's logins in Security.",
  code: 'personal_login',
} as const;

/**
 * May the caller manage this resource? Its creator may while they are in the
 * account and, for a workspace's resource, may still read that workspace (this
 * request's MFA level counts); a workspace resource that serves others needs
 * `project.secret.write` too, as sharing it does. Anyone else needs
 * account.write, and for someone else's own login, session oversight too.
 */
async function manageVerdict(c: Context<AppEnv>, accountId: string, row: ResourceRow): Promise<'ok' | 'forbidden' | 'personal'> {
  const userId = c.get('userId');
  if (row.createdBy === userId) {
    if (!(await getMembership(userId, accountId))) return 'forbidden';
    if (!row.projectId) return 'ok';
    const mayRead = await memberMayReadProject(accountId, row.projectId, userId, { mfaAal: c.get('mfaAal') });
    if (mayRead && !(await secretReachesOthers(row))) return 'ok';
    if (mayRead && (await authorize(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: row.projectId })).allowed) return 'ok';
    // A creator who lost the workspace, or the standing to change what others use, keeps only what account.write gives them.
  }
  if (await personalLoginClosedTo(c, row)) return 'personal';
  return (await mayWriteAccount(c, accountId)) ? 'ok' : 'forbidden';
}
/** A manager reads a resource's metadata without a grant, but not someone else's own login. */
async function managerReads(c: Context<AppEnv>, accountId: string, row: ResourceRow): Promise<boolean> {
  return !(await personalLoginClosedTo(c, row)) && (await mayWriteAccount(c, accountId));
}
async function mayWriteAccount(c: Context<AppEnv>, accountId: string) {
  return (await authorize(await actorOf(c, accountId), ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed;
}
type ResourceRow = typeof accountSecretResources.$inferSelect;

/** `row` with a check that just ran, as its stored columns now read. */
function withVerification(row: ResourceRow, verification: KeyVerification | null): ResourceRow {
  return verification
    ? { ...row, verifyStatus: verification.status, verifyMessage: verification.message, verifiedAt: verification.checkedAt }
    : row;
}

async function view(row: ResourceRow, actorId: string, projectId?: string) {
  const grants = await db.select({ userId: accountSecretGrants.userId }).from(accountSecretGrants)
    .where(and(eq(accountSecretGrants.accountId, row.accountId), eq(accountSecretGrants.secretId, row.secretId)));
  return {
    secret_id: row.secretId, account_id: row.accountId, project_id: row.projectId,
    access_mode: row.accessMode as 'project' | 'members', label: row.label, provider_id: row.providerId,
    name: row.name, consumer: row.consumer, strategy: row.strategy, active: row.active,
    cooldown_until: row.cooldownUntil?.toISOString() ?? null,
    needs_reauth_at: row.needsReauthAt?.toISOString() ?? null,
    usage: storedSubscriptionUsage(row.usage),
    provider_account: subscriptionAccount(row),
    created_by: row.createdBy, created_at: row.createdAt.toISOString(), updated_at: row.updatedAt.toISOString(),
    granted_user_ids: grants.map((grant) => grant.userId),
    status: probeAccountSecret(row.accountId, row.valueEnc),
    verification: row.verifyStatus && row.verifiedAt
      ? {
          status: row.verifyStatus as 'verified' | 'invalid' | 'unknown',
          message: row.verifyMessage ?? '',
          checked_at: row.verifiedAt.toISOString(),
        }
      : null,
    paused_at: row.pausedAt?.toISOString() ?? null,
    paused_by: row.pausedBy ?? null,
    usage_limit_percent: row.usageLimitPercent ?? null,
    can_use: (projectId ?? row.projectId)
      ? secretUsableInProject(row, (projectId ?? row.projectId)!, grants.some((grant) => grant.userId === actorId)) &&
        await memberMayReadProject(row.accountId, (projectId ?? row.projectId)!, actorId)
      : grants.some((grant) => grant.userId === actorId),
  };
}

/**
 * The project these routes scope to. On a canonical path
 * (`/v1/workspaces/:workspaceId/…`) the workspace IS the project, so an
 * omitted `project_id` means the path workspace. On a legacy path an omitted
 * `project_id` keeps its old meaning (account-wide rows only).
 */
async function scopedProjectId(c: Context, queried: string | undefined): Promise<string | undefined> {
  if (queried) return queried;
  if (isCanonicalWorkspacePath(c.req.path)) {
    const pathWorkspace = c.get(PATH_WORKSPACE_ID_VAR as never) as string | undefined;
    return pathWorkspace || undefined;
  }
  // The legacy spelling (`/v1/accounts/:id/…`): a 1:1 account has one
  // workspace, so it needs no project_id. A split_pending legacy account
  // still must name one.
  return (await workspaceFactsOf(accountIdParam(c))).soleProjectId ?? undefined;
}

export function registerSecretResourceRoutes() {
  const SubscriptionQuery = z.object({
    project_id: z.string().uuid().optional().openapi({
      description: 'The workspace (project) to scope to. Defaults to the path workspace on `/v1/workspaces/…` and to the account\'s one workspace on `/v1/accounts/…`; required there only for a legacy account with several.',
    }),
  });
  accountsRouter.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/subscription-connections', tags: ['secrets'],
    summary: 'List subscription logins, including existing legacy connections', ...auth,
    request: { params: AccountIdParam, query: SubscriptionQuery },
    responses: { 200: json(z.object({ subscriptions: z.array(View.extend({ storage: z.enum(['account_resource', 'project']) })) }), 'Connected subscriptions'), ...errors(400, 403) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const projectId = await scopedProjectId(c, c.req.valid('query').project_id);
    if (!projectId) return c.json({ error: 'project_id is required' }, 400);
    const userId = c.get('userId');
    if (!(await getMembership(userId, accountId)) || !(await projectInAccount(accountId, projectId)) || !(await memberMayReadProject(accountId, projectId, userId, { mfaAal: c.get('mfaAal') }))) return c.json({ error: 'Forbidden' }, 403);
    const rows = await db.select().from(accountSecretResources).where(and(
      eq(accountSecretResources.accountId, accountId),
      sql`(${accountSecretResources.projectId} is null or ${accountSecretResources.projectId} = ${projectId})`,
      sql`${accountSecretResources.providerId} in ('codex', 'claude-agent')`,
    ));
    const subscriptions = (await Promise.all(rows.map((row) => view(row, userId, projectId))))
      .filter((row) => row.can_use).map((row) => ({ ...row, storage: 'account_resource' as const }));
    const legacy = await listLegacySubscriptionConnections({ accountId, projectId, userId });
    return c.json({ subscriptions: [...subscriptions, ...legacy] });
  });

  accountsRouter.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/subscription-connections/{secretId}/usage', tags: ['secrets'],
    summary: 'Read usage from an existing subscription without reconnecting', ...auth,
    request: { params: SecretIdParam, query: SubscriptionQuery.extend({ storage: z.enum(['account_resource', 'project']) }) },
    responses: { 200: json(z.object({ usage: SubscriptionUsageSchema.nullable(), provider_account: SubscriptionAccountSchema.nullable() }), 'Subscription usage'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { secretId } = c.req.valid('param');
    const accountId = accountIdParam(c);
    const { storage } = c.req.valid('query');
    const projectId = await scopedProjectId(c, c.req.valid('query').project_id);
    if (!projectId) return c.json({ error: 'project_id is required' }, 400);
    const userId = c.get('userId');
    if (!(await getMembership(userId, accountId)) || !(await projectInAccount(accountId, projectId)) || !(await memberMayReadProject(accountId, projectId, userId, { mfaAal: c.get('mfaAal') }))) return c.json({ error: 'Forbidden' }, 403);
    if (storage !== 'account_resource') {
      const result = await refreshLegacySubscriptionUsage({ accountId, projectId, userId, secretId, storage });
      return result ? c.json(result, 200) : c.json({ error: 'Not found' }, 404);
    }
    const row = await loadSecret(accountId, secretId);
    if (!row || !row.providerId || !SUBSCRIPTION_PROVIDERS.has(row.providerId)) return c.json({ error: 'Not found' }, 404);
    // Usage is management metadata, not permission to spend the login's credentials.
    // Match secret-resources usage: account managers may refresh every login they list.
    if (!(await view(row, userId, projectId)).can_use && !(await managerReads(c, accountId, row))) return c.json({ error: 'Forbidden' }, 403);
    const usage = await refreshSubscriptionUsage(row);
    const current = await loadSecret(accountId, secretId);
    return c.json({ usage, provider_account: current ? subscriptionAccount(current) : null }, 200);
  });

  accountsRouter.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/secret-resources', tags: ['secrets'],
    summary: 'List account secret resources granted to the caller', ...auth,
    description: 'A member lists the resources they may use. A manager (`account.write`) lists every resource too, but not another person\'s own ChatGPT or Claude login that was not shared with them, unless the account\'s owner turned on session oversight (Security).',
    request: { params: AccountIdParam },
    responses: { 200: json(z.object({ secrets: z.array(View) }), 'Granted secret resources'), ...errors(403) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const membership = await getMembership(userId, accountId);
    if (!membership) return c.json({ error: 'Forbidden' }, 403);
    const projectId = await scopedProjectId(c, c.req.query('project_id') as string | undefined);
    if (projectId && !(await projectInAccount(accountId, projectId))) return c.json({ error: 'Forbidden' }, 403);
    // This route authorizes the caller's own request here, so MFA counts.
    if (projectId && !(await memberMayReadProject(accountId, projectId, userId, { mfaAal: c.get('mfaAal') }))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const manager = await mayWriteAccount(c, accountId);
    const rows = await db.select().from(accountSecretResources).where(eq(accountSecretResources.accountId, accountId));
    const scoped = rows.filter((row) => !projectId ? row.projectId === null : row.projectId === null || row.projectId === projectId);
    const views = await Promise.all(scoped.map((row) => view(row, userId, projectId)));
    // A manager lists every resource but other people's own logins not shared with them.
    const listed = await Promise.all(scoped.map(async (row, i) =>
      views[i]!.can_use || (manager && !(await personalLoginClosedTo(c, row)))));
    return c.json({ secrets: views.filter((_, i) => listed[i]) });
  });

  accountsRouter.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/secret-resources', tags: ['secrets'],
    summary: 'Create an account secret resource', ...auth,
    request: { params: AccountIdParam, body: { content: { 'application/json': { schema: Create } } } },
    responses: { 201: json(View, 'Created secret metadata'), ...errors(400, 403) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    if (!(await getMembership(userId, accountId))) return c.json({ error: 'Forbidden' }, 403);
    const parsed = Create.safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'Invalid secret resource' }, 400);
    const body = parsed.data;
    // A key's name is the one the gateway reads for its provider: the catalog
    // key name, Bedrock's region next to its key, or a custom provider's key.
    const nameMatches = resolveCatalogUpstream(body.provider_id)?.envVar === body.name ||
      (body.provider_id === BEDROCK_PROVIDER_ID && body.name === BEDROCK_REGION_NAME) ||
      (customProviderSecretName(body.provider_id) === body.name && body.project_id !== undefined);
    if (!nameMatches) {
      return c.json({ error: 'Provider and environment name do not match' }, 400);
    }
    if (body.name === BEDROCK_REGION_NAME && !isAwsRegion(body.value.trim())) {
      return c.json({ error: 'AWS_REGION must be an AWS region name, such as us-east-1' }, 400);
    }
    if (body.project_id) {
      const [project] = await db.select({ accountId: projectsView.accountId, metadata: projectsView.metadata }).from(projectsView)
        .where(eq(projectsView.projectId, body.project_id)).limit(1);
      // A key only for the caller skips the `authorize` below, so this is the
      // caller's whole project check, and their request's MFA level counts.
      if (
        !project ||
        project.accountId !== accountId ||
        !(await memberMayReadProject(accountId, body.project_id, userId, { mfaAal: c.get('mfaAal') }))
      ) {
        return c.json({ error: 'Workspace unavailable' }, 403);
      }
      // Named accounts are the one store of provider keys: the flag no longer
      // decides where a key is saved (secrets/llm-credential-move.ts).
      if (customProviderSecretName(body.provider_id) === body.name &&
        !readCustomProviders(project.metadata).some((provider) => provider.id === body.provider_id)) {
        return c.json({ error: 'Provider and environment name do not match' }, 400);
      }
      if (body.access_mode !== 'members' || (body.user_ids ?? []).some((id) => id !== userId)) {
        const verdict = await authorize(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: body.project_id });
        if (!verdict.allowed) return c.json({ error: 'Workspace secret write access required' }, 403);
      }
      if (body.access_mode === 'members') {
        for (const memberId of body.user_ids ?? []) {
          if (!(await getMembership(memberId, accountId)) || !(await memberMayReadProject(accountId, body.project_id, memberId))) {
            return c.json({ error: 'Member has no workspace access' }, 400);
          }
        }
      }
    } else if (body.access_mode || body.user_ids) {
      return c.json({ error: 'Workspace required for access mode' }, 400);
    }
    const resource = await db.transaction(async (tx) => {
      const [row] = await tx.insert(accountSecretResources).values({
        accountId, projectId: body.project_id ?? null,
        accessMode: body.project_id ? (body.access_mode ?? 'project') : 'members',
        label: body.label, providerId: body.provider_id ?? null, name: body.name,
        valueEnc: encryptAccountSecret(accountId, body.value), consumer: body.consumer,
        strategy: body.strategy, createdBy: userId,
      }).returning();
      const userIds = [...new Set([userId, ...(body.access_mode === 'members' ? (body.user_ids ?? []) : [])])];
      await tx.insert(accountSecretGrants).values(userIds.map((grantee) => ({ accountId, secretId: row!.secretId, userId: grantee, grantedBy: userId })));
      return row!;
    });
    // The key is saved first; one cheap call to the provider then says whether
    // it works. A failed check never undoes the save (`unknown`).
    const verification = await verifyAndRecordAccountKey(resource, userId);
    // A workspace with no usable default model gets one from a key that works.
    if (resource.projectId) {
      void seedProjectDefaultModelOnConnect({
        projectId: resource.projectId, accountId, userId, secretName: resource.name,
        ...(verification ? { keyCheck: verification.status } : {}),
      });
    }
    // The Models dialog saves every provider key here, so this is the
    // activation funnel's "provider connected" step for keys. Bedrock's region
    // row is not a key. The key's id makes the event uuid, so a backfill of
    // older keys never counts one twice.
    const person = resource.name === BEDROCK_REGION_NAME ? null : personRequestUserId(c, await actorOf(c, accountId));
    if (person) {
      captureProductEvent({
        userId: person,
        accountId,
        event: 'provider_configured',
        dedupeKey: resource.secretId,
        properties: {
          ...(resource.projectId ? { project_id: resource.projectId } : {}),
          provider: analyticsProviderId(body.provider_id),
          method: 'api_key',
          source: analyticsSource(c),
        },
      });
    }
    return c.json(await view(withVerification(resource, verification), userId), 201);
  });

  accountsRouter.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/secret-resources/{secretId}/access', tags: ['secrets'],
    summary: 'Set project or selected-member access for one resource', ...auth,
    request: { params: SecretIdParam, body: { content: { 'application/json': { schema: z.object({
      mode: z.enum(['project', 'members']), user_ids: z.array(z.string().uuid()).max(200),
    }).strict() } } } },
    responses: { 200: json(View, 'Updated access'), ...errors(400, 403, 404) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const actorId = c.get('userId');
    const row = await loadSecret(accountId, c.req.param('secretId'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    if (!row.projectId) return c.json({ error: 'Forbidden' }, 403);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    // Narrowing a key to its creator skips the `authorize` below: the caller's
    // own request, with its MFA level, is checked here instead.
    if (!(await memberMayReadProject(accountId, row.projectId, actorId, { mfaAal: c.get('mfaAal') }))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const parsed = z.object({ mode: z.enum(['project', 'members']), user_ids: z.array(z.string().uuid()).max(200) }).strict().safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'Invalid access' }, 400);
    const creatorStillEligible = Boolean(await getMembership(row.createdBy, accountId)) &&
      await memberMayReadProject(accountId, row.projectId, row.createdBy);
    const userIds = [...new Set([...parsed.data.user_ids, ...(creatorStillEligible ? [row.createdBy] : [])])];
    if (SUBSCRIPTION_PROVIDERS.has(row.providerId ?? '') && row.createdBy !== actorId) {
      const granted = new Set((await db.select({ userId: accountSecretGrants.userId }).from(accountSecretGrants)
        .where(eq(accountSecretGrants.secretId, row.secretId))).map((grant) => grant.userId));
      const widens = (parsed.data.mode === 'project' && row.accessMode !== 'project') ||
        userIds.some((id) => id !== row.createdBy && !granted.has(id));
      if (widens) return c.json(LOGIN_SHARE_CREATOR_ONLY, 403);
    }
    if (parsed.data.mode === 'project' || userIds.some((id) => id !== row.createdBy)) {
      const verdict = await authorize(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: row.projectId });
      if (!verdict.allowed) return c.json({ error: 'Workspace secret write access required' }, 403);
    }
    for (const userId of userIds) {
      if (!(await getMembership(userId, accountId)) || !(await memberMayReadProject(accountId, row.projectId, userId))) {
        return c.json({ error: 'Member has no workspace access' }, 400);
      }
    }
    const updated = await db.transaction(async (tx) => {
      await tx.delete(accountSecretGrants).where(eq(accountSecretGrants.secretId, row.secretId));
      if (userIds.length) await tx.insert(accountSecretGrants).values(userIds.map((userId) => ({ accountId, secretId: row.secretId, userId, grantedBy: actorId })));
      const [result] = await tx.update(accountSecretResources).set({ accessMode: parsed.data.mode, updatedAt: new Date() })
        .where(eq(accountSecretResources.secretId, row.secretId)).returning();
      return result!;
    });
    return c.json(await view(updated, actorId));
  });

  accountsRouter.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/secret-resources/{secretId}/value', tags: ['secrets'],
    summary: 'Rotate one secret value', ...auth,
    request: { params: SecretIdParam, body: { content: { 'application/json': { schema: z.object({ value: z.string().min(1).max(65536) }) } } } },
    responses: { 200: json(View, 'Rotated secret metadata'), ...errors(400, 403, 404) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const row = await loadSecret(accountId, c.req.param('secretId'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    if (row.providerId === 'codex' && row.name === 'CODEX_AUTH_JSON') {
      return c.json({ error: 'Reconnect this ChatGPT account to refresh its OAuth login' }, 400);
    }
    if (row.providerId === 'claude-agent') {
      return c.json({ error: 'Reconnect this Claude account to refresh its login' }, 400);
    }
    const parsed = z.object({ value: z.string().min(1).max(65536) }).safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'Invalid value' }, 400);
    const [updated] = await db.update(accountSecretResources).set({ valueEnc: encryptAccountSecret(accountId, parsed.data.value), cooldownUntil: null, needsReauthAt: null, verifyStatus: null, verifiedAt: null, verifyMessage: null, updatedAt: new Date() })
      .where(eq(accountSecretResources.secretId, row.secretId)).returning();
    return c.json(await view(withVerification(updated!, await verifyAndRecordAccountKey(updated!, userId)), userId));
  });

  // "Check again" on a saved key: the same one call that runs on save.
  accountsRouter.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/secret-resources/{secretId}/verify', tags: ['secrets'],
    summary: 'Check one saved provider API key against its provider', ...auth,
    request: { params: SecretIdParam },
    responses: { 200: json(View, 'Secret metadata with the check result'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { secretId } = c.req.valid('param');
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const row = await loadSecret(accountId, secretId);
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    const verification = await verifyAndRecordAccountKey(row, userId);
    if (!verification) return c.json({ error: 'Only a provider API key in a workspace can be checked' }, 400);
    return c.json(await view(withVerification(row, verification), userId));
  });

  // Pause or resume one account, and set or clear its usage limit. The gateway reads both on
  // every call (`secrets/account-routing.ts` `accountHold`).
  accountsRouter.openapi(createRoute({
    method: 'patch', path: '/{workspaceId}/secret-resources/{secretId}', tags: ['secrets'],
    summary: 'Pause or resume one account, or set its usage limit', ...auth,
    request: { params: SecretIdParam, body: { content: { 'application/json': { schema: Controls } } } },
    responses: { 200: json(View, 'Secret metadata with its controls'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { secretId } = c.req.valid('param');
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const parsed = Controls.safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid controls' }, 400);
    const row = await loadSecret(accountId, secretId);
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    // A paused or limited account stops for everyone it serves. When that is more than its
    // creator, the change is a project secret write, as sharing it is (`PUT …/access`): a
    // creator demoted or removed from the project keeps no control over the shared account.
    if (row.projectId) {
      if (!(await memberMayReadProject(accountId, row.projectId, userId, { mfaAal: c.get('mfaAal') }))) return c.json({ error: 'Forbidden' }, 403);
      if (await secretReachesOthers(row)) {
        const verdict = await authorize(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: row.projectId });
        if (!verdict.allowed) return c.json({ error: 'Workspace secret write access required' }, 403);
      }
    }
    if (parsed.data.usage_limit_percent != null && !SUBSCRIPTION_PROVIDERS.has(row.providerId ?? '')) {
      return c.json({ error: 'Only a ChatGPT or Claude account reports plan usage, so only it takes a usage limit' }, 400);
    }
    const updated = await setAccountSecretControls(row.secretId, accountId, {
      paused: parsed.data.paused, usageLimitPercent: parsed.data.usage_limit_percent,
    }, userId);
    if (!updated) return c.json({ error: 'Not found' }, 404);
    return c.json(await view(updated, userId));
  });

  // An owner's "retry now": a ChatGPT plan's usage can be reset before the reset
  // the provider named; the rest ends now instead of on the next 15-min re-try.
  accountsRouter.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/secret-resources/{secretId}/retry', tags: ['secrets'],
    summary: 'End the rate-limit rest of one stored account', ...auth,
    request: { params: SecretIdParam },
    responses: { 200: json(View, 'Secret metadata with no cooldown'), ...errors(403, 404) },
  }), async (c) => {
    const { secretId } = c.req.valid('param');
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const row = await loadSecret(accountId, secretId);
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    await clearAccountSecretCooldown(row.secretId, accountId);
    return c.json(await view({ ...row, cooldownUntil: null, cooldownProbeAt: null }, userId));
  });

  // The account list shows each login's plan usage. Opening it asks the
  // provider again when the last read is over a minute old (no plan quota).
  accountsRouter.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/secret-resources/{secretId}/usage', tags: ['secrets'],
    summary: 'Refresh the plan usage of one subscription login (ChatGPT, Claude)', ...auth,
    request: { params: SecretIdParam, query: z.object({ project_id: z.string().uuid().optional() }) },
    responses: { 200: json(z.object({ usage: SubscriptionUsageSchema.nullable(), provider_account: SubscriptionAccountSchema.nullable() }), 'Current plan usage and who the login signs in as; null when the provider does not say'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { secretId } = c.req.valid('param');
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    if (!(await getMembership(userId, accountId))) return c.json({ error: 'Forbidden' }, 403);
    const row = await loadSecret(accountId, secretId);
    if (!row) return c.json({ error: 'Not found' }, 404);
    const { project_id: projectId } = c.req.valid('query');
    if (projectId && !(await projectInAccount(accountId, projectId))) return c.json({ error: 'Forbidden' }, 403);
    if (projectId && !(await memberMayReadProject(accountId, projectId, userId, { mfaAal: c.get('mfaAal') }))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    // The same rule as the list: a manager sees every login but other people's own, a member the ones they may use.
    if (!(await view(row, userId, projectId)).can_use && !(await managerReads(c, accountId, row))) return c.json({ error: 'Forbidden' }, 403);
    if (!row.providerId || !SUBSCRIPTION_PROVIDERS.has(row.providerId)) return c.json({ error: 'Not a subscription login' }, 400);
    const usage = await refreshSubscriptionUsage(row);
    // The refresh may have stored the Claude profile; read it back.
    const current = await loadSecret(accountId, secretId);
    return c.json({ usage, provider_account: current ? subscriptionAccount(current) : null }, 200);
  });

  accountsRouter.openapi(createRoute({
    method: 'delete', path: '/{workspaceId}/secret-resources/{secretId}', tags: ['secrets'],
    summary: 'Delete one secret resource and its grants', ...auth,
    request: { params: SecretIdParam },
    responses: { 200: json(z.object({ ok: z.boolean() }), 'Deleted'), ...errors(403, 404) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    const row = await loadSecret(accountId, c.req.param('secretId'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    await db.transaction(async (tx) => {
      await tx.update(sessionProviderSecretPools)
        .set({ secretIds: sql`${sessionProviderSecretPools.secretIds} - ${row.secretId}`, updatedAt: new Date() })
        .where(sql`${sessionProviderSecretPools.secretIds} @> jsonb_build_array(${row.secretId}::text)`);
      await tx.delete(accountSecretResources).where(eq(accountSecretResources.secretId, row.secretId));
    });
    return c.json({ ok: true });
  });

  accountsRouter.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/secret-resources/{secretId}/grants/{userId}', tags: ['secrets'],
    summary: 'Grant a member use of one secret', ...auth,
    request: { params: GrantParam },
    responses: { 200: json(View, 'Updated secret grants'), ...errors(400, 403, 404) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const actorId = c.get('userId');
    const userId = c.req.param('userId');
    const row = await loadSecret(accountId, c.req.param('secretId'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    if (SUBSCRIPTION_PROVIDERS.has(row.providerId ?? '') && row.createdBy !== actorId) return c.json(LOGIN_SHARE_CREATOR_ONLY, 403);
    const [member] = await accountMemberRow(accountId, userId);
    if (!member) return c.json({ error: 'Member not found' }, 404);
    // Same checks as `PUT .../access`: a project key is shared only by someone
    // who may read the project, and sharing beyond the creator needs
    // `project.secret.write`; the grantee must be able to read the project.
    if (row.projectId) {
      if (!(await memberMayReadProject(accountId, row.projectId, actorId, { mfaAal: c.get('mfaAal') }))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      if (userId !== row.createdBy) {
        const verdict = await authorize(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: row.projectId });
        if (!verdict.allowed) return c.json({ error: 'Workspace secret write access required' }, 403);
      }
      if (!(await memberMayReadProject(accountId, row.projectId, userId))) {
        return c.json({ error: 'Member has no workspace access' }, 400);
      }
    }
    await db.insert(accountSecretGrants).values({ accountId, secretId: row.secretId, userId, grantedBy: actorId }).onConflictDoNothing();
    return c.json(await view(row, actorId), 200);
  });

  accountsRouter.openapi(createRoute({
    method: 'delete', path: '/{workspaceId}/secret-resources/{secretId}/grants/{userId}', tags: ['secrets'],
    summary: 'Revoke a member secret grant', ...auth,
    request: { params: GrantParam },
    responses: { 200: json(View, 'Updated secret grants'), ...errors(400, 403, 404) },
  }), async (c) => {
    const accountId = accountIdParam(c);
    const actorId = c.get('userId');
    const row = await loadSecret(accountId, c.req.param('secretId'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    const may = await manageVerdict(c, accountId, row);
    if (may !== 'ok') return c.json(may === 'personal' ? PERSONAL_LOGIN : { error: 'Forbidden' }, 403);
    // A subscription login is its owner's own: the owner keeps access.
    if ((row.providerId === 'codex' || row.providerId === 'claude-agent') && row.createdBy === c.req.param('userId')) {
      return c.json({ error: 'The connection owner keeps access' }, 400);
    }
    await db.delete(accountSecretGrants).where(and(eq(accountSecretGrants.secretId, row.secretId), eq(accountSecretGrants.userId, c.req.param('userId'))));
    return c.json(await view(row, actorId), 200);
  });
}
