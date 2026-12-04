/**
 * EU data boundary (spec §4 "EU data boundary", EUDB-*): one switch per
 * account keeps its data in the EU. While it is on, sandboxes and Files stay
 * in the EU, and Composio and Pipedream connectors answer 403
 * `data_boundary`. Models, chat channels, web search, dictation and push
 * notifications keep working through the United States; the status names
 * each of them with state `depends`. A new workspace can start with the
 * switch on (`data_boundary: 'eu'` on its create).
 *
 * Source of truth: apps/api/src/accounts/data-boundary.ts (the rule) and
 * apps/api/src/accounts/core/data-boundary.ts (the routes).
 */
import { randomUUID } from 'node:crypto';

import { assert } from '../core/expect';
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import { withDb } from '../fixtures/chat';

const ROUTE = '/v1/accounts/:accountId/data-boundary';
const CLAUDE_TOKEN = `sk-ant-oat01-${'e2eSyntheticClaudeToken_'.repeat(3)}0123456789`;

/** Records one value check: `actual` must deep-equal `expected`. */
function same(description: string, actual: unknown, expected: unknown): void {
  assert({ kind: 'value', description, expected, actual, pass: JSON.stringify(actual) === JSON.stringify(expected) });
}

interface Status {
  boundary: 'eu' | null;
  complete: boolean;
  parts: Array<{ id: string; state: string; detail?: string }>;
  blockers: Array<{ id: string; message: string }>;
  can_change: boolean;
}

