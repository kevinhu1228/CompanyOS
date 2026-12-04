/**
 * TRG-40: `type: app` triggers. An App emits named events with its own token,
 * and every enabled app trigger that names it fires. Maps to spec section 12.
 */
import { flow } from "../core/flow";
import { CliSandbox } from "../fixtures/cli";
import { withDb } from "../fixtures/chat";

type Listed = {
  triggers: Array<{ slug: string; type: string; app?: string | null; expect_event_within_seconds?: number | null; last_event_at?: string | null; silent_since?: string | null }>;
};
type EventLog = {
  events: Array<{ name: string | null; id: string | null; test: boolean; trigger: string | null; status: string; reason: string | null; data: Record<string, unknown> | null }>;
  next_cursor: string | null;
};

flow(
  "TRG-40",
  {
    domain: "triggers",
    routes: [
      "POST /v1/workspaces/:projectId/apps",
      "DELETE /v1/workspaces/:projectId/apps/:appId",
      "POST /v1/workspaces/:projectId/triggers",
      "GET /v1/workspaces/:projectId/triggers",
      "PATCH /v1/workspaces/:projectId/triggers/:slug",
      "DELETE /v1/workspaces/:projectId/triggers/:slug",
      "GET /v1/workspaces/:projectId/apps/:appId/events/credentials",
      "GET /v1/workspaces/:projectId/apps/:appId/events",
      "POST /v1/workspaces/:projectId/apps/:appId/events/test",
      "POST /v1/workspaces/:projectId/apps/:appId/events",
      "POST /v1/workspaces/:projectId/apps/:appId/runs",
      "DELETE /v1/workspaces/:projectId/apps/:appId/runs/:runId",
      "POST /v1/workspaces/:projectId/triggers/runtime",
      "POST /v1/workspaces/:projectId/events",
      "GET /v1/workspaces/:projectId/events/:eventId",
      "GET /v1/workspaces/:projectId/triggers/all",
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const anon = ctx.client.as(ctx.P.ANON);
    const params = { projectId: project.id };
    const appSlug = ctx.fixtures.name("watcher").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40).replace(/-+$/, "");
    const slug = "bank-reply";
    const eventsPath = "/v1/workspaces/:projectId/apps/:appId/events";
    let appId = "";
    let token = "";
    const emit = (body: unknown, bearer: string | null = token, id = appId) =>
      anon.post(eventsPath, body, { params: { ...params, appId: id }, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

    await ctx.step("an app trigger is validated against the project's Apps and the other types' wiring", async () => {
      const base = { name: "Bank reply", type: "app", prompt_template: "A bank replied: {{ event.data.subject }}" };
      (await owner.post("/v1/workspaces/:projectId/triggers", { ...base, app: appSlug }, { params })).status(400).body().has("$.error", `No App "${appSlug}" in this project. Create or deploy it first: kortix apps deploy ${appSlug}`);
      const created = await owner.post("/v1/workspaces/:projectId/apps", { slug: appSlug, name: "watcher" }, { params });
      created.status(201);
      appId = created.json<{ app_id: string }>().app_id;
      (await owner.post("/v1/workspaces/:projectId/triggers", base, { params })).status(400);
      (await owner.post("/v1/workspaces/:projectId/triggers", { ...base, app: appSlug, cron: "0 0 9 * * *" }, { params })).status(400);
      (await owner.post("/v1/workspaces/:projectId/triggers", { name: "c", type: "cron", cron: "0 0 9 * * *", prompt_template: "go", app: appSlug }, { params })).status(400);
    });

    await ctx.step("POST type app → 201; the listing has type app and the App slug", async () => {
      (await owner.post("/v1/workspaces/:projectId/triggers", { name: "Bank reply", slug, type: "app", app: appSlug, prompt_template: "A bank replied: {{ event.data.subject }}" }, { params })).status(201);
      const listed = (await owner.get("/v1/workspaces/:projectId/triggers", { params })).status(200).json<Listed>();
      const trigger = listed.triggers.find((t) => t.slug === slug);
      if (trigger?.type !== "app" || trigger.app !== appSlug) throw new Error(`listing: ${JSON.stringify(trigger)}`);
      if (trigger.last_event_at !== null || trigger.silent_since !== null) throw new Error(`no event yet: ${JSON.stringify(trigger)}`);
    });

    await ctx.step("expect_event_within: 10m on the app trigger is listed as 600 s; 1m, a cron trigger and a bad value are 400", async () => {
      (await owner.patch("/v1/workspaces/:projectId/triggers/:slug", { expect_event_within: "10m" }, { params: { ...params, slug } })).status(200);
      const listed = (await owner.get("/v1/workspaces/:projectId/triggers", { params })).status(200).json<Listed>();
      const trigger = listed.triggers.find((t) => t.slug === slug);
      if (trigger?.expect_event_within_seconds !== 600) throw new Error(`expect_event_within: ${JSON.stringify(trigger)}`);
      (await owner.patch("/v1/workspaces/:projectId/triggers/:slug", { expect_event_within: "1m" }, { params: { ...params, slug } })).status(400);
      (await owner.patch("/v1/workspaces/:projectId/triggers/:slug", { expect_event_within: "soon" }, { params: { ...params, slug } })).status(400);
      (await owner.post("/v1/workspaces/:projectId/triggers", { name: "c", type: "cron", cron: "0 0 9 * * *", prompt_template: "go", expect_event_within: "1h" }, { params })).status(400);
    });

    await ctx.step("the owner reads the App's event credentials; ANON gets 401", async () => {
      const read = (await owner.get("/v1/workspaces/:projectId/apps/:appId/events/credentials", { params: { ...params, appId } })).status(200);
      const body = read.json<{ url: string; token: string }>();
      if (!body.url.endsWith(`/v1/projects/${project.id}/apps/${appId}/events`) || !/^[a-f0-9]{64}$/.test(body.token)) {
        throw new Error(`credentials: ${read.text()}`);
      }
      token = body.token;
      (await anon.get("/v1/workspaces/:projectId/apps/:appId/events/credentials", { params: { ...params, appId } })).status(401);
    });

    await ctx.step("the events route refuses a missing or wrong token, an unknown App and a bad body", async () => {
      (await emit({ name: "reply.received" }, null)).status(401).body().has("$.code", "app_token_invalid");
      (await emit({ name: "reply.received" }, "0".repeat(64))).status(401).body().has("$.code", "app_token_invalid");
      // A token is per App: this App's token does not open another id.
      (await emit({ name: "reply.received" }, token, "00000000-0000-4000-a000-000000000000")).status(401);
      (await emit({ name: "bad name!" })).status(400);
      (await emit({ events: Array.from({ length: 51 }, () => ({ name: "x" })) })).status(400);
    });

    await ctx.step("a valid event → 202 triggers 1 accepted 1; the same id again is deduped; the listing has last_event_at", async () => {
      const event = { name: "reply.received", id: "msg-1", data: { subject: "Term sheet" } };
      const before = Date.now();
      (await emit(event)).status(202).body().has("$.triggers", 1).has("$.accepted", 1);
      (await emit({ events: [event] })).status(202).body().has("$.deduped", 1).has("$.accepted", 0);
      const listed = (await owner.get("/v1/workspaces/:projectId/triggers", { params })).status(200).json<Listed>();
      const trigger = listed.triggers.find((t) => t.slug === slug);
      const heard = Date.parse(trigger?.last_event_at ?? "");
      if (!(heard >= before - 5_000) || trigger?.silent_since !== null) throw new Error(`last_event_at: ${JSON.stringify(trigger)}`);
    });

    await ctx.step("the App's event log lists the event under its trigger, pending; a bad limit or cursor is 400; ANON gets 401", async () => {
      const log = (query: Record<string, string> = {}) => owner.get(eventsPath, { params: { ...params, appId }, query });
      const listed = (await log()).status(200).json<EventLog>();
      const [entry] = listed.events;
      if (listed.events.length !== 1 || entry?.name !== "reply.received" || entry.id !== "msg-1" || entry.trigger !== slug || entry.status !== "pending" || entry.data?.subject !== "Term sheet") {
        throw new Error(`event log: ${JSON.stringify(listed)}`);
      }
      (await log({ limit: "0" })).status(400);
      (await log({ cursor: "not-a-cursor" })).status(400);
      (await anon.get(eventsPath, { params: { ...params, appId } })).status(401);
    });

    await ctx.step("the owner sends a test event: 202 with a test- id, listed as a test under the trigger; the real id stays unspent; ANON 401", async () => {
      const testPath = "/v1/workspaces/:projectId/apps/:appId/events/test";
      const sent = (await owner.post(testPath, { name: "reply.received", id: "msg-5", data: { subject: "Wiring check" } }, { params: { ...params, appId } })).status(202);
      sent.body().has("$.triggers", 1).has("$.accepted", 1);
      const ids = sent.json<{ ids: string[] }>().ids;
      if (ids.length !== 1 || ids[0] !== "test-msg-5") throw new Error(`test ids: ${sent.text()}`);
      const listed = (await owner.get(eventsPath, { params: { ...params, appId }, query: { id: "test-msg-5" } })).status(200).json<EventLog>();
      const [entry] = listed.events;
      if (listed.events.length !== 1 || entry?.test !== true || entry.trigger !== slug || entry.status !== "pending" || entry.data?.subject !== "Wiring check") {
        throw new Error(`test event: ${JSON.stringify(listed)}`);
      }
      // The App's own msg-5 is not deduplicated against the test.
      (await emit({ name: "reply.received", id: "msg-5" })).status(202).body().has("$.accepted", 1).has("$.deduped", 0);
      (await owner.post(testPath, { name: "bad name!" }, { params: { ...params, appId } })).status(400);
      (await anon.post(testPath, { name: "reply.received" }, { params: { ...params, appId } })).status(401);
    });

    await ctx.step("the event is one workspace event app.<app>.reply.received with one queued run of the trigger", async () => {
      // The local profile runs no scheduler (KORTIX_TRIGGER_SCHEDULER_ENABLED=false), so the
      // drain that fires it is covered by apps/api/src/projects/lib/app-events.integration.test.ts.
      if (!ctx.env.capabilities.database) return;
      const rows = await withDb(ctx, (db) =>
        db.query(
          `SELECT e.type, e.source, e.data, x.slug, x.source AS run_source, x.status
             FROM kortix.workspace_events e
             JOIN kortix.project_trigger_executions x ON x.project_id = e.project_id AND x.event_id = e.event_id
            WHERE e.project_id = $1 AND e.data->>'app' = $2 AND e.data->>'id' = 'msg-1'`,
          [project.id, appSlug],
        ),
      );
      const row = rows.rows[0] as { type: string; source: string; data: { name: string; payload: { subject: string } }; slug: string; run_source: string; status: string } | undefined;
      if (rows.rowCount !== 1 || row?.type !== `app.${appSlug}.reply.received` || row.source !== `app:${appSlug}` || row.slug !== slug
        || row.run_source !== "app" || row.status !== "queued" || row.data.name !== "reply.received" || row.data.payload.subject !== "Term sheet") {
        throw new Error(`event log: ${JSON.stringify(rows.rows)}`);
      }
    });

    await ctx.step("the App schedules a one-off run and cancels it; a wrong token, a bad body and a second cancel are refused", async () => {
      const runs = "/v1/workspaces/:projectId/apps/:appId/runs";
      const as = (bearer: string) => ({ params: { ...params, appId }, headers: { authorization: `Bearer ${bearer}` } });
      (await anon.post(runs, { run_after: "10m" }, as("0".repeat(64)))).status(401).body().has("$.code", "app_token_invalid");
      (await anon.post(runs, { run_after: "10m", run_at: "2030-01-01T00:00:00Z" }, as(token))).status(400);
      (await anon.post(runs, { run_after: "soon" }, as(token))).status(400);
      (await anon.post(runs, { run_after: "400d" }, as(token))).status(400);
      const created = (await anon.post(runs, { run_after: "10m", path: "/tick", payload: { n: 1 } }, as(token))).status(201);
      const runId = created.json<{ run_id: string; run_at: string }>().run_id;
      if (!/^apprun\.[a-f0-9]{16}$/.test(runId)) throw new Error(`run: ${created.text()}`);
      const cancel = () => anon.del("/v1/workspaces/:projectId/apps/:appId/runs/:runId", { params: { ...params, appId, runId }, headers: { authorization: `Bearer ${token}` } });
      (await cancel()).status(200).body().has("$.cancelled", true);
      (await cancel()).status(404);
    });

    await ctx.step("a runtime handler runs deterministic App code on any event: order.* → POST /orders; an unknown App is 400", async () => {
      const created = (await owner.post("/v1/workspaces/:projectId/triggers/runtime", {
        name: "Orders to the App", source: { type: "log", event: "order.*" }, target: { app: appSlug, path: "/orders", method: "POST" },
      }, { params })).status(201).json<{ id: string; target: { kind: string; app?: string } }>();
      if (created.target.kind !== "app" || created.target.app !== appSlug) throw new Error(`runtime App handler: ${JSON.stringify(created)}`);
      (await owner.post("/v1/workspaces/:projectId/triggers/runtime", {
        source: { type: "log", event: "order.*" }, target: { app: "no-such-app", path: "/orders" },
      }, { params })).status(400);
      const emitted = (await owner.post("/v1/workspaces/:projectId/events", { type: "order.placed", data: { total: 42 } }, { params }))
        .status(201).json<{ events: Array<{ id: string; handlers: number }> }>().events[0]!;
      if (emitted.handlers !== 1) throw new Error(`order.placed queued ${emitted.handlers} runs`);
      const detail = (await owner.get("/v1/workspaces/:projectId/events/:eventId", { params: { ...params, eventId: emitted.id } }))
        .status(200).json<{ handled: string; handlers: Array<{ trigger: string; source: string; status: string }> }>();
      const [run] = detail.handlers;
      if (detail.handled !== "pending" || run?.trigger !== created.id || run.source !== "log" || run.status !== "queued") {
        throw new Error(`handled: ${JSON.stringify(detail)}`);
      }
    });

    await ctx.step("a kortix.yaml event handler with App code: POST /triggers type log → listed with its event, and an event of it gets a run", async () => {
      (await owner.post("/v1/workspaces/:projectId/triggers", { slug: "refunds-to-app", name: "refunds-to-app", type: "log", events: ["refund.requested"], target: { app: appSlug, path: "/refunds" } }, { params })).status(201);
      const all = (await owner.get("/v1/workspaces/:projectId/triggers/all", { params })).status(200).json<{ triggers: Array<{ id: string; origin: string; source: { type: string; events?: string[] }; target: { kind: string } }> }>();
      const declared = all.triggers.find((t) => t.id === "refunds-to-app");
      if (declared?.origin !== "declared" || declared.source.type !== "log" || declared.source.events?.[0] !== "refund.requested" || declared.target.kind !== "app") {
        throw new Error(`declared handler: ${JSON.stringify(declared)}`);
      }
      const emitted = (await owner.post("/v1/workspaces/:projectId/events", { type: "refund.requested", data: { amount: 5 } }, { params })).status(201)
        .json<{ events: Array<{ id: string; handlers: number }> }>().events[0]!;
      if (emitted.handlers !== 1) throw new Error(`refund.requested queued ${emitted.handlers} runs`);
      (await owner.del("/v1/workspaces/:projectId/triggers/:slug", { params: { ...params, slug: "refunds-to-app" } })).status(200);
    });

    await ctx.step("the real CLI wires the same kind of handler with --run-app, emits, and shows what happened to the event", async () => {
      const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name("trg40-cli") });
      const sandbox = new CliSandbox("trg40");
      const env = { KORTIX_TOKEN: pat, KORTIX_API_URL: ctx.env.apiUrl, KORTIX_PROJECT_ID: project.id };
      const added = await sandbox.run(["triggers", "add", "--on", "log", "--event", "invoice.*", "--run-app", appSlug, "--path", "/invoices", "--json"], { env });
      if (added.exitCode !== 0) throw new Error(`triggers add exit ${added.exitCode}: ${added.all.slice(0, 600)}`);
      const handler = JSON.parse(added.stdout) as { id: string; target: { kind: string; app?: string } };
      if (handler.target.kind !== "app" || handler.target.app !== appSlug) throw new Error(`CLI handler: ${added.stdout.slice(0, 400)}`);
      const emitted = await sandbox.run(["events", "emit", "invoice.paid", "--data", '{"amount":12}'], { env });
      if (emitted.exitCode !== 0 || !emitted.stdout.includes("1 handler run queued")) throw new Error(`emit: ${emitted.all.slice(0, 600)}`);
      const id = /kortix events show (\S+)/.exec(emitted.stdout)?.[1];
      const shown = await sandbox.run(["events", "show", id ?? "missing"], { env });
      if (shown.exitCode !== 0 || !shown.stdout.includes("pending") || !shown.stdout.includes(handler.id)) throw new Error(`show: ${shown.all.slice(0, 800)}`);
      const bad = await sandbox.run(["triggers", "add", "--on", "log", "--event", "invoice.*", "--run-app", appSlug, "--agent", "kortix"], { env });
      if (bad.exitCode === 0 || !bad.all.includes("Pass one of --session, --agent or --run-app")) throw new Error(`two targets: ${bad.all.slice(0, 400)}`);
    });

    await ctx.step("a disabled app trigger matches no event: triggers 0, unmatched 1, and the log keeps it with the reason", async () => {
      (await owner.patch("/v1/workspaces/:projectId/triggers/:slug", { enabled: false }, { params: { ...params, slug } })).status(200);
      const reason = `every trigger on App "${appSlug}" is disabled (${slug}): enable one to run it`;
      (await emit({ name: "reply.received", id: "msg-2" })).status(202).body().has("$.triggers", 0).has("$.unmatched", 1).has("$.hint", reason);
      const unmatched = (await owner.get(eventsPath, { params: { ...params, appId }, query: { status: "unmatched" } })).status(200).json<EventLog>();
      const [entry] = unmatched.events;
      if (unmatched.events.length !== 1 || entry?.id !== "msg-2" || entry.trigger !== null || entry.reason !== reason) {
        throw new Error(`unmatched: ${JSON.stringify(unmatched)}`);
      }
    });

    await ctx.step("cleanup: delete the trigger and the App", async () => {
      (await owner.del("/v1/workspaces/:projectId/triggers/:slug", { params: { ...params, slug } })).status(200);
      (await owner.del("/v1/workspaces/:projectId/apps/:appId", { params: { ...params, appId } })).status(200);
    });
  },
);
