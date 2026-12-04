/**
 * Change requests — git-backed CR lifecycle on a project. Maps to spec §… (CR-1..12).
 *
 * Scope: a fresh project has only `main` and no session branch, so we cannot
 * drive a real merge (that needs a session branch + a funded sandbox). We assert
 * the create-validation surface, the read endpoints, and the access boundaries —
 * all against real handlers. A bogus `head_ref` fails branch-tip resolution
 * (resolveBranchTip throws → 400). Unknown :crId → 404.
 */
import { ChangeRequestListSchema, ChangeRequestSchema } from "@kortix/api-contract";
import { assert } from "../core/expect";
import { flow } from "../core/flow";
import type { FlowContext } from "../core/types";
import { AgentPrincipalsWorld, assertDenial, git } from "../fixtures/agent-principals";
import { CliSandbox } from "../fixtures/cli";
import { serveFixtureRepoLocally } from "../fixtures/local-git";
import { setFeatureAsOperator } from "../fixtures/feature-flags";

const RANDOM_UUID = "00000000-0000-4000-a000-0000000000c1";

flow(
  "CR-1",
  { domain: "change-requests", tags: ["smoke"], routes: ["GET /v1/workspaces/:projectId/change-requests"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("OWNER lists change requests → 200 with the contract ChangeRequestList envelope", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/change-requests", { params: { projectId: p.id } });
      r.status(200).body().exists("$.change_requests").schema(ChangeRequestListSchema);
    });
    await ctx.step("invalid status filter → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/change-requests", { params: { projectId: p.id }, query: { status: "wizard" } });
      r.status(400);
    });
  },
);

flow(
  "CR-2",
  { domain: "change-requests", routes: ["POST /v1/workspaces/:projectId/change-requests"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("missing title → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/change-requests", { head_ref: "feature" }, { params: { projectId: p.id } });
      r.status(400);
    });
    await ctx.step("missing head_ref → 400", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/workspaces/:projectId/change-requests", { title: ctx.fixtures.name("cr") }, { params: { projectId: p.id } });
      r.status(400);
    });
    await ctx.step("base_ref == head_ref → 400", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests",
        { title: ctx.fixtures.name("cr"), head_ref: "main", base_ref: "main" },
        { params: { projectId: p.id } },
      );
      r.status(400);
    });
    await ctx.step("nonexistent head_ref → branch-tip resolution fails → 400/404/409", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests",
        { title: ctx.fixtures.name("cr"), head_ref: "ke2e/does-not-exist" },
        { params: { projectId: p.id } },
      );
      r.status([400, 404, 409]);
    });
  },
);

flow(
  "CR-3",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests/:crId"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("unknown crId → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/change-requests/:crId", { params: { projectId: p.id, crId: RANDOM_UUID } });
      r.status(404);
    });
  },
);

flow(
  "CR-4",
  { domain: "change-requests", routes: ["PATCH /v1/workspaces/:projectId/change-requests/:crId"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("patch unknown crId → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).patch(
        "/v1/workspaces/:projectId/change-requests/:crId",
        { title: "renamed" },
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(404);
    });
  },
);

flow(
  "CR-5",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests/:crId/diff"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("diff for unknown crId → 404", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/workspaces/:projectId/change-requests/:crId/diff", { params: { projectId: p.id, crId: RANDOM_UUID } });
      r.status(404);
    });
  },
);

flow(
  "CR-6",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests/:crId/merge-preview"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("merge-preview for unknown crId → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId/change-requests/:crId/merge-preview", {
        params: { projectId: p.id, crId: RANDOM_UUID },
      });
      r.status(404);
    });
  },
);

flow(
  "CR-7",
  { domain: "change-requests", routes: ["POST /v1/workspaces/:projectId/change-requests/:crId/merge"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("merge unknown crId → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/merge",
        {},
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(404);
    });
  },
);

flow(
  "CR-8",
  {
    domain: "change-requests",
    routes: [
      "POST /v1/workspaces/:projectId/change-requests/:crId/close",
      "POST /v1/workspaces/:projectId/change-requests/:crId/reopen",
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("close unknown crId → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/close",
        {},
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(404);
    });
    await ctx.step("reopen unknown crId → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/reopen",
        {},
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(404);
    });
  },
);