flow(
  'EUDB-1',
  {
    domain: 'accounts',
    routes: [
      'GET /v1/accounts/:accountId/data-boundary',
      'PATCH /v1/accounts/:accountId/data-boundary',
      'GET /v1/accounts/:accountId/audit',
      'POST /v1/accounts/:accountId/iam/service-accounts',
      'POST /v1/accounts/:accountId/iam/roles',
      'POST /v1/accounts/:accountId/iam/assignments',
    ],
  },
  async (ctx) => {
    // Enterprise: the audit log is read back in step 5 (audit access is an Enterprise entitlement).
    const team = await ctx.fixtures.team({ enterprise: true });
    const member = await team.addMember('member');
    const params = { accountId: team.id };
    const owner = ctx.client.as(ctx.P.OWNER);

    await ctx.step('a new account has no boundary: 9 parts, no blockers, the owner may change it', async () => {
      const res = await owner.get(ROUTE, { params });
      res.status(200).body().has('$.boundary', null).has('$.blockers', []).has('$.can_change', true);
      const ids = res.json<Status>().parts.map((p) => p.id).sort();
      same('the 9 part ids', ids, ['channels', 'connectors', 'dictation', 'hosting', 'models', 'push_notifications', 'sandboxes', 'web_search', 'workspace_config']);
    });

    await ctx.step('a member reads it with can_change false and may not change it; a nonmember may not read it', async () => {
      (await ctx.client.as(member).get(ROUTE, { params })).status(200).body().has('$.can_change', false);
      (await ctx.client.as(member).patch(ROUTE, { boundary: 'eu' }, { params })).status(403);
      (await ctx.client.as(ctx.P.NONMEMBER).get(ROUTE, { params })).status(403);
      (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', null);
    });

    await ctx.step('a service account holding account.write (custom account role) reads can_change false and no blockers; its PATCH → 403 person_only', async () => {
      const bot = (await owner.post('/v1/accounts/:accountId/iam/service-accounts', { name: `eudb-bot-${randomUUID().slice(0, 8)}` }, { params }))
        .status(201)
        .json<{ service_account_id: string; secret: string }>();
      const key = `eudb_writer_${randomUUID().slice(0, 8)}`;
      const roleId = (await owner.post('/v1/accounts/:accountId/iam/roles', { key, name: key, resourceType: 'account', actions: ['account.read', 'account.write'] }, { params }))
        .status(201)
        .json<{ role_id: string }>().role_id;
      (await owner.post(
        '/v1/accounts/:accountId/iam/assignments',
        { principal_type: 'service_account', principal_id: bot.service_account_id, role_id: roleId, scope_type: 'account' },
        { params },
      )).status(201);
      const asBot = ctx.client.withBearer(bot.secret, 'EUDB_BOT');
      (await asBot.get(ROUTE, { params })).status(200).body().has('$.can_change', false).has('$.blockers', []);
      (await asBot.patch(ROUTE, { boundary: 'eu' }, { params })).status(403).body().has('$.code', 'person_only');
      (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', null);
    });

    await ctx.step('an empty body is refused and the switch does not move', async () => {
      (await owner.patch(ROUTE, {}, { params })).status(400);
      (await owner.patch(ROUTE, { boundary: 'us' }, { params })).status(400);
      (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', null);
    });

    await ctx.step('the owner turns it on: boundary eu, connectors read blocked, the parts that run in the US read depends', async () => {
      const on = await owner.patch(ROUTE, { boundary: 'eu' }, { params });
      on.status(200).body().has('$.boundary', 'eu');
      const state = Object.fromEntries(on.json<Status>().parts.map((p) => [p.id, p.state]));
      same('connectors are refused', state.connectors, 'blocked');
      for (const id of ['models', 'dictation', 'channels', 'web_search', 'push_notifications']) same(`${id} still works (depends)`, state[id], 'depends');
      same('sandboxes are in the EU', state.sandboxes, 'in_eu');
      (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', 'eu');
    });

    await ctx.step('the audit log holds the change with before null and after eu', async () => {
      const res = await waitFor(
        () => owner.get('/v1/accounts/:accountId/audit', { params, query: { action: 'account.data_boundary.enable', limit: '10' } }),
        {
          until: (r) => r.statusCode === 200 && (r.json<{ events?: unknown[] }>().events?.length ?? 0) > 0,
          timeoutMs: 20_000,
          intervalMs: 500,
          description: 'the account.data_boundary.enable audit row',
        },
      );
      const event = res.json<{ events: Array<{ action: string; before: unknown; after: unknown }> }>().events[0]!;
      same('the audit action', event.action, 'account.data_boundary.enable');
      same('the audit before and after', [event.before, event.after], [{ data_boundary: null }, { data_boundary: 'eu' }]);
    });

    await ctx.step('the owner turns it off again', async () => {
      (await owner.patch(ROUTE, { boundary: null }, { params })).status(200).body().has('$.boundary', null);
      (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', null);
    });
  },
);

flow(
  'EUDB-2',
  {
    domain: 'accounts',
    routes: [
      'GET /v1/accounts/:accountId/data-boundary',
      'PATCH /v1/accounts/:accountId/data-boundary',
      'PUT /v1/workspaces/:projectId/claude-subscription/token',
      'PUT /v1/workspaces/:projectId/custom-providers/:providerId',
      'GET /v1/workspaces/:projectId/dictation',
      'POST /v1/workspaces/:projectId/dictation',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const claudeToken = '/v1/workspaces/:projectId/claude-subscription/token';
    const provider = '/v1/workspaces/:projectId/custom-providers/:providerId';
    const providerId = `stub-${randomUUID().slice(0, 8)}`;
    const providerBody = { name: 'Stub LLM', base_url: 'http://127.0.0.1:9/v1/', models: [{ id: 'm1', name: 'Model One' }] };
    const dictation = '/v1/workspaces/:projectId/dictation';
    // A WebM header: enough to pass the clip checks, never sent upstream.
    const clip = () => {
      const body = new FormData();
      body.append('audio', new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])], 'clip.webm', { type: 'audio/webm' }));
      return body;
    };

    await ctx.step('the owner turns the boundary on', async () => {
      (await owner.patch(ROUTE, { boundary: 'eu' }, { params: { accountId: team.id } })).status(200).body().has('$.boundary', 'eu');
    });

    await ctx.step('the status warns about models and dictation (state depends): both still work', async () => {
      const status = (await owner.get(ROUTE, { params: { accountId: team.id } })).status(200).json<Status>();
      const part = (id: string) => status.parts.find((p) => p.id === id);
      same('models part state', part('models')?.state, 'depends');
      same('models part names the setup', /depends on the provider and how you set it up/.test(part('models')?.detail ?? ''), true);
      same('dictation part state', part('dictation')?.state, 'depends');
    });

    await ctx.step('a Claude subscription token is stored: models and providers stay usable', async () => {
      (await owner.put(claudeToken, { token: CLAUDE_TOKEN }, { params })).status(200).body().has('$.connected', true);
      (await owner.del('/v1/workspaces/:projectId/claude-subscription', { params })).status([200, 204]);
    });

    await ctx.step('a custom model provider is saved', async () => {
      (await owner.put(provider, providerBody, { params: { ...params, providerId } })).status([200, 201]);
      (await owner.del(provider, { params: { ...params, providerId } })).status([200, 204]);
    });

    let availableOn: unknown;
    let postCodeOn: unknown;
    await ctx.step('dictation is not refused by the boundary: POST does not answer data_boundary', async () => {
      availableOn = (await owner.get(dictation, { params })).status(200).json<{ available: boolean }>().available;
      const post = await owner.post(dictation, clip(), { params });
      postCodeOn = post.json<{ code?: string }>().code;
      same('dictation refusal code', postCodeOn === 'data_boundary', false);
    });

    await ctx.step('off again, the models part reads open and dictation answers exactly as it did while on', async () => {
      (await owner.patch(ROUTE, { boundary: null }, { params: { accountId: team.id } })).status(200);
      const status = (await owner.get(ROUTE, { params: { accountId: team.id } })).status(200).json<Status>();
      same('models part state', status.parts.find((p) => p.id === 'models')?.state, 'open');
      same('dictation available is the same', (await owner.get(dictation, { params })).status(200).json<{ available: boolean }>().available, availableOn);
      same('dictation POST code is the same', (await owner.post(dictation, clip(), { params })).json<{ code?: string }>().code, postCodeOn);
    });
  },
);

flow(
  'EUDB-3',
  {
    domain: 'accounts',
    routes: ['GET /v1/accounts/:accountId/data-boundary', 'PATCH /v1/accounts/:accountId/data-boundary'],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    const member = await team.addMember('member');
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { accountId: team.id };
    const volumeName = `kd-eudb-${randomUUID()}`;
    const sandboxId = randomUUID();

    await ctx.step('the project gets Files stored in a non-EU region (a drive row in region us-east)', async () => {
      await withDb(ctx, (db) =>
        db.query(
          `insert into kortix.drives (account_id, project_id, kind, name, platinum_volume_name, platinum_volume_region)
           values ($1, $2, 'project', 'EUDB Files', $3, 'us-east')`,
          [team.id, project.id, volumeName],
        ),
      );
    });

    try {
      await ctx.step('turning on → 409 data_boundary_blocked naming the Files; the switch stays off', async () => {
        (await owner.patch(ROUTE, { boundary: 'eu' }, { params }))
          .status(409)
          .body()
          .has('$.code', 'data_boundary_blocked')
          .has('$.blockers[0].id', 'files_region')
          .matches('$.blockers[0].message', /us-east/);
        (await owner.get(ROUTE, { params })).status(200).body().has('$.boundary', null).has('$.blockers[0].id', 'files_region');
      });

      await ctx.step('a member reads the status without the blockers (they name every drive and connector)', async () => {
        (await ctx.client.as(member).get(ROUTE, { params })).status(200).body().has('$.can_change', false).has('$.blockers', []);
      });
    } finally {
      await withDb(ctx, (db) => db.query('delete from kortix.drives where platinum_volume_name = $1', [volumeName]));
    }

    await ctx.step('a session sandbox outside the EU (a stopped Daytona box) blocks the turn-on: 409 with its count and place, no session id', async () => {
      await withDb(ctx, (db) =>
        db.query(
          `insert into kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, provider, status)
           values ($1::uuid, $1::text, $2, $3, 'daytona', 'stopped')`,
          [sandboxId, team.id, project.id],
        ),
      );
      try {
        (await owner.patch(ROUTE, { boundary: 'eu' }, { params }))
          .status(409)
          .body()
          .has('$.blockers[0].id', 'sandbox')
          .has('$.blockers[0].count', 1)
          .matches('$.blockers[0].message', new RegExp(`^(?!.*${sandboxId})1 session keeps its sandbox outside the EU \\(Daytona: 1\\)\\. Delete it first: you can restore it from Recently deleted for 30 days\\.$`));
      } finally {
        await withDb(ctx, (db) => db.query(`update kortix.session_sandboxes set status = 'archived' where sandbox_id = $1`, [sandboxId]));
      }
    });

    await ctx.step('with the Files gone and the session deleted (its sandbox archived), turning on → 200', async () => {
      try {
        (await owner.patch(ROUTE, { boundary: 'eu' }, { params })).status(200).body().has('$.boundary', 'eu');
        (await owner.patch(ROUTE, { boundary: null }, { params })).status(200);
      } finally {
        await withDb(ctx, (db) => db.query('delete from kortix.session_sandboxes where sandbox_id = $1', [sandboxId]));
      }
    });
  },
);

flow(
  'EUDB-4',
  {
    domain: 'accounts',
    routes: [
      'POST /v1/accounts/:accountId/data-boundary/delete-sessions',
      'GET /v1/accounts/:accountId/data-boundary',
      'PATCH /v1/accounts/:accountId/data-boundary',
      'GET /v1/workspaces/:projectId/sessions',
      'POST /v1/accounts/:accountId/iam/service-accounts',
      'POST /v1/accounts/:accountId/iam/roles',
      'POST /v1/accounts/:accountId/iam/assignments',
    ],
  },
  async (ctx) => {
    // Enterprise: the service-account step needs a custom account role.
    const team = await ctx.fixtures.team({ enterprise: true });
    const project = await team.project();
    const member = await team.addMember('member');
    const params = { accountId: team.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const DELETE_SESSIONS = '/v1/accounts/:accountId/data-boundary/delete-sessions';
    const sessionId = randomUUID();

    await ctx.step('a member and a nonmember may not delete the sessions (403)', async () => {
      (await ctx.client.as(member).post(DELETE_SESSIONS, {}, { params })).status(403);
      (await ctx.client.as(ctx.P.NONMEMBER).post(DELETE_SESSIONS, {}, { params })).status(403);
    });

    await ctx.step('a service account holding account.write → 403 person_only', async () => {
      const bot = (await owner.post('/v1/accounts/:accountId/iam/service-accounts', { name: `eudb-delete-${randomUUID().slice(0, 8)}` }, { params }))
        .status(201)
        .json<{ service_account_id: string; secret: string }>();
      const key = `eudb_delete_${randomUUID().slice(0, 8)}`;
      const roleId = (await owner.post('/v1/accounts/:accountId/iam/roles', { key, name: key, resourceType: 'account', actions: ['account.read', 'account.write'] }, { params }))
        .status(201)
        .json<{ role_id: string }>().role_id;
      (await owner.post(
        '/v1/accounts/:accountId/iam/assignments',
        { principal_type: 'service_account', principal_id: bot.service_account_id, role_id: roleId, scope_type: 'account' },
        { params },
      )).status(201);
      (await ctx.client.withBearer(bot.secret, 'EUDB_DELETE_BOT').post(DELETE_SESSIONS, {}, { params })).status(403).body().has('$.code', 'person_only');
    });

    try {
      await ctx.step("the owner's session keeps a stopped Daytona sandbox: the status lists one sandbox blocker with count 1", async () => {
        await withDb(ctx, async (db) => {
          await db.query(
            `insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, created_by)
             values ($1, $2, $3, $4, $5)`,
            [sessionId, team.id, project.id, `session/${sessionId}`, ctx.P.OWNER.userId],
          );
          await db.query(
            `insert into kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, provider, status)
             values ($1::uuid, $1::text, $2, $3, 'daytona', 'stopped')`,
            [sessionId, team.id, project.id],
          );
        });
        (await owner.get(ROUTE, { params })).status(200).body().has('$.blockers[0].id', 'sandbox').has('$.blockers[0].count', 1);
      });

      await ctx.step('the owner deletes it: 200 deleted 1, and the status after has no blockers', async () => {
        (await owner.post(DELETE_SESSIONS, {}, { params }))
          .status(200)
          .body()
          .has('$.deleted', 1)
          .has('$.not_allowed', 0)
          .has('$.failed', 0)
          .has('$.status.blockers', []);
      });

      await ctx.step('the session is in Recently deleted (deleted=only lists it with restore_until), and the switch turns on', async () => {
        const deleted = (await owner.get('/v1/workspaces/:projectId/sessions', { params: { projectId: project.id }, query: { deleted: 'only' } }))
          .status(200)
          .json<Array<{ session_id: string; restore_until?: string | null }>>()
          .find((row) => row.session_id === sessionId);
        same('the session is listed as deleted with a restore window', Boolean(deleted?.restore_until), true);
        (await owner.patch(ROUTE, { boundary: 'eu' }, { params })).status(200).body().has('$.boundary', 'eu');
        (await owner.patch(ROUTE, { boundary: null }, { params })).status(200);
      });

      await ctx.step('a second call deletes nothing: 200 deleted 0', async () => {
        (await owner.post(DELETE_SESSIONS, {}, { params })).status(200).body().has('$.deleted', 0).has('$.status.blockers', []);
      });
    } finally {
      await withDb(ctx, async (db) => {
        await db.query('delete from kortix.session_sandboxes where session_id = $1', [sessionId]);
        await db.query('delete from kortix.project_sessions where session_id = $1', [sessionId]);
      });
    }
  },
);

flow(
  'EUDB-5',
  {
    domain: 'accounts',
    routes: ['POST /v1/workspaces', 'GET /v1/workspaces', 'POST /v1/projects/provision', 'GET /v1/accounts/:accountId/data-boundary'],
  },
  async (ctx) => {
    const owner = ctx.client.as(ctx.P.OWNER);

    await ctx.step("data_boundary other than 'eu' or null → 400 invalid_data_boundary on both create routes, and no workspace is created", async () => {
      // A workspace count is not isolated: OWNER's count moved 9 → 10 under
      // concurrent flows (release suite 2026-12-04), and every list also claims
      // pending invites first. The contract is that neither name exists.
      const fresh = ctx.client.as(await ctx.fixtures.user({ label: 'EUDB-5', noAccount: true }));
      const rejected = [ctx.fixtures.name('eudb-bad'), ctx.fixtures.name('eudb-bad')];
      (await fresh.post('/v1/workspaces', { name: rejected[0], data_boundary: 'us' }))
        .status(400)
        .body()
        .has('$.code', 'invalid_data_boundary');
      (await fresh.post('/v1/projects/provision', { name: rejected[1], new_workspace: true, data_boundary: 'us' }))
        .status(400)
        .body()
        .has('$.code', 'invalid_data_boundary');
      const names = (await fresh.get('/v1/workspaces')).status(200).json<Array<{ name: string }>>().map((w) => w.name);
      same('rejected workspaces listed', names.filter((name) => rejected.includes(name)), []);
    });

    await ctx.step("a provision into an existing account (an empty team account) with data_boundary 'eu' → 400 invalid_data_boundary: the switch is never set there, never ignored", async () => {
      const team = await ctx.fixtures.team();
      (await owner.post('/v1/projects/provision', { name: ctx.fixtures.name('eudb-existing'), account_id: team.id, data_boundary: 'eu' }))
        .status(400)
        .body()
        .has('$.code', 'invalid_data_boundary');
      (await owner.get(ROUTE, { params: { accountId: team.id } })).status(200).body().has('$.boundary', null);
    });
  },
);

flow(
  'EUDB-6',
  {
    domain: 'accounts',
    requires: ['managedGit'],
    serial: true,
    routes: ['POST /v1/workspaces', 'GET /v1/accounts/:accountId/data-boundary'],
  },
  async (ctx) => {
    const owner = ctx.client.as(ctx.P.OWNER);

    await ctx.step("POST /v1/workspaces with data_boundary 'eu' → 201, and the new workspace's switch is already on with no blockers", async () => {
      const created = (await owner.post('/v1/workspaces', { name: ctx.fixtures.name('eudb-new'), idempotency_key: ctx.fixtures.name('eudb-new-key'), data_boundary: 'eu' }))
        .status(201)
        .json<{ workspace_id: string; account_id: string }>();
      ctx.track('project', created.workspace_id);
      const status = (await owner.get(ROUTE, { params: { accountId: created.account_id } })).status(200).json<Status>();
      same('boundary', status.boundary, 'eu');
      same('blockers', status.blockers, []);
      same('sandboxes part', status.parts.find((p) => p.id === 'sandboxes')?.state, 'in_eu');
      // Read from the table: the audit route is an Enterprise entitlement, and this workspace is new.
      const event = await waitFor(
        () =>
          withDb(ctx, async (db) =>
            (await db.query<{ actor_user_id: string; before: unknown; after: unknown }>(
              `select actor_user_id, before, after from kortix.audit_events where account_id = $1 and action = 'account.data_boundary.enable'`,
              [created.account_id],
            )).rows[0],
          ),
        { until: (row) => row !== undefined, timeoutMs: 20_000, intervalMs: 500, description: 'the account.data_boundary.enable audit row of the create' },
      );
      same('the audit actor', event!.actor_user_id, ctx.P.OWNER.userId);
      same('the audit before and after', [event!.before, event!.after], [{ data_boundary: null }, { data_boundary: 'eu' }]);
    });

    await ctx.step('POST /v1/workspaces without data_boundary → the switch is off', async () => {
      const created = (await owner.post('/v1/workspaces', { name: ctx.fixtures.name('eudb-off') }))
        .status(201)
        .json<{ workspace_id: string; account_id: string }>();
      ctx.track('project', created.workspace_id);
      (await owner.get(ROUTE, { params: { accountId: created.account_id } })).status(200).body().has('$.boundary', null);
    });
  },
);
