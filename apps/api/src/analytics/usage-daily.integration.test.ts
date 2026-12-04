/**
 * Integration test (real PostgreSQL): the per-workspace daily usage summaries
 * read every path from the tables, count one UTC day, add the state counts on
 * the latest day only, and send no customer words (a connector's slug, name or
 * URL, an artifact's title).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';

import { removeSeeded, seedProject, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { db } from '../shared/db';
import type { ProductEventInput } from '../shared/product-analytics';
import { collectUsageSummaries, latestClosedDay, sendUsageSummaries, type UsageSummary } from './usage-daily';

const DAY = '2026-11-10';
// ISO text: raw `sql` does not send a Date.
const IN_DAY = `${DAY}T09:00:00Z`;
const NEXT_DAY = '2026-11-11T09:00:00Z';
const CUSTOMER_WORDS = ['acme-billing-sync', 'Acme Billing', 'mcp.acme-internal.example', 'Quarterly numbers'];

let main: SeededProject;
let peers: SeededProject[] = [];

async function connector(p: SeededProject, slug: string, provider: string, config: Record<string, unknown>, createdAt: string = IN_DAY): Promise<string> {
  const [row] = (await db.execute(sql`
    INSERT INTO kortix.connectors (account_id, project_id, slug, name, provider_type, config, created_at)
    VALUES (${p.account_id}, ${p.project_id}, ${slug}, ${slug}, ${provider}, ${JSON.stringify(config)}::jsonb, ${createdAt}::timestamptz)
    RETURNING connector_id`)) as unknown as Array<{ connector_id: string }>;
  return row!.connector_id;
}

async function calls(p: SeededProject, connectorId: string, status: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await db.execute(sql`
      INSERT INTO kortix.connector_calls (account_id, project_id, connector_id, action_path, status, created_at)
      VALUES (${p.account_id}, ${p.project_id}, ${connectorId}, 'messages.send', ${status}, ${IN_DAY}::timestamptz)`);
  }
}

async function run(source: string, status: string, runStatus: string | null, lastError: string | null, at = IN_DAY): Promise<void> {
  await db.execute(sql`
    INSERT INTO kortix.project_trigger_executions
      (project_id, slug, schedule_revision, scheduled_for, status, spec, payload, source, run_status, last_error, created_at)
    VALUES (${main.project_id}, 'daily-report', ${crypto.randomUUID()}, ${at}::timestamptz, ${status}, '{}'::jsonb, '{}'::jsonb, ${source}, ${runStatus}, ${lastError}, ${at}::timestamptz)`);
}

async function runtime(slug: string, type: string, enabled: boolean): Promise<void> {
  await db.execute(sql`
    INSERT INTO kortix.project_trigger_runtime (project_id, slug, trigger_type, enabled)
    VALUES (${main.project_id}, ${slug}, ${type}, ${enabled})`);
}

beforeAll(async () => {
  main = await seedProject('usage-daily-main');
  // Two more accounts use gmail: three accounts make the app id safe to name.
  peers = [await seedProject('usage-daily-peer-a'), await seedProject('usage-daily-peer-b')];
  for (const p of peers) await connector(p, 'mail', 'composio', { app: 'gmail' });

  // Triggers: three cron runs and one reminder on the day, one cron run the next day.
  await run('cron', 'succeeded', 'succeeded', null);
  await run('cron', 'succeeded', 'failed', null);
  await run('cron', 'dead_lettered', null, 'Out of credits. Pick a plan or top up to continue.');
  await run('reminder', 'succeeded', 'succeeded', null);
  await run('cron', 'succeeded', 'succeeded', null, NEXT_DAY);
  await runtime('daily-report', 'cron', true);
  await runtime('memory-reflector', 'cron', true); // an old template's built-in
  await runtime('reminder.ab12', 'cron', true); // a session reminder
  await runtime('inbound', 'webhook', false);

  // Connectors: gmail (3 calls), an app one account named (counted as `other`),
  // our Linear MCP entry, a customer's own MCP server, and the workspace computer.
  const gmail = await connector(main, 'mail', 'composio', { app: 'gmail' });
  await calls(main, gmail, 'ok', 2);
  await calls(main, gmail, 'denied', 1);
  await connector(main, 'acme-billing-sync', 'composio', { app: 'acme-billing-sync' });
  await connector(main, 'linear', 'mcp', { url: 'https://mcp.linear.app/mcp', transport: 'http' });
  const own = await connector(main, 'Acme Billing', 'mcp', { url: 'https://mcp.acme-internal.example/mcp', transport: 'http' });
  await calls(main, own, 'error', 1);
  await connector(main, 'computer', 'computer', {});

  // Apps: an agent deploy that went live, a person's deploy that failed, a platform refresh.
  const [app] = (await db.execute(sql`
    INSERT INTO kortix.apps (account_id, project_id, slug, name, route_key, created_at)
    VALUES (${main.account_id}, ${main.project_id}, 'dash', 'Quarterly numbers', ${`rk${Date.now()}`.slice(0, 20)}, ${IN_DAY}::timestamptz)
    RETURNING app_id`)) as unknown as Array<{ app_id: string }>;
  const deploy = async (version: number, actor: string, status: string, readyAt: string | null) => db.execute(sql`
    INSERT INTO kortix.app_deployments (app_id, version, status, source_kind, runtime_version, created_by, actor_type, ready_at, created_at)
    VALUES (${app!.app_id}, ${version}, ${status}, 'static', 'v1', ${main.account_id}, ${actor}, ${readyAt}::timestamptz, ${IN_DAY}::timestamptz)`);
  await deploy(1, 'agent', 'ready', IN_DAY);
  await deploy(2, 'human', 'failed', null);
  await deploy(3, 'system', 'failed', null);

  // Artifacts: a doc an agent published, a public page a person published.
  const [drive] = (await db.execute(sql`
    INSERT INTO kortix.drives (account_id, project_id, kind, name, platinum_volume_name)
    VALUES (${main.account_id}, ${main.project_id}, 'project', 'Files', ${`vol-${main.project_id}`})
    RETURNING drive_id`)) as unknown as Array<{ drive_id: string }>;
  const artifact = async (entry: string, type: string, visibility: string, sessionId: string | null) => db.execute(sql`
    INSERT INTO kortix.artifacts (project_id, account_id, drive_id, root, entry, folder, title, type, visibility, created_by_user_id, created_by_session_id, created_at)
    VALUES (${main.project_id}, ${main.account_id}, ${drive!.drive_id}, '/', ${entry}, false, 'Quarterly numbers', ${type}, ${visibility}, ${main.account_id}, ${sessionId}, ${IN_DAY}::timestamptz)`);
  await artifact('report.md', 'doc', 'private', 'session-1');
  await artifact('index.html', 'html', 'public', null);
});

afterAll(async () => {
  for (const p of [main, ...peers]) {
    await db.execute(sql`DELETE FROM kortix.connector_calls WHERE project_id = ${p.project_id}`);
    await db.execute(sql`DELETE FROM kortix.project_trigger_executions WHERE project_id = ${p.project_id}`);
  }
  await removeSeeded([main, ...peers]);
});

const of = (summaries: UsageSummary[], event: UsageSummary['event'], labels: Record<string, string> = {}) =>
  summaries.find((s) => s.workspaceId === main.project_id && s.event === event
    && Object.entries(labels).every(([k, v]) => s.labels[k] === v));

describe('collectUsageSummaries', () => {
  test('the latest day: the day\'s flows and the state counts, every path counted', async () => {
    const all = await collectUsageSummaries(DAY, true);

    expect(of(all, 'trigger_usage_daily', { kind: 'cron' })?.counts).toEqual({
      runs: 3, succeeded: 1, failed: 1, not_started: 1, skipped: 0, no_credits: 1, no_model: 0,
      // Built-in, dotted and disabled triggers are not ones a person set up.
      enabled: 1, paused: 0,
    });
    expect(of(all, 'trigger_usage_daily', { kind: 'reminder' })?.counts).toMatchObject({ runs: 1, succeeded: 1 });

    expect(of(all, 'connector_usage_daily', { provider: 'composio', app: 'gmail' })?.counts).toEqual({
      calls: 3, ok: 2, denied: 1, error: 0, approval: 0, added: 1, installed: 1,
    });
    // One account's app id is not named; our Linear entry is; a customer's own server is `custom`.
    expect(of(all, 'connector_usage_daily', { provider: 'composio', app: 'other' })?.counts).toMatchObject({ added: 1, installed: 1 });
    expect(of(all, 'connector_usage_daily', { provider: 'mcp', app: 'linear' })?.counts).toMatchObject({ added: 1, installed: 1 });
    expect(of(all, 'connector_usage_daily', { provider: 'mcp', app: 'custom' })?.counts).toMatchObject({ calls: 1, error: 1, added: 1 });
    // The workspace's own computer connector is made with it: never an add.
    expect(all.some((s) => s.workspaceId === main.project_id && s.labels.provider === 'computer')).toBe(false);

    expect(of(all, 'app_usage_daily')?.counts).toEqual({
      deploys: 2, ready: 1, failed: 1, by_agent: 1, by_person: 1, refreshes: 1, apps_created: 1, apps: 1, apps_running: 1,
    });
    expect(of(all, 'artifact_usage_daily')?.counts).toEqual({
      published: 2, by_agent: 1, docs: 1, pages: 1, artifacts: 2, shared: 1, public: 1,
    });
  });

  test('an earlier day: the flows only, and a day with nothing sends nothing', async () => {
    const next = await collectUsageSummaries('2026-11-11', false);
    expect(of(next, 'trigger_usage_daily', { kind: 'cron' })?.counts).toMatchObject({ runs: 1 });
    expect(of(next, 'trigger_usage_daily', { kind: 'cron' })?.counts.enabled).toBeUndefined();
    expect(of(next, 'artifact_usage_daily')).toBeUndefined();

    const empty = await collectUsageSummaries('2026-10-01', false);
    expect(empty.filter((s) => s.workspaceId === main.project_id)).toEqual([]);
  });
});

describe('sendUsageSummaries', () => {
  test('one event per summary on its day, for the account, with counts and our labels only', async () => {
    const sent: ProductEventInput[] = [];
    const summaries = (await collectUsageSummaries(DAY, true)).filter((s) => s.workspaceId === main.project_id);
    await sendUsageSummaries(DAY, summaries, true, (input) => sent.push(input));

    expect(sent).toHaveLength(summaries.length);
    for (const event of sent) {
      expect(event.timestamp?.toISOString()).toBe(`${DAY}T12:00:00.000Z`);
      // No owner role in this synthetic account: the account id is the fallback.
      expect(event.userId).toBe(main.account_id);
      expect(event.properties).toMatchObject({ project_id: main.project_id, day: DAY, latest: true });
      expect(event.dedupeKey?.startsWith(`${DAY}:${main.project_id}`)).toBe(true);
    }
    const text = JSON.stringify(sent);
    for (const word of CUSTOMER_WORDS) expect(text).not.toContain(word);
  });
});

test('a day closes 2 hours after midnight UTC', () => {
  expect(latestClosedDay(new Date('2026-12-03T01:59:00Z'))).toBe('2026-12-01');
  expect(latestClosedDay(new Date('2026-12-03T02:00:00Z'))).toBe('2026-12-02');
});