flow(
  "CR-11",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("NONMEMBER cannot list → 403/404", async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get("/v1/workspaces/:projectId/change-requests", { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step("NONMEMBER cannot create → 403/404", async () => {
      const r = await ctx.client.as(ctx.P.NONMEMBER).post(
        "/v1/workspaces/:projectId/change-requests",
        { title: "nope", head_ref: "feature" },
        { params: { projectId: p.id } },
      );
      r.status([403, 404]);
    });
  },
);

// KRTX-2316: the list is one page plus a cursor; the 500 ceiling refuses, it
// no longer clamps. Cursor completeness over real rows is the DB suite
// `integration-change-requests-list-filters` (a CR needs a session branch).
flow(
  "CR-13",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    const get = (query: Record<string, string>) =>
      ctx.client.as(ctx.P.OWNER).get("/v1/workspaces/:projectId/change-requests", { params: { projectId: p.id }, query });
    await ctx.step("no limit → 200 one page; the contract requires next_cursor (null on the last page)", async () => {
      const r = await get({});
      r.status(200).body().schema(ChangeRequestListSchema);
      const body = r.json<{ change_requests: unknown[]; next_cursor?: string | null }>();
      assert({
        kind: "body.has",
        description: "next_cursor is present, at most 50 rows",
        expected: "next_cursor key, ≤ 50 rows",
        actual: { keys: Object.keys(body), rows: body.change_requests.length },
        pass: "next_cursor" in body && body.change_requests.length <= 50,
      });
    });
    await ctx.step("limit=500 → 200; limit=501 → 400 (the ceiling refuses, it does not clamp)", async () => {
      (await get({ status: "all", limit: "500" })).status(200).body().schema(ChangeRequestListSchema);
      (await get({ status: "all", limit: "501" })).status(400);
    });
    await ctx.step("limit=0 and a word → 400; a cursor that is not a CR number → 400; a number cursor → 200", async () => {
      (await get({ limit: "0" })).status(400);
      (await get({ limit: "many" })).status(400);
      (await get({ cursor: "abc" })).status(400);
      (await get({ cursor: "1" })).status(200).body().has("$.next_cursor", null);
    });
  },
);

flow(
  "CR-12",
  { domain: "change-requests", routes: ["GET /v1/workspaces/:projectId/change-requests"] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("ANON cannot list → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get("/v1/workspaces/:projectId/change-requests", { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// CR-8b — request-changes (Review Center "request changes" on an open CR,
// change-requests.ts). `feedback` is validated BEFORE the CR lookup (so a missing feedback
// is 400 even against an unknown crId); an unknown crId is 404. A real CR
// needs a session branch + a funded sandbox this suite can't cheaply drive
// (see the file header), so — like CR-3..CR-8 — we assert the real validation
// + not-found boundaries against a fresh project with no CRs.
flow(
  "CR-8b",
  {
    domain: "change-requests",
    routes: ["POST /v1/workspaces/:projectId/change-requests/:crId/request-changes"],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step("missing feedback → 400", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/request-changes",
        {},
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(400);
    });
    await ctx.step("unknown crId (feedback present) → 404", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/request-changes",
        { feedback: "please fix the thing" },
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status(404);
    });
    await ctx.step("NONMEMBER → 403/404", async () => {
      const r = await ctx.client.as(ctx.P.NONMEMBER).post(
        "/v1/workspaces/:projectId/change-requests/:crId/request-changes",
        { feedback: "please fix the thing" },
        { params: { projectId: p.id, crId: RANDOM_UUID } },
      );
      r.status([403, 404]);
    });
  },
);

/**
 * CR-14 — a merge that carries another open request's commits marks that
 * request merged (KRTX-3371). Merging the top of a stack fast-forwards the
 * base past every request below it; those used to stay `open` forever while
 * `cr show` already said "Already at base".
 */
flow(
  "CR-14",
  {
    domain: "change-requests",
    requires: ["database"],
    routes: [
      "POST /v1/workspaces/:projectId/change-requests",
      "POST /v1/workspaces/:projectId/change-requests/:crId/merge",
      "GET /v1/workspaces/:projectId/change-requests/:crId",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the branches are pushed straight to the bare repository
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Client: PgClient } = await import("pg");
    const project = await ctx.fixtures.project({ managedGit: true });
    const params = { projectId: project.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const db = new PgClient({ connectionString: ctx.env.databaseUrl! });
    await db.connect();
    const work = mkdtempSync(join(tmpdir(), "ke2e-cr14-"));
    const open = async (head: string) => {
      const r = await owner.post("/v1/workspaces/:projectId/change-requests", { title: `ke2e ${head}`, head_ref: head }, { params });
      r.status([200, 201]);
      return r.json<{ change_request?: { cr_id: string; number: number }; cr_id?: string; number?: number }>();
    };
    const idOf = (created: Awaited<ReturnType<typeof open>>) => created.change_request ?? { cr_id: created.cr_id!, number: created.number! };
    try {
      let stackedLow = { cr_id: "", number: 0 };
      let stackedTop = { cr_id: "", number: 0 };
      let unrelated = { cr_id: "", number: 0 };
      await ctx.step("push a, b on top of a, and an unrelated c; open a request for each", async () => {
        const { rows } = await db.query("SELECT repo_url, default_branch FROM kortix.projects WHERE project_id = $1", [project.id]);
        const base = String(rows[0]?.default_branch || "main");
        const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe" });
        const commit = (file: string) => {
          writeFileSync(join(work, file), `${file}\n`);
          git("add", "-A");
          git("-c", "user.name=KE2E", "-c", "user.email=ke2e@kortix.invalid", "commit", "-qm", file);
        };
        git("clone", "-q", "--branch", base, String(rows[0]?.repo_url), ".");
        git("checkout", "-q", "-b", "ke2e-cr14-a");
        commit("a.txt");
        git("push", "-q", "origin", "ke2e-cr14-a");
        git("checkout", "-q", "-b", "ke2e-cr14-b");
        commit("b.txt");
        git("push", "-q", "origin", "ke2e-cr14-b");
        git("checkout", "-q", base);
        git("checkout", "-q", "-b", "ke2e-cr14-c");
        commit("c.txt");
        git("push", "-q", "origin", "ke2e-cr14-c");
        stackedLow = idOf(await open("ke2e-cr14-a"));
        stackedTop = idOf(await open("ke2e-cr14-b"));
        unrelated = idOf(await open("ke2e-cr14-c"));
      });

      await ctx.step("merging b names a's request in also_merged; a reads merged, c stays open", async () => {
        const merged = await owner.post(
          "/v1/workspaces/:projectId/change-requests/:crId/merge",
          {},
          { params: { ...params, crId: stackedTop.cr_id } },
        );
        merged.status(200).body().has("$.change_request.status", "merged");
        const result = merged.json<{ merge: { merge_commit_sha: string }; also_merged?: Array<{ number: number }> }>();
        const also = result.also_merged ?? [];
        if (JSON.stringify(also.map((cr) => cr.number)) !== JSON.stringify([stackedLow.number])) {
          throw new Error(`also_merged ${JSON.stringify(also)}, expected only #${stackedLow.number}`);
        }
        const read = (crId: string) => owner.get("/v1/workspaces/:projectId/change-requests/:crId", { params: { ...params, crId } });
        (await read(stackedLow.cr_id))
          .status(200)
          .body()
          .has("$.change_request.status", "merged")
          .has("$.change_request.merge_commit_sha", result.merge.merge_commit_sha);
        (await read(unrelated.cr_id)).status(200).body().has("$.change_request.status", "open");
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
      await db.end();
    }
  },
);

/**
 * CR-17 — a change request follows its head branch. An agent reported a
 * request whose `head_commit_sha` kept the commit before its last push while
 * the merge preview named the new one. A push another API process proxied
 * (or one made on the upstream) is not noted in this process's mirror, so
 * the request's reads ask the remote for the head. The merge records the
 * head commit it landed, never the row's cached one.
 */
flow(
  "CR-17",
  {
    domain: "change-requests",
    requires: ["database"],
    routes: [
      "POST /v1/workspaces/:projectId/change-requests",
      "GET /v1/workspaces/:projectId/change-requests/:crId",
      "GET /v1/workspaces/:projectId/change-requests/:crId/diff",
      "POST /v1/workspaces/:projectId/change-requests/:crId/merge",
      "POST /v1/workspaces/:projectId/cli-token",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the commits are pushed straight to the bare repository
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Client: PgClient } = await import("pg");
    const project = await ctx.fixtures.project({ managedGit: true });
    const params = { projectId: project.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const db = new PgClient({ connectionString: ctx.env.databaseUrl! });
    await db.connect();
    const work = mkdtempSync(join(tmpdir(), "ke2e-cr17-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe" }).toString().trim();
    const commit = (file: string) => {
      writeFileSync(join(work, file), `${file}\n`);
      git("add", "-A");
      git("-c", "user.name=KE2E", "-c", "user.email=ke2e@kortix.invalid", "commit", "-qm", file);
      return git("rev-parse", "HEAD");
    };
    const read = (crId: string) => owner.get("/v1/workspaces/:projectId/change-requests/:crId", { params: { ...params, crId } });
    let base = "main";
    let crId = "";
    try {
      await ctx.step("push one commit on a branch and open a change request: head_commit_sha is that commit", async () => {
        const { rows } = await db.query("SELECT repo_url, default_branch FROM kortix.projects WHERE project_id = $1", [project.id]);
        base = String(rows[0]?.default_branch || "main");
        git("clone", "-q", "--branch", base, String(rows[0]?.repo_url), ".");
        git("checkout", "-q", "-b", "ke2e-cr17");
        const first = commit("first.txt");
        git("push", "-q", "origin", "ke2e-cr17");
        const r = await owner.post("/v1/workspaces/:projectId/change-requests", { title: "ke2e cr17", head_ref: "ke2e-cr17" }, { params });
        r.status([200, 201]);
        const created = r.json<{ change_request?: { cr_id: string; head_commit_sha: string }; cr_id?: string; head_commit_sha?: string }>();
        const cr = created.change_request ?? { cr_id: created.cr_id!, head_commit_sha: created.head_commit_sha! };
        crId = cr.cr_id;
        if (cr.head_commit_sha !== first) throw new Error(`head_commit_sha ${cr.head_commit_sha}, pushed ${first}`);
      });

      await ctx.step("a second push the API did not proxy: the next read names the new head at once", async () => {
        const second = commit("second.txt");
        git("push", "-q", "origin", "ke2e-cr17");
        (await read(crId)).status(200).body().has("$.change_request.head_commit_sha", second);
      });

      await ctx.step("another push, then the real CLI `kortix cr show <number> --json` names the new head (both reporters read it this way)", async () => {
        const pushed = commit("cli.txt");
        git("push", "-q", "origin", "ke2e-cr17");
        const minted = await owner.post("/v1/workspaces/:projectId/cli-token", { name: ctx.fixtures.name("cr17") }, { params });
        minted.status(201);
        const cli = new CliSandbox("cr17");
        ctx.track("cli-sandbox", cli.cwd);
        try {
          const env = { KORTIX_TOKEN: minted.json<{ secret_key: string }>().secret_key, KORTIX_PROJECT_ID: project.id, KORTIX_API_URL: ctx.env.apiUrl };
          const shown = await cli.run(["cr", "show", "1", "--json"], { env });
          if (shown.exitCode !== 0) throw new Error(`kortix cr show exited ${shown.exitCode}: ${shown.all.slice(0, 300)}`);
          const out = JSON.parse(shown.stdout) as { change_request: { head_commit_sha: string }; merge_preview: { head_sha: string } | null };
          if (out.change_request.head_commit_sha !== pushed || out.merge_preview?.head_sha !== pushed) {
            throw new Error(`kortix cr show: head_commit_sha ${out.change_request.head_commit_sha}, merge_preview.head_sha ${out.merge_preview?.head_sha}, pushed ${pushed}`);
          }
        } finally {
          cli.dispose();
        }
      });

      await ctx.step("a third push and a moved base, merged with no read in between: the merged request names the head it landed, and its diff lists all three files", async () => {
        const third = commit("third.txt");
        git("push", "-q", "origin", "ke2e-cr17");
        git("checkout", "-q", base);
        commit("base-moved.txt");
        git("push", "-q", "origin", base);
        const merged = await owner.post("/v1/workspaces/:projectId/change-requests/:crId/merge", {}, { params: { ...params, crId } });
        merged.status(200).body().has("$.change_request.status", "merged").has("$.change_request.head_commit_sha", third);
        (await read(crId)).status(200).body().has("$.change_request.head_commit_sha", third);
        const diff = await owner.get("/v1/workspaces/:projectId/change-requests/:crId/diff", { params: { ...params, crId } });
        diff.status(200).body().has("$.head_sha", third);
        const files = (diff.json<{ files: Array<{ path: string }> }>().files ?? []).map((f) => f.path).sort();
        if (JSON.stringify(files) !== JSON.stringify(["cli.txt", "first.txt", "second.txt", "third.txt"])) {
          throw new Error(`merged diff lists ${JSON.stringify(files)}`);
        }
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
      await db.end();
    }
  },
);

// ── CR-15 / CR-16 — what a merge may land on the base branch ─────────────────
// Agent sessions come from the AGP fixture (tests/src/fixtures/agent-principals.ts):
// the local profile has no sandbox, so it reproduces the production token row.

/** A synthetic GitHub-shaped token, assembled at runtime so this file carries no scanner-flagged literal. */
const fakeGithubToken = (): string =>
  ["ghp", Array.from({ length: 36 }, (_, i) => "aB3dE5gH7jK9mN2pQ4sT6vW8yZ"[(i * 7) % 26]).join("")].join("_");

const crManifest = (connectors: string[], builderExtra: string[] = []) =>
  [
    "project:",
    "  name: example-org-cr-guard",
    "default_agent: kortix",
    "agents:",
    "  kortix: {}",
    "  builder:",
    `    kortix_permissions: ["project.read", "project.write", "project.gitops.read", "project.gitops.push", "project.gitops.merge", "project.agent.write"${builderExtra.map((p) => `, "${p}"`).join("")}]`,
    "  curator:",
    '    kortix_permissions: ["project.read", "project.write", "project.gitops.read", "project.gitops.push", "project.gitops.merge", "project.connector.write"]',
    ...(connectors.length ? ["connectors:"] : []),
    ...connectors.flatMap((slug) => [`  - slug: ${slug}`, "    provider: mcp", `    url: https://${slug}.example.test/mcp`]),
    "",
  ].join("\n");

const CR_GUARD_ROUTES = [
  "POST /v1/accounts/tokens",
  "GET /v1/accounts/:accountId/iam/agent-identities",
  "GET /v1/connectors/workspaces/:projectId/catalog",
  "GET /v1/git/:project/info/refs",
  "POST /v1/git/:project/git-upload-pack",
  "POST /v1/git/:project/git-receive-pack",
  "POST /v1/workspaces/:projectId/change-requests",
  "POST /v1/workspaces/:projectId/change-requests/:crId/merge",
  "GET /v1/workspaces/:projectId/change-requests/:crId",
];

/** A governed project served over the Git proxy, and the git helpers both flows use. */
async function crGuardWorld(
  ctx: FlowContext,
  label: string,
  opts: { enterprise?: boolean; connectors: string[]; builderExtra?: string[]; builderVisibility?: "private" | "project" },
) {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const team = await ctx.fixtures.team(opts.enterprise ? { enterprise: true } : undefined);
  const project = await team.project({ managedGit: true });
  const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
  await world.localRepoPath();
  await world.writeManifest(crManifest(opts.connectors, opts.builderExtra));
  const builder = await world.mintAgentSession({ agent: "builder", launcher: ctx.P.OWNER, visibility: opts.builderVisibility });
  const curator = await world.mintAgentSession({ agent: "curator", launcher: ctx.P.OWNER });
  const server = await serveFixtureRepoLocally(ctx, world.db, project.id, label);
  const work = await mkdtemp(join(tmpdir(), `ke2e-${label.toLowerCase()}-`));
  const remote = `${ctx.env.apiUrl.replace(/\/v1$/, "")}/v1/git/${project.id}`;
  const auth = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${builder.secret}` };
  const agentGit = (args: string[]) => git(args, { cwd: work, env: auth });
  await agentGit(["clone", remote, "."]);
  const params = { projectId: project.id };
  const crPath = "/v1/workspaces/:projectId/change-requests";
  return {
    team,
    project,
    world,
    builder,
    curator,
    work,
    params,
    agentGit,
    path: (file: string) => join(work, file),
    /** Start the builder's branch from the current main. */
    fromMain: async () => {
      await agentGit(["fetch", "-q", "origin", "main"]);
      await agentGit(["reset", "-q", "--hard", "origin/main"]);
    },
    /** Commit everything and force-push the builder's session branch. */
    pushBranch: async (message: string) => {
      await agentGit(["add", "-A"]);
      await agentGit(["-c", "user.name=builder", "-c", "user.email=builder@example.test", "commit", "-q", "-m", message]);
      await agentGit(["push", "-q", "-f", "origin", `HEAD:refs/heads/${builder.sessionId}`]);
    },
    openCr: async (title: string) => {
      const r = await builder.client.post(crPath, { title, head_ref: builder.sessionId }, { params });
      r.status(201);
      const body = r.json<{ cr_id: string; number: number }>();
      return { crId: String(body.cr_id), number: Number(body.number) };
    },
    merge: (client: { post: (typeof builder.client)["post"] }, crId: string, body: Record<string, unknown> = {}) =>
      client.post(`${crPath}/:crId/merge`, body, { params: { ...params, crId } }),
    readCr: (crId: string) => world.owner.get(`${crPath}/:crId`, { params: { ...params, crId } }),
    mainFile: async (file: string): Promise<string | null> => {
      await agentGit(["fetch", "-q", "origin", "main"]);
      return agentGit(["show", `origin/main:${file}`]).catch(() => null);
    },
    close: async () => {
      const { rm } = await import("node:fs/promises");
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(work, { recursive: true, force: true });
      await world.close();
    },
  };
}

/**
 * CR-15 — a merge needs the permission a direct connector write needs. A
 * customer reported an agent session that deleted a connector from
 * kortix.yaml; the change-request merge asked nothing about connectors, so a
 * principal refused `DELETE …/connectors/:slug` could land the same deletion
 * through a merge.
 */
flow(
  "CR-15",
  {
    domain: "change-requests",
    requires: ["database"],
    timeoutMs: 300_000,
    routes: [
      ...CR_GUARD_ROUTES,
      "POST /v1/accounts/:accountId/iam/roles",
      "POST /v1/accounts/:accountId/iam/policies",
      "DELETE /v1/connectors/projects/:projectId/connectors/:slug",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the manifest is committed straight to the bare repository
    const { readFile, writeFile } = await import("node:fs/promises");
    // A member reads, and so acts on, only the requests of sessions it may
    // open: `builder`'s session is visible to the workspace.
    const w = await crGuardWorld(ctx, "CR-15", { enterprise: true, connectors: ["desk", "crm", "ops"], builderVisibility: "project" });
    const owner = ctx.client.as(ctx.P.OWNER);
    const dropConnector = async (slug: string) => {
      const current = await readFile(w.path("kortix.yaml"), "utf8");
      const edited = current.replace(new RegExp(` {2}- slug: ${slug}\\n(?: {4}.*\\n)+`), "");
      if (edited === current) throw new Error(`kortix.yaml has no connector ${slug} to drop`);
      await writeFile(w.path("kortix.yaml"), edited);
    };
    const mainHas = async (slug: string) => (await w.mainFile("kortix.yaml"))?.includes(`slug: ${slug}`) ?? false;
    try {
      // A person whose custom role merges but does not write connectors.
      const merger = await w.team.addMember("member");
      await ctx.step("a custom role with project.gitops.merge and no project.connector.write is bound to a member", async () => {
        await w.team.grantProjectRole(w.project.id, merger.userId!, "member");
        const key = `crmerge_${w.team.id.replace(/-/g, "").slice(0, 10)}`;
        const role = await owner.post(
          "/v1/accounts/:accountId/iam/roles",
          { key, name: key, resourceType: "project", actions: ["project.read", "project.gitops.read", "project.gitops.merge"] },
          { params: { accountId: w.team.id } },
        );
        role.status(201);
        (await owner.post(
          "/v1/accounts/:accountId/iam/policies",
          { principalType: "member", principalId: merger.userId, roleId: role.json<{ role_id: string }>().role_id, scopeType: "project", scopeId: w.project.id },
          { params: { accountId: w.team.id } },
        )).status(201);
      });

      await ctx.step("control: `builder` (merge, no connector write) merges a README-only change request → 200", async () => {
        await writeFile(w.path("README.md"), "# example-org\n\nagent note\n");
        await w.pushBranch("docs: agent note");
        const cr = await w.openCr("Agent note");
        (await w.merge(w.builder.client, cr.crId)).status(200).body().has("$.change_request.status", "merged");
      });

      let dropDesk = { crId: "", number: 0 };
      await ctx.step("`builder` merging a change request that deletes connector desk → 403 agent_scope_insufficient (project.connector.write); main keeps desk", async () => {
        await w.fromMain();
        await dropConnector("desk");
        await w.pushBranch("connectors: drop desk");
        dropDesk = await w.openCr("Drop desk");
        assertDenial(await w.merge(w.builder.client, dropDesk.crId), "agent_scope_insufficient", "project.connector.write");
        if (!(await mainHas("desk"))) throw new Error("a refused merge removed desk from main");
      });

      await ctx.step("`curator` (merge + project.connector.write) merges the same change request → 200; main no longer has desk", async () => {
        (await w.merge(w.curator.client, dropDesk.crId)).status(200).body().has("$.change_request.status", "merged");
        if (await mainHas("desk")) throw new Error("main still declares desk after the merge");
      });

      await ctx.step("control: the member merges a README-only change request → 200", async () => {
        await w.fromMain();
        await writeFile(w.path("README.md"), "# example-org\n\nsecond note\n");
        await w.pushBranch("docs: second note");
        const cr = await w.openCr("Second note");
        // IAM caches refresh within 15 s: a fresh policy can answer 403 first.
        const deadline = Date.now() + 20_000;
        let r = await w.merge(ctx.client.as(merger), cr.crId);
        while (r.statusCode === 403 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          r = await w.merge(ctx.client.as(merger), cr.crId);
        }
        r.status(200).body().has("$.change_request.status", "merged");
      });

      let dropCrm = { crId: "", number: 0 };
      await ctx.step("the member is refused the direct delete of crm → 403 (project.connector.write)", async () => {
        const r = await ctx.client.as(merger).del("/v1/connectors/projects/:projectId/connectors/:slug", { params: { ...w.params, slug: "crm" } });
        r.status(403).body().has("$.action", "project.connector.write");
      });

      await ctx.step("the member merging a change request that deletes crm → 403 project_role_insufficient (project.connector.write); main keeps crm", async () => {
        await w.fromMain();
        await dropConnector("crm");
        await w.pushBranch("connectors: drop crm");
        dropCrm = await w.openCr("Drop crm");
        const r = await w.merge(ctx.client.as(merger), dropCrm.crId);
        r.status(403).body().has("$.action", "project.connector.write");
        if (!(await mainHas("crm"))) throw new Error("a refused merge removed crm from main");
      });

      await ctx.step("the owner merges the same change request → 200; main no longer has crm", async () => {
        (await w.merge(owner, dropCrm.crId)).status(200).body().has("$.change_request.status", "merged");
        if (await mainHas("crm")) throw new Error("main still declares crm after the merge");
      });
    } finally {
      await w.close();
    }
  },
);

/**
 * CR-16 — a merge never lands a key a change adds. A customer reported an
 * agent session that committed a hard-coded API key into the workspace
 * repository. The merge refuses a change whose commits add a provider-shaped
 * key: 409 with file, line, commit and rule, never the value. A person may
 * merge anyway; an agent session may not.
 */
flow(
  "CR-16",
  {
    domain: "change-requests",
    requires: ["database"],
    timeoutMs: 300_000,
    routes: [
      ...CR_GUARD_ROUTES,
      "POST /v1/accounts/:accountId/iam/service-accounts",
      "POST /v1/accounts/:accountId/iam/assignments",
      "POST /v1/workspaces/:workspaceId/tokens",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the manifest is committed straight to the bare repository
    const { mkdir, writeFile } = await import("node:fs/promises");
    const w = await crGuardWorld(ctx, "CR-16", { enterprise: true, connectors: [] });
    const owner = ctx.client.as(ctx.P.OWNER);
    const token = fakeGithubToken();
    const cli = new CliSandbox("cr16");
    const agentEnv = { KORTIX_TOKEN: w.builder.secret, KORTIX_PROJECT_ID: w.project.id, KORTIX_API_URL: ctx.env.apiUrl };
    const noValue = (text: string) => {
      if (text.includes(token) || text.includes(token.slice(4, 16))) throw new Error(`the response carries the token: ${text.slice(0, 300)}`);
    };
    let leak = { crId: "", number: 0 };
    let headCommit = "";
    try {
      await ctx.step("`builder` pushes src/config.ts with a hard-coded GitHub token and opens a change request", async () => {
        await mkdir(w.path("src"), { recursive: true });
        await writeFile(w.path("src/config.ts"), `// config\nexport const GITHUB_TOKEN = '${token}';\n`);
        await w.pushBranch("feat: config");
        headCommit = (await w.agentGit(["rev-parse", "HEAD"])).trim();
        leak = await w.openCr("Add config");
      });

      await ctx.step("`builder` merges it → 409 CR_SECRET_DETECTED naming src/config.ts:2, the commit and github_token, never the value; main unchanged", async () => {
        const r = await w.merge(w.builder.client, leak.crId);
        r.status(409).body().has("$.code", "CR_SECRET_DETECTED").has("$.findings_total", 1);
        const body = r.json<{ findings: Array<Record<string, unknown>>; remediation: string }>();
        const expected = [{ commit: headCommit.slice(0, 12), file: "src/config.ts", line: 2, rule: "github_token", label: "GitHub token" }];
        if (JSON.stringify(body.findings) !== JSON.stringify(expected)) throw new Error(`findings ${JSON.stringify(body.findings)}`);
        if (!body.remediation.includes("kortix secrets request <NAME>")) throw new Error(`remediation ${body.remediation}`);
        noValue(r.text());
        if ((await w.mainFile("src/config.ts")) !== null) throw new Error("a refused merge landed src/config.ts");
      });

      await ctx.step("`builder` asks to override (allow_secrets: true) → 403 CR_SECRET_OVERRIDE_REFUSED; main unchanged", async () => {
        const r = await w.merge(w.builder.client, leak.crId, { allow_secrets: true });
        r.status(403).body().has("$.code", "CR_SECRET_OVERRIDE_REFUSED");
        noValue(r.text());
        if ((await w.mainFile("src/config.ts")) !== null) throw new Error("a refused override landed src/config.ts");
      });

      await ctx.step("a service account with the manager role asks to override → 403 CR_SECRET_OVERRIDE_REFUSED: automation is not a person", async () => {
        const created = await owner.post(
          "/v1/accounts/:accountId/iam/service-accounts",
          { name: ctx.fixtures.name("cr16-sa"), description: "CI" },
          { params: { accountId: w.team.id } },
        );
        created.status(201);
        const sa = ctx.client.withBearer(created.json<{ secret: string }>().secret, "service-account");
        (await owner.post(
          "/v1/accounts/:accountId/iam/assignments",
          { principal_type: "service_account", principal_id: created.json<{ service_account_id: string }>().service_account_id, role_key: "manager", scope_type: "project", scope_id: w.project.id },
          { params: { accountId: w.team.id } },
        )).status(201);
        // IAM verdicts are cached for up to 15 s: the first calls can answer a role 403.
        const deadline = Date.now() + 30_000;
        let r = await w.merge(sa, leak.crId, { allow_secrets: true });
        while (r.json<{ code?: string }>()?.code !== "CR_SECRET_OVERRIDE_REFUSED" && r.statusCode !== 200 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          r = await w.merge(sa, leak.crId, { allow_secrets: true });
        }
        r.status(403).body().has("$.code", "CR_SECRET_OVERRIDE_REFUSED");
        if ((await w.mainFile("src/config.ts")) !== null) throw new Error("a service account override landed src/config.ts");
      });

      await ctx.step("the owner's key bound to this workspace asks to override → 403 CR_SECRET_OVERRIDE_REFUSED: only an unbound personal key or a browser session is the person", async () => {
        const minted = await owner.post("/v1/workspaces/:workspaceId/tokens", { name: ctx.fixtures.name("cr16-bound") }, { params: { workspaceId: w.project.id } });
        minted.status(201);
        const bound = ctx.client.withBearer(minted.json<{ secret_key: string }>().secret_key, "workspace-key");
        const r = await w.merge(bound, leak.crId, { allow_secrets: true });
        r.status(403).body().has("$.code", "CR_SECRET_OVERRIDE_REFUSED");
        if ((await w.mainFile("src/config.ts")) !== null) throw new Error("a workspace-bound key override landed src/config.ts");
      });

      await ctx.step("the real CLI as the agent: `kortix cr merge <n>` exits 1 and names src/config.ts:2 and `kortix secrets request`, never the value", async () => {
        const res = await cli.run(["cr", "merge", String(leak.number)], { env: agentEnv });
        if (res.exitCode !== 1) throw new Error(`exit ${res.exitCode}: ${res.stdout}${res.stderr}`);
        if (!res.stderr.includes("src/config.ts:2 (GitHub token") || !res.stderr.includes("kortix secrets request")) {
          throw new Error(`stderr: ${res.stderr}`);
        }
        noValue(res.stdout + res.stderr);
      });

      await ctx.step("deleting the token in a later commit does not clear it: the merge carries the first commit → 409 still", async () => {
        await writeFile(w.path("src/config.ts"), "// config\nexport const GITHUB_TOKEN = process.env.GITHUB_TOKEN;\n");
        await w.pushBranch("fix: read the token from the environment");
        const r = await w.merge(w.builder.client, leak.crId);
        r.status(409).body().has("$.code", "CR_SECRET_DETECTED").has("$.findings[0].commit", headCommit.slice(0, 12));
      });

      await ctx.step("the owner merges without the override → 409; with allow_secrets → 200, and the change request records who overrode which finding", async () => {
        (await w.merge(owner, leak.crId)).status(409).body().has("$.code", "CR_SECRET_DETECTED");
        (await w.merge(owner, leak.crId, { allow_secrets: true })).status(200).body().has("$.change_request.status", "merged");
        const read = await w.readCr(leak.crId);
        read
          .status(200)
          .body()
          .has("$.change_request.metadata.secret_override.by", ctx.P.OWNER.userId)
          .has("$.change_request.metadata.secret_override.findings_total", 1)
          .has("$.change_request.metadata.secret_override.findings[0].file", "src/config.ts");
        noValue(read.text());
      });

      await ctx.step("control: `builder` merges a clean change request → 200", async () => {
        await w.fromMain();
        await writeFile(w.path("README.md"), "# example-org\n\nclean note\n");
        await w.pushBranch("docs: clean note");
        const cr = await w.openCr("Clean note");
        (await w.merge(w.builder.client, cr.crId)).status(200).body().has("$.change_request.status", "merged");
      });

      let unread = { crId: "", number: 0 };
      await ctx.step("a change request the check cannot read in full (an octopus merge, no key) → `builder` gets 409 CR_SECRET_SCAN_INCOMPLETE, and 403 with allow_secrets", async () => {
        await w.fromMain();
        for (const side of ["side-a", "side-b"]) {
          await w.agentGit(["checkout", "-q", "-b", side, "origin/main"]);
          await writeFile(w.path(`${side}.md`), `${side}\n`);
          await w.agentGit(["add", "-A"]);
          await w.agentGit(["-c", "user.name=builder", "-c", "user.email=builder@example.test", "commit", "-q", "-m", side]);
        }
        await w.agentGit(["checkout", "-q", "-B", "octopus", "origin/main"]);
        await w.agentGit(["-c", "user.name=builder", "-c", "user.email=builder@example.test", "merge", "-q", "--no-ff", "--no-edit", "side-a", "side-b"]);
        await w.agentGit(["push", "-q", "-f", "origin", `HEAD:refs/heads/${w.builder.sessionId}`]);
        unread = await w.openCr("Octopus");
        (await w.merge(w.builder.client, unread.crId))
          .status(409)
          .body()
          .has("$.code", "CR_SECRET_SCAN_INCOMPLETE")
          .has("$.unscanned", "an octopus merge")
          .has("$.findings_total", 0);
        (await w.merge(w.builder.client, unread.crId, { allow_secrets: true })).status(403).body().has("$.code", "CR_SECRET_OVERRIDE_REFUSED");
        if ((await w.mainFile("side-a.md")) !== null) throw new Error("a refused merge landed side-a.md");
      });

      await ctx.step("the owner merges it without allow_secrets → 200; the change request records metadata.secret_scan_skipped with the reason and who", async () => {
        (await w.merge(owner, unread.crId)).status(200).body().has("$.change_request.status", "merged");
        (await w.readCr(unread.crId))
          .status(200)
          .body()
          .has("$.change_request.metadata.secret_scan_skipped.reason", "an octopus merge")
          .has("$.change_request.metadata.secret_scan_skipped.by", ctx.P.OWNER.userId);
        if ((await w.mainFile("side-a.md")) === null) throw new Error("main lacks the merged octopus change");
      });
    } finally {
      cli.dispose();
      await w.close();
    }
  },
);

/**
 * CR-18 — an agent's change request merges by itself (Config Volume P1.3).
 * With the project flag `change_request_automerge` on, a change request an
 * agent session opens merges right after create, and after each push to its
 * branch through the Git proxy, when the agent holds
 * `project.config.automerge`. A check that needs a person keeps it open and
 * the response names the check. With the flag off nothing changes.
 */
flow(
  "CR-18",
  {
    domain: "change-requests",
    requires: ["database"],
    timeoutMs: 300_000,
    routes: [...CR_GUARD_ROUTES, "PUT /v1/admin/api/projects/:id/features"],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the manifest is committed straight to the bare repository
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const w = await crGuardWorld(ctx, "CR-18", { connectors: [], builderExtra: ["project.config.automerge"] });
    const builderAccount = await w.world.serviceAccountId("builder");
    const curatorWork = await mkdtemp(join(tmpdir(), "ke2e-cr18-curator-"));
    const curatorGit = (args: string[]) =>
      git(args, {
        cwd: curatorWork,
        env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${w.curator.secret}` },
      });
    const crPath = "/v1/workspaces/:projectId/change-requests";
    type Cr = { cr_id: string; number: number; status: string; merged_by: string | null; merge_mode?: string; auto_merge?: { status: string; code: string | null; reason: string | null; agent: string | null } };
    const open = async (client: typeof w.builder.client, head: string, title: string) => {
      const r = await client.post(crPath, { title, head_ref: head }, { params: w.params });
      r.status(201);
      return r.json<Cr>();
    };
    const manifest = crManifest([], ["project.config.automerge"]);
    let held: Cr | null = null;
    try {
      await ctx.step("the platform operator turns change_request_automerge on → 200", async () => {
        const r = await setFeatureAsOperator(ctx, w.project.id, "change_request_automerge", true);
        if (r.enabled !== true) throw new Error(`flag ${JSON.stringify(r)}`);
      });

      await ctx.step("`builder` (holds project.config.automerge) pushes and opens a change request → 201 merged, merge_mode auto, merged_by its service account; main has the file", async () => {
        await w.fromMain();
        await writeFile(w.path("notes-auto.md"), "merged by itself\n");
        await w.pushBranch("docs: auto");
        const cr = await open(w.builder.client, w.builder.sessionId, "Auto");
        if (cr.status !== "merged" || cr.merge_mode !== "auto" || cr.merged_by !== builderAccount || cr.auto_merge?.status !== "merged") {
          throw new Error(`not auto-merged: ${JSON.stringify(cr)}`);
        }
        (await w.readCr(cr.cr_id)).status(200).body().has("$.change_request.status", "merged").has("$.change_request.merge_mode", "auto");
        if ((await w.mainFile("notes-auto.md")) !== "merged by itself\n") throw new Error("main lacks notes-auto.md");
      });

      await ctx.step("`curator` (no project.config.automerge) pushes and opens → 201 open, auto_merge.code CR_AUTOMERGE_NOT_PERMITTED naming the permission; main unchanged", async () => {
        await curatorGit(["clone", "-q", `${ctx.env.apiUrl.replace(/\/v1$/, "")}/v1/git/${w.project.id}`, "."]);
        await writeFile(join(curatorWork, "notes-curator.md"), "needs review\n");
        await curatorGit(["add", "-A"]);
        await curatorGit(["-c", "user.name=curator", "-c", "user.email=curator@example.test", "commit", "-q", "-m", "docs: curator"]);
        await curatorGit(["push", "-q", "origin", `HEAD:refs/heads/${w.curator.sessionId}`]);
        const cr = await open(w.curator.client, w.curator.sessionId, "Curator");
        if (cr.status !== "open" || cr.auto_merge?.code !== "CR_AUTOMERGE_NOT_PERMITTED" || !cr.auto_merge.reason?.includes("project.config.automerge")) {
          throw new Error(`not held: ${JSON.stringify(cr)}`);
        }
        if ((await w.mainFile("notes-curator.md")) !== null) throw new Error("a held change request landed on main");
      });

      await ctx.step("`builder` opens a change request with an invalid kortix.yaml → 201 open, auto_merge.code MANIFEST_INVALID; main unchanged", async () => {
        await w.fromMain();
        await writeFile(w.path("kortix.yaml"), manifest.replace("  kortix: {}", "  kortix:\n    model: 42"));
        await writeFile(w.path("notes-fixed.md"), "fixed on the next push\n");
        await w.pushBranch("feat: broken manifest");
        held = await open(w.builder.client, w.builder.sessionId, "Fix later");
        if (held.status !== "open" || held.auto_merge?.code !== "MANIFEST_INVALID") throw new Error(`not held: ${JSON.stringify(held)}`);
        if ((await w.mainFile("notes-fixed.md")) !== null) throw new Error("an invalid manifest landed on main");
      });

      await ctx.step("`builder` pushes the fix through the Git proxy → the open change request merges by itself, with no merge call; main has the file", async () => {
        await writeFile(w.path("kortix.yaml"), manifest);
        await w.pushBranch("fix: manifest");
        // The proxy runs auto-merge after the push answers: poll the read-back
        // (it says `checking` while the run holds the request).
        const deadline = Date.now() + 10_000;
        let status = "";
        while (Date.now() < deadline) {
          const r = await w.readCr(held!.cr_id);
          status = r.json<{ change_request: Cr }>().change_request.status;
          if (status === "merged") break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (status !== "merged") throw new Error(`still ${status} 10 s after the push`);
        (await w.readCr(held!.cr_id)).status(200).body().has("$.change_request.merge_mode", "auto").has("$.change_request.auto_merge.status", "merged");
        if ((await w.mainFile("notes-fixed.md")) !== "fixed on the next push\n") throw new Error("main lacks notes-fixed.md");
      });

      await ctx.step("the operator turns the flag off; `builder` opens a change request → 201 open with no auto_merge and no merge_mode", async () => {
        await setFeatureAsOperator(ctx, w.project.id, "change_request_automerge", false);
        await w.fromMain();
        await writeFile(w.path("notes-off.md"), "flag off\n");
        await w.pushBranch("docs: flag off");
        const cr = await open(w.builder.client, w.builder.sessionId, "Flag off");
        if (cr.status !== "open" || "auto_merge" in cr || "merge_mode" in cr) throw new Error(`flag off changed the response: ${JSON.stringify(cr)}`);
        if ((await w.mainFile("notes-off.md")) !== null) throw new Error("flag off merged");
      });
    } finally {
      await setFeatureAsOperator(ctx, w.project.id, "change_request_automerge", null).catch(() => undefined);
      await rm(curatorWork, { recursive: true, force: true });
      await w.close();
    }
  },
);

/**
 * CR-19 — an agent session's change request that it can fix itself is refused
 * at create (Config Volume P1.4). With the project flag
 * `change_request_lifecycle` on, a request an agent session opens from its own
 * branch answers 422 `MANIFEST_INVALID` when the kortix.yaml the merge would
 * land does not validate, and 409 `MERGE_CONFLICT` when the branch conflicts
 * with main. No request is written. After the fix the same create answers 201.
 * A person's create never runs these checks, and with the flag off both
 * mistakes create a request.
 */
flow(
  "CR-19",
  {
    domain: "change-requests",
    requires: ["database"],
    timeoutMs: 300_000,
    routes: [
      ...CR_GUARD_ROUTES,
      "PUT /v1/admin/api/projects/:id/features",
      "GET /v1/workspaces/:projectId/change-requests",
      "POST /v1/workspaces/:projectId/change-requests/:crId/close",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the manifest is committed straight to the bare repository
    const { writeFile } = await import("node:fs/promises");
    const w = await crGuardWorld(ctx, "CR-19", { connectors: [] });
    const cli = new CliSandbox("cr19-cli");
    const agentEnv = { KORTIX_TOKEN: w.builder.secret, KORTIX_PROJECT_ID: w.project.id, KORTIX_API_URL: ctx.env.apiUrl };
    const cliOpen = (title: string) => cli.run(["cr", "open", "--head", w.builder.sessionId, "--title", title], { env: agentEnv });
    const crPath = "/v1/workspaces/:projectId/change-requests";
    const head = w.builder.sessionId;
    const manifest = crManifest([]);
    const invalid = manifest.replace("  kortix: {}", "  kortix:\n    model: 42");
    type Cr = { cr_id: string; number: number; status: string };
    type Refusal = { error: string; code: string; issues?: Array<{ path: string; message: string }>; issue_count?: number; conflicts?: string[] };
    const open = (client: typeof w.builder.client, title: string) => client.post(crPath, { title, head_ref: head }, { params: w.params });
    /** The change requests the builder's session opened, every status. */
    const sessionRequests = async () => {
      const r = await w.world.owner.get(crPath, { params: w.params, query: { origin_session_id: head } });
      r.status(200);
      return r.json<{ change_requests: Cr[] }>().change_requests;
    };
    const close = async (crId: string) => (await w.world.owner.post(`${crPath}/:crId/close`, {}, { params: { ...w.params, crId } })).status(200);
    const commitAll = async (message: string) => {
      await w.agentGit(["add", "-A"]);
      await w.agentGit(["-c", "user.name=builder", "-c", "user.email=builder@example.test", "commit", "-q", "-m", message]);
    };
    let oldMain = "";
    try {
      await ctx.step("the platform operator turns change_request_lifecycle on → 200", async () => {
        const r = await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", true);
        if (r.enabled !== true) throw new Error(`flag ${JSON.stringify(r)}`);
      });

      await ctx.step("`builder` pushes a kortix.yaml that does not validate and opens a change request → 422 MANIFEST_INVALID with the issues and the fix; no request is written", async () => {
        await w.fromMain();
        oldMain = (await w.agentGit(["rev-parse", "HEAD"])).trim();
        await writeFile(w.path("kortix.yaml"), invalid);
        await writeFile(w.path("notes.md"), "one\n");
        await w.pushBranch("feat: notes and a broken manifest");
        const before = (await sessionRequests()).length;
        const r = await open(w.builder.client, "Broken manifest");
        r.status(422).body().has("$.code", "MANIFEST_INVALID");
        const body = r.json<Refusal>();
        if (!body.issues?.some((issue) => issue.path.includes("kortix")) || (body.issue_count ?? 0) < 1) throw new Error(`no issue names the agent: ${JSON.stringify(body)}`);
        if (!body.error.includes("fix it on your branch, push, and open the change request again")) throw new Error(`no fix in: ${body.error}`);
        if ((await sessionRequests()).length !== before) throw new Error("a refused create wrote a request");
      });

      await ctx.step("the real CLI as the agent: `kortix cr open` on the same branch exits 1 and prints the sentence and the issue; no request is written", async () => {
        const before = (await sessionRequests()).length;
        const res = await cliOpen("Broken manifest");
        if (res.exitCode !== 1) throw new Error(`exit ${res.exitCode}: ${res.all.slice(0, 500)}`);
        if (!res.stderr.includes("HTTP 422: ") || !res.stderr.includes("fix it on your branch, push, and open the change request again")) throw new Error(`stderr: ${res.stderr}`);
        if (!/agents\.kortix\.model: /.test(res.stderr)) throw new Error(`no issue line: ${res.stderr}`);
        if (res.stdout.includes("Opened")) throw new Error(`stdout: ${res.stdout}`);
        if ((await sessionRequests()).length !== before) throw new Error("a refused create wrote a request");
      });

      await ctx.step("`builder` fixes kortix.yaml, pushes and opens again → 201 open; OWNER merges it → main has notes.md", async () => {
        await writeFile(w.path("kortix.yaml"), manifest);
        await w.pushBranch("fix: manifest");
        const r = await open(w.builder.client, "Notes");
        r.status(201).body().has("$.status", "open");
        (await w.merge(w.world.owner, r.json<Cr>().cr_id)).status(200);
        if ((await w.mainFile("notes.md")) !== "one\n") throw new Error("main lacks notes.md");
      });

      await ctx.step("`builder` rebuilds its branch from the earlier main with its own notes.md and opens → 409 MERGE_CONFLICT naming notes.md and the fix; no request is written", async () => {
        await w.agentGit(["reset", "-q", "--hard", oldMain]);
        await writeFile(w.path("notes.md"), "two\n");
        await w.pushBranch("docs: notes two");
        const before = (await sessionRequests()).length;
        const r = await open(w.builder.client, "Conflict");
        r.status(409).body().has("$.code", "MERGE_CONFLICT");
        const body = r.json<Refusal>();
        if (JSON.stringify(body.conflicts) !== JSON.stringify(["notes.md"])) throw new Error(`conflicts ${JSON.stringify(body)}`);
        if (!body.error.includes("resolve these files, push, and open the change request again")) throw new Error(`no fix in: ${body.error}`);
        if ((await sessionRequests()).length !== before) throw new Error("a refused create wrote a request");
      });

      await ctx.step("the real CLI as the agent: `kortix cr open` on the conflicting branch exits 1 and prints the sentence, then notes.md; no request is written", async () => {
        const before = (await sessionRequests()).length;
        const res = await cliOpen("Conflict");
        if (res.exitCode !== 1) throw new Error(`exit ${res.exitCode}: ${res.all.slice(0, 500)}`);
        if (!res.stderr.includes("HTTP 409: ") || !res.stderr.includes("resolve these files, push, and open the change request again")) throw new Error(`stderr: ${res.stderr}`);
        if (!res.stderr.split("\n").some((line) => line.trim() === "notes.md")) throw new Error(`no file line: ${res.stderr}`);
        if ((await sessionRequests()).length !== before) throw new Error("a refused create wrote a request");
      });

      await ctx.step("OWNER opens a change request from the same conflicting branch → 201 open: a person's create runs no check", async () => {
        const r = await open(w.world.owner, "Person");
        r.status(201).body().has("$.status", "open");
        await close(r.json<Cr>().cr_id);
      });

      await ctx.step("`builder` merges main into its branch, resolves notes.md, pushes and opens again with the real CLI → exit 0, Opened CR, one open request", async () => {
        await w.agentGit(["fetch", "-q", "origin", "main"]);
        await git(["-c", "user.name=builder", "-c", "user.email=builder@example.test", "merge", "origin/main"], { cwd: w.work, expectFailure: true });
        await writeFile(w.path("notes.md"), "one\ntwo\n");
        await commitAll("merge main");
        await w.agentGit(["push", "-q", "origin", `HEAD:refs/heads/${head}`]);
        const res = await cliOpen("Resolved");
        if (res.exitCode !== 0 || !res.stdout.includes("Opened CR #")) throw new Error(`exit ${res.exitCode}: ${res.all.slice(0, 500)}`);
        const resolved = (await sessionRequests()).filter((cr) => cr.status === "open");
        if (resolved.length !== 1) throw new Error(`open requests ${JSON.stringify(resolved)}`);
        await close(resolved[0]!.cr_id);
      });

      await ctx.step("the operator turns the flag off; `builder` opens with a kortix.yaml that does not validate → 201 open", async () => {
        await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", false);
        await w.fromMain();
        await writeFile(w.path("kortix.yaml"), invalid);
        await writeFile(w.path("notes-off.md"), "flag off\n");
        await w.pushBranch("feat: broken manifest, flag off");
        const r = await open(w.builder.client, "Flag off, broken manifest");
        r.status(201).body().has("$.status", "open");
        await close(r.json<Cr>().cr_id);
      });

      await ctx.step("with the flag off, `builder` opens a branch that conflicts with main → 201 open", async () => {
        await w.agentGit(["reset", "-q", "--hard", oldMain]);
        await writeFile(w.path("notes.md"), "three\n");
        await w.pushBranch("docs: notes three");
        const r = await open(w.builder.client, "Flag off, conflict");
        r.status(201).body().has("$.status", "open");
        await close(r.json<Cr>().cr_id);
      });
    } finally {
      await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", null).catch(() => undefined);
      cli.dispose();
      await w.close();
    }
  },
);

/**
 * CR-20 — a merged change request reverts (Config Volume P1.6). The revert
 * adds one commit to the base branch that takes back exactly what the merge
 * brought in, on top of the branch as it is now: a later commit stays. The
 * request keeps `status: "merged"` and gains its `revert` record. A revert
 * needs the merge permission, happens once, and a revert that conflicts with
 * later commits writes nothing.
 */
flow(
  "CR-20",
  {
    domain: "change-requests",
    requires: ["database"],
    routes: [
      "POST /v1/workspaces/:projectId/change-requests",
      "POST /v1/workspaces/:projectId/change-requests/:crId/merge",
      "POST /v1/workspaces/:projectId/change-requests/:crId/revert",
      "GET /v1/workspaces/:projectId/change-requests/:crId",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the commits are pushed straight to the bare repository
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Client: PgClient } = await import("pg");
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    // A person who reads the workspace but holds no project.gitops.merge.
    const member = await team.addMember("member");
    await team.grantProjectRole(project.id, member.userId!, "member");
    const params = { projectId: project.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const db = new PgClient({ connectionString: ctx.env.databaseUrl! });
    await db.connect();
    const work = mkdtempSync(join(tmpdir(), "ke2e-cr20-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe" }).toString().trim();
    const commit = (files: Record<string, string>, message: string) => {
      for (const [file, content] of Object.entries(files)) writeFileSync(join(work, file), content);
      git("add", "-A");
      git("-c", "user.name=KE2E", "-c", "user.email=ke2e@kortix.invalid", "commit", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    let base = "main";
    /** Main's tip on the workspace repository. */
    const mainTip = () => {
      git("fetch", "-q", "origin", base);
      return git("rev-parse", `origin/${base}`);
    };
    /** A file on main's tip, byte for byte; null when main has no such file. */
    const onMain = (file: string): string | null => {
      git("fetch", "-q", "origin", base);
      try {
        return execFileSync("git", ["show", `origin/${base}:${file}`], { cwd: work, stdio: "pipe" }).toString();
      } catch {
        return null;
      }
    };
    /** Start a local branch from main's tip. */
    const fromMain = (branch: string) => {
      git("fetch", "-q", "origin", base);
      git("checkout", "-q", "-B", branch, `origin/${base}`);
    };
    const crPath = "/v1/workspaces/:projectId/change-requests";
    const open = async (head: string) => {
      const r = await owner.post(crPath, { title: `ke2e ${head}`, head_ref: head }, { params });
      r.status([200, 201]);
      const created = r.json<{ change_request?: { cr_id: string; number: number }; cr_id?: string; number?: number }>();
      return created.change_request ?? { cr_id: created.cr_id!, number: created.number! };
    };
    const merge = async (crId: string) => {
      const r = await owner.post(`${crPath}/:crId/merge`, {}, { params: { ...params, crId } });
      r.status(200).body().has("$.change_request.status", "merged");
      return r.json<{ merge: { merge_commit_sha: string } }>().merge.merge_commit_sha;
    };
    const revert = (client: typeof owner, crId: string) => client.post(`${crPath}/:crId/revert`, {}, { params: { ...params, crId } });
    const read = (crId: string) => owner.get(`${crPath}/:crId`, { params: { ...params, crId } });
    const revertRecordOf = async (crId: string) =>
      (await read(crId)).json<{ change_request: { revert?: unknown } }>().change_request.revert;
    try {
      let seedReadme = "";
      await ctx.step("clone the workspace repository and read README.md on main", async () => {
        const { rows } = await db.query("SELECT repo_url, default_branch FROM kortix.projects WHERE project_id = $1", [project.id]);
        base = String(rows[0]?.default_branch || "main");
        git("clone", "-q", "--branch", base, String(rows[0]?.repo_url), ".");
        seedReadme = onMain("README.md") ?? "";
        if (!seedReadme) throw new Error("main has no README.md to change");
        if (onMain("notes.md") !== null) throw new Error("main already has notes.md");
      });

      const editedReadme = () => `${seedReadme}\nA line the revert takes back.\n`;
      let docs = { cr_id: "", number: 0 };
      let mergeSha = "";
      await ctx.step("push a branch that edits README.md and adds notes.md, open a change request and merge it → 200; main has both changes", async () => {
        fromMain("ke2e-cr20-docs");
        commit({ "README.md": editedReadme(), "notes.md": "notes\n" }, "docs: notes");
        git("push", "-q", "origin", "ke2e-cr20-docs");
        docs = await open("ke2e-cr20-docs");
        mergeSha = await merge(docs.cr_id);
        if (onMain("README.md") !== editedReadme()) throw new Error("main lacks the README.md edit after the merge");
        if (onMain("notes.md") !== "notes\n") throw new Error("main lacks notes.md after the merge");
      });

      let laterSha = "";
      await ctx.step("a later, unrelated commit lands on main (later.txt)", async () => {
        fromMain(base);
        laterSha = commit({ "later.txt": "later\n" }, "later: unrelated");
        git("push", "-q", "origin", base);
        if (mainTip() !== laterSha) throw new Error("main is not at the later commit");
      });

      await ctx.step("a member without project.gitops.merge reverts the request → 403 (project.gitops.merge); main and the request unchanged", async () => {
        (await revert(ctx.client.as(member), docs.cr_id)).status(403).body().has("$.action", "project.gitops.merge");
        if (mainTip() !== laterSha) throw new Error("a refused revert moved main");
        if ((await revertRecordOf(docs.cr_id)) !== undefined) throw new Error("a refused revert wrote a revert record");
      });

      let revertSha = "";
      await ctx.step("the owner reverts → 200: one new commit on main on top of the later commit; README.md reads as before the merge, notes.md is gone, later.txt stays", async () => {
        const r = await revert(owner, docs.cr_id);
        r.status(200)
          .body()
          .has("$.change_request.status", "merged")
          .has("$.revert.merge_commit_sha", mergeSha)
          .has("$.revert.base_sha_before", laterSha)
          .has("$.also_reverted", []);
        revertSha = r.json<{ revert: { commit_sha: string } }>().revert.commit_sha;
        r.body().has("$.revert.base_sha_after", revertSha).has("$.change_request.revert.commit_sha", revertSha);
        if (mainTip() !== revertSha) throw new Error(`main is at ${mainTip()}, the revert answered ${revertSha}`);
        if (git("rev-parse", `${revertSha}^@`) !== laterSha) throw new Error("the revert commit's only parent is not the later commit");
        if (onMain("README.md") !== seedReadme) throw new Error("README.md on main is not what it was before the merge");
        if (onMain("notes.md") !== null) throw new Error("notes.md is still on main");
        if (onMain("later.txt") !== "later\n") throw new Error("the revert dropped the later commit's later.txt");
      });

      await ctx.step("reading the request → status merged with revert {commit_sha, reverted_by: the owner, reverted_at}", async () => {
        (await read(docs.cr_id))
          .status(200)
          .body()
          .schema(ChangeRequestSchema, "$.change_request")
          .has("$.change_request.status", "merged")
          .has("$.change_request.merge_commit_sha", mergeSha)
          .has("$.change_request.revert.commit_sha", revertSha)
          .has("$.change_request.revert.reverted_by", ctx.P.OWNER.userId)
          .matches("$.change_request.revert.reverted_at", /^\d{4}-\d{2}-\d{2}T/);
      });

      await ctx.step("a second revert → 409 CR_ALREADY_REVERTED; main unchanged", async () => {
        (await revert(owner, docs.cr_id)).status(409).body().has("$.code", "CR_ALREADY_REVERTED");
        if (mainTip() !== revertSha) throw new Error("a second revert moved main");
      });

      await ctx.step("a merged request adds conflict.txt and a later commit on main edits it: its revert → 409 CR_REVERT_CONFLICT naming conflict.txt; main and the request unchanged", async () => {
        fromMain("ke2e-cr20-conflict");
        commit({ "conflict.txt": "first\n" }, "add conflict.txt");
        git("push", "-q", "origin", "ke2e-cr20-conflict");
        const added = await open("ke2e-cr20-conflict");
        await merge(added.cr_id);
        fromMain(base);
        const edited = commit({ "conflict.txt": "first\nsecond\n" }, "edit conflict.txt");
        git("push", "-q", "origin", base);
        (await revert(owner, added.cr_id)).status(409).body().has("$.code", "CR_REVERT_CONFLICT").has("$.conflicts", ["conflict.txt"]);
        if (mainTip() !== edited) throw new Error("a conflicting revert moved main");
        if (onMain("conflict.txt") !== "first\nsecond\n") throw new Error("a conflicting revert changed conflict.txt");
        if ((await revertRecordOf(added.cr_id)) !== undefined) throw new Error("a conflicting revert wrote a revert record");
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
      await db.end();
    }
  },
);

/**
 * CR-21 — an agent session keeps one open change request (Config Volume
 * P1.5). With the project flag `change_request_lifecycle` on, a session that
 * opens a change request again from its own branch into the same base, while
 * its request from there is open, updates that request: 200 with
 * `updated: true`, the same id and number, the new title and description,
 * and the new head. No second request is written. A person's create always
 * writes a new request, also one that names the session, and the session's
 * next open updates its own request, never the person's. With the flag off
 * the session's create writes a new request too.
 * Concurrent opens and the close after 7 days without activity are DB suites
 * (`integration-change-request-session-open-http.test.ts`,
 * `integration-change-request-expiry.test.ts`): a flow cannot move the clock.
 */
flow(
  "CR-21",
  {
    domain: "change-requests",
    requires: ["database"],
    timeoutMs: 300_000,
    routes: [
      ...CR_GUARD_ROUTES,
      "PUT /v1/admin/api/projects/:id/features",
      "GET /v1/workspaces/:projectId/change-requests",
      "POST /v1/workspaces/:projectId/change-requests/:crId/close",
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== "local") return; // the manifest is committed straight to the bare repository
    const { writeFile } = await import("node:fs/promises");
    const w = await crGuardWorld(ctx, "CR-21", { connectors: [] });
    const cli = new CliSandbox("cr21-cli");
    const agentEnv = { KORTIX_TOKEN: w.builder.secret, KORTIX_PROJECT_ID: w.project.id, KORTIX_API_URL: ctx.env.apiUrl };
    const crPath = "/v1/workspaces/:projectId/change-requests";
    const head = w.builder.sessionId;
    type Cr = { cr_id: string; number: number; status: string; title: string; description: string; updated?: boolean };
    const open = (client: typeof w.builder.client, title: string, description?: string) =>
      client.post(crPath, { title, head_ref: head, ...(description ? { description } : {}) }, { params: w.params });
    /** The open change requests the builder's session opened. */
    const openSessionRequests = async () => {
      const r = await w.world.owner.get(crPath, { params: w.params, query: { origin_session_id: head } });
      r.status(200);
      return r.json<{ change_requests: Cr[] }>().change_requests.filter((cr) => cr.status === "open");
    };
    const close = async (crId: string) => (await w.world.owner.post(`${crPath}/:crId/close`, {}, { params: { ...w.params, crId } })).status(200);
    let first = { cr_id: "", number: 0 };
    try {
      await ctx.step("the platform operator turns change_request_lifecycle on → 200", async () => {
        const r = await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", true);
        if (r.enabled !== true) throw new Error(`flag ${JSON.stringify(r)}`);
      });

      await ctx.step("`builder` pushes notes.md on its session branch and opens a change request → 201 open, without `updated`", async () => {
        await w.fromMain();
        await writeFile(w.path("notes.md"), "one\n");
        await w.pushBranch("docs: notes one");
        const r = await open(w.builder.client, "Notes, first try", "The first description.");
        r.status(201).body().schema(ChangeRequestSchema).has("$.status", "open");
        const body = r.json<Cr>();
        if (body.updated !== undefined) throw new Error(`a new request answered updated: ${JSON.stringify(body.updated)}`);
        first = { cr_id: body.cr_id, number: body.number };
      });

      await ctx.step("`builder` pushes a second commit and opens again with a new title and description → 200 with the same cr_id and number, `updated: true`, the new title, description and head; GET reads them back and the session has one open request", async () => {
        await writeFile(w.path("notes.md"), "one\ntwo\n");
        await w.pushBranch("docs: notes two");
        const tip = (await w.agentGit(["rev-parse", "HEAD"])).trim();
        const r = await open(w.builder.client, "Notes, second try", "The second description.");
        r.status(200)
          .body()
          .schema(ChangeRequestSchema)
          .has("$.cr_id", first.cr_id)
          .has("$.number", first.number)
          .has("$.updated", true)
          .has("$.status", "open")
          .has("$.title", "Notes, second try")
          .has("$.description", "The second description.")
          .has("$.head_commit_sha", tip);
        (await w.readCr(first.cr_id))
          .status(200)
          .body()
          .has("$.change_request.title", "Notes, second try")
          .has("$.change_request.description", "The second description.")
          .has("$.change_request.head_commit_sha", tip);
        const open_ = await openSessionRequests();
        if (open_.length !== 1 || open_[0]!.cr_id !== first.cr_id) throw new Error(`open requests ${JSON.stringify(open_)}`);
      });

      await ctx.step("the real CLI as the agent: `kortix cr open` with a third title → exit 0, prints `Updated CR #<number>`; the one open request has the third title and keeps the second description", async () => {
        const res = await cli.run(["cr", "open", "--head", head, "--title", "Notes, third try"], { env: agentEnv });
        if (res.exitCode !== 0 || !res.stdout.includes(`Updated CR #${first.number}: Notes, third try`)) {
          throw new Error(`exit ${res.exitCode}: ${res.all.slice(0, 500)}`);
        }
        const open_ = await openSessionRequests();
        if (open_.length !== 1 || open_[0]!.cr_id !== first.cr_id || open_[0]!.title !== "Notes, third try" || open_[0]!.description !== "The second description.") {
          throw new Error(`open requests ${JSON.stringify(open_)}`);
        }
      });

      await ctx.step("OWNER opens a change request from the same branch twice, naming the session (`session_id`) → 201 and 201, two new requests: a person's create never updates one; `builder` opens again → 200 for its own request, never OWNER's", async () => {
        const created: Cr[] = [];
        for (const title of ["Person, first", "Person, second"]) {
          const r = await w.world.owner.post(crPath, { title, head_ref: head, session_id: head }, { params: w.params });
          r.status(201).body().has("$.status", "open").has("$.title", title).has("$.origin_session_id", head);
          created.push(r.json<Cr>());
        }
        if (new Set([first.cr_id, ...created.map((cr) => cr.cr_id)]).size !== 3) throw new Error(`requests ${JSON.stringify(created)}`);
        if (created.some((cr) => cr.updated !== undefined)) throw new Error(`a person's create answered updated: ${JSON.stringify(created)}`);
        const r = await open(w.builder.client, "Notes, fourth try");
        r.status(200).body().has("$.cr_id", first.cr_id).has("$.updated", true).has("$.title", "Notes, fourth try");
        for (const cr of created) {
          (await w.readCr(cr.cr_id)).status(200).body().has("$.change_request.status", "open").has("$.change_request.title", cr.title);
          await close(cr.cr_id);
        }
      });

      await ctx.step("the operator turns the flag off; `builder` opens again → 201, a second open request of the session", async () => {
        await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", false);
        const r = await open(w.builder.client, "Flag off, second request");
        r.status(201).body().has("$.status", "open").has("$.title", "Flag off, second request");
        const second = r.json<Cr>();
        if (second.cr_id === first.cr_id || second.updated !== undefined) throw new Error(`flag off answered ${JSON.stringify(second)}`);
        const open_ = await openSessionRequests();
        if (open_.length !== 2) throw new Error(`open requests ${JSON.stringify(open_)}`);
        for (const cr of open_) await close(cr.cr_id);
      });
    } finally {
      await setFeatureAsOperator(ctx, w.project.id, "change_request_lifecycle", null).catch(() => undefined);
      cli.dispose();
      await w.close();
    }
  },
);
