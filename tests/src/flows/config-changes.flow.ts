/**
 * Config versions (Config Volume Plan P4.3): the routes that save a config
 * change, list the versions, read one with its files and diff, restore files
 * of an older version and revert one version, on a workspace served from its
 * config volume. Spec: `tests/spec/end-to-end.md` section 39.
 *
 * The local profile has no Platinum. `requires: ["configVolume"]` runs these
 * flows only where the target serves config volumes a flow may create: the
 * local stack's fake Platinum (`apps/api/src/__tests__/helpers/fake-platinum-server.ts`),
 * which answers config volume calls only. Each flow commits its config to the
 * workspace's bare repository, imports it into a config volume as the
 * platform operator, then turns the `config_volume` flag on.
 *
 * Every write is read back through `GET /config/versions/:id` and
 * `GET /files/content`. Synthetic values only (`example.test`).
 */
import { createHash } from "node:crypto";
import { flow } from "../core/flow";
import type { Client } from "../core/client";
import type { FlowContext } from "../core/types";
import { openWorld, type AgentPrincipalsWorld, type AgentSession } from "../fixtures/agent-principals";
import { asPlatformAdmin } from "../fixtures/enterprise-access";
import { setFeatureAsOperator } from "../fixtures/feature-flags";

const CHANGES = "/v1/workspaces/:projectId/config/changes";
const VERSIONS = "/v1/workspaces/:projectId/config/versions";
const VERSION = "/v1/workspaces/:projectId/config/versions/:versionId";
const RESTORE = "/v1/workspaces/:projectId/config/restore";
const REVERT = "/v1/workspaces/:projectId/config/versions/:versionId/revert";
const CONTENT = "/v1/workspaces/:projectId/files/content";
const IMPORT = "/v1/admin/api/projects/:id/config-volume/import";
const FEATURES = "/v1/admin/api/projects/:id/features";

const CONFIG_ROUTES = [
  `POST ${CHANGES}`,
  `GET ${VERSIONS}`,
  `GET ${VERSION}`,
  `GET ${CONTENT}`,
  `POST ${IMPORT}`,
  `PUT ${FEATURES}`,
];

/** The routes `mintAgentSession` calls. */
const AGENT_SESSION_ROUTES = [
  "POST /v1/accounts/tokens",
  "GET /v1/accounts/:accountId/iam/agent-identities",
  "GET /v1/connectors/workspaces/:projectId/catalog",
];

const MANIFEST = [
  "project:",
  "  name: example-org-config",
  "default_agent: kortix",
  "agents:",
  "  kortix:",
  "    kortix_permissions: all",
  "  limited:",
  "    kortix_permissions: [project.read, project.file.read, project.file.write, project.gitops.read, project.gitops.push]",
  "  sectioned:",
  "    kortix_permissions: [project.read, project.file.read, project.file.write, project.gitops.read, project.gitops.push, project.config.automerge]",
  "",
].join("\n");

/** The config the flows start from: the manifest and three files under config folders. */
const START: Record<string, string> = {
  "kortix.yaml": MANIFEST,
  "prompts/a.md": "A1\n",
  "prompts/b.md": "B1\n",
  "agents/helper.md": "# helper\n\nAnswers questions.\n",
};

interface Author {
  kind: "person" | "agent" | "system";
  id: string | null;
  label: string;
}
interface Entry {
  id: string;
  parent_id: string | null;
  author: Author;
  message: string;
  created_at: string;
  paths: string[];
}
interface Detail {
  version: Entry;
  files: Array<{ path: string; sha256: string; size: number; mode: number | null }>;
  diff: Array<{ path: string; status: "added" | "removed" | "changed"; patch: string | null; patch_omitted: string | null }>;
}
interface Result {
  status: "applied";
  version: { id: string; author: Author; message: string; created_at: string };
  noop: boolean;
}

const check = (ok: boolean, what: string, got: unknown): void => {
  if (!ok) throw new Error(`${what}; got ${typeof got === "string" ? got : JSON.stringify(got)}`);
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A GitHub token shape, assembled at run time so no token literal sits in the repository. */
const fakeGithubToken = (): string =>
  ["ghp", Array.from({ length: 36 }, (_, i) => "cD4fG6hJ8kL2mN3pR5sT7vX9yZ"[(i * 5) % 26]).join("")].join("_");

/** One workspace served from its config volume, and the calls the flows make on it. */
class ConfigWorld {
  constructor(
    readonly ctx: FlowContext,
    readonly world: AgentPrincipalsWorld,
    readonly projectId: string,
    /** The version the import saved. */
    readonly imported: string,
    readonly agents: Record<string, AgentSession>,
  ) {}

  get owner(): Client {
    return this.ctx.client.as(this.ctx.P.OWNER);
  }

  get params() {
    return { projectId: this.projectId };
  }

  change(client: Client, body: Record<string, unknown>) {
    return client.post(CHANGES, { removes: [], ...body }, { params: this.params });
  }

  /** A change that applies: 200, `noop: false`. */
  async applied(client: Client, body: Record<string, unknown>): Promise<Result> {
    const r = await this.change(client, body);
    r.status(200);
    const result = r.json<Result>();
    check(result.status === "applied" && result.noop === false, "the change applied", result);
    return result;
  }

  versions(client: Client, query: Record<string, string | number> = {}) {
    return client.get(VERSIONS, { params: this.params, query });
  }

  async head(): Promise<Entry> {
    const r = await this.versions(this.owner, { limit: 1 });
    r.status(200);
    return r.json<{ versions: Entry[] }>().versions[0]!;
  }

  detailOf(id: string, client: Client = this.owner) {
    return client.get(VERSION, { params: { ...this.params, versionId: id } });
  }

  async detail(id: string): Promise<Detail> {
    const r = await this.detailOf(id);
    r.status(200);
    return r.json<Detail>();
  }

  /** The text of `path` at the head (or at `ref`); null when the file does not exist. */
  async content(path: string, ref?: string): Promise<string | null> {
    const r = await this.owner.get(CONTENT, { params: this.params, query: { path, ...(ref ? { ref } : {}) } });
    if (r.statusCode === 404) return null;
    r.status(200);
    return r.json<{ content: string }>().content;
  }

  restore(client: Client, body: Record<string, unknown>) {
    return client.post(RESTORE, body, { params: this.params });
  }

  revert(client: Client, id: string, body?: Record<string, unknown>) {
    return client.post(REVERT, body ?? {}, { params: { ...this.params, versionId: id } });
  }

  /** The head is still `id`: nothing was saved. */
  async unchanged(id: string): Promise<void> {
    const now = await this.head();
    check(now.id === id, `the head is still ${id}`, now.id);
  }

  /** The version detail names exactly `expected` (path → status) in its diff. */
  static diffIs(detail: Detail, expected: Record<string, Detail["diff"][number]["status"]>): void {
    const got = Object.fromEntries(detail.diff.map((d) => [d.path, d.status]));
    check(JSON.stringify(got) === JSON.stringify(expected), `the diff is ${JSON.stringify(expected)}`, got);
  }

  /** The detail's file of `path` has the sha256 and size of `text`. */
  static fileIs(detail: Detail, path: string, text: string): void {
    const file = detail.files.find((f) => f.path === path);
    check(file?.sha256 === sha256(text) && file.size === Buffer.byteLength(text), `${path} in the version holds ${JSON.stringify(text)}`, file);
  }

  async close(): Promise<void> {
    for (const flag of ["config_volume", "change_request_automerge"] as const) {
      await setFeatureAsOperator(this.ctx, this.projectId, flag, null).catch(() => undefined);
    }
    await this.world.close();
  }
}

/**
 * A team workspace whose config ({@link START}) is committed to git, the
 * sessions of `agents` minted (before the flag goes on: the grant sync reads
 * the git manifest), the config imported into a config volume by the
 * platform operator, then the `config_volume` flag on.
 */
async function configWorld(ctx: FlowContext, opts: { agents?: string[] } = {}): Promise<ConfigWorld> {
  const { project, world } = await openWorld(ctx);
  const agents: Record<string, AgentSession> = {};
  let imported = "";
  try {
    await ctx.step("the workspace's config (kortix.yaml, prompts/a.md, prompts/b.md, agents/helper.md) is committed to main", async () => {
      await world.commitToMain(START, "ke2e: config");
    });
    for (const agent of opts.agents ?? []) {
      await ctx.step(`a session of agent \`${agent}\` is started by OWNER`, async () => {
        agents[agent] = await world.mintAgentSession({ agent, launcher: ctx.P.OWNER });
      });
    }
    await ctx.step("the platform operator imports the config into a config volume → 200 imported, then turns config_volume on", async () => {
      const r = await asPlatformAdmin(ctx).post(IMPORT, undefined, { params: { id: project.id } });
      r.status(200).body().has("$.status", "imported");
      imported = r.json<{ version_id: string }>().version_id;
      check(/^vc_[0-9A-Z]{26}$/.test(imported), "the import names its version", imported);
      await setFeatureAsOperator(ctx, project.id, "config_volume", true);
    });
  } catch (err) {
    await setFeatureAsOperator(ctx, project.id, "config_volume", null).catch(() => undefined);
    await world.close();
    throw err;
  }
  return new ConfigWorld(ctx, world, project.id, imported, agents);
}

// ─── CFGV-1: a person's change ───────────────────────────────────────────────

flow(
  "CFGV-1",
  { domain: "config-versions", requires: ["database", "configVolume"], timeoutMs: 180_000, routes: CONFIG_ROUTES },
  async (ctx) => {
    const w = await configWorld(ctx);
    const owner = w.owner;
    try {
      let v1 = "";
      await ctx.step("the version list starts with the import: its message `Import from git <sha>` and its paths", async () => {
        const head = await w.head();
        check(head.id === w.imported, "the head is the import", head);
        check(head.message.startsWith("Import from git "), "the import's message", head.message);
        check(head.paths.includes("prompts/a.md") && head.paths.includes("kortix.yaml"), "the import's paths", head.paths);
      });

      await ctx.step("OWNER saves prompts/a.md on the import → 200 applied, author OWNER (person), the message as sent", async () => {
        const result = await w.applied(owner, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: w.imported, message: "Edit a" });
        check(result.version.author.kind === "person" && result.version.author.id === ctx.P.OWNER.userId, "the author is OWNER", result.version.author);
        check(result.version.message === "Edit a", "the message", result.version.message);
        v1 = result.version.id;
      });

      await ctx.step("GET /config/versions lists it first: parent the import, author, message and its one path; `head` names it", async () => {
        const r = await w.versions(owner);
        r.status(200);
        check(r.json<{ head: string }>().head === v1, "the list names the head", r.json<{ head: string }>().head);
        const [first] = r.json<{ versions: Entry[] }>().versions;
        check(
          first?.id === v1 && first.parent_id === w.imported && first.author.kind === "person" && first.author.id === ctx.P.OWNER.userId && first.message === "Edit a",
          "the first version is the change",
          first,
        );
        check(JSON.stringify(first!.paths) === '["prompts/a.md"]', "its paths", first!.paths);
      });

      await ctx.step("GET /config/versions/:id → every file with sha256 and size, and the diff: prompts/a.md changed, -A1 +A2", async () => {
        const detail = await w.detail(v1);
        check(detail.version.id === v1 && detail.version.parent_id === w.imported, "the version", detail.version);
        check(detail.files.map((f) => f.path).sort().join(",") === Object.keys(START).sort().join(","), "every file of the version", detail.files);
        ConfigWorld.fileIs(detail, "prompts/a.md", "A2\n");
        ConfigWorld.fileIs(detail, "prompts/b.md", "B1\n");
        ConfigWorld.diffIs(detail, { "prompts/a.md": "changed" });
        const patch = detail.diff[0]!.patch ?? "";
        check(patch.includes("-A1") && patch.includes("+A2"), "the unified diff", patch);
      });

      await ctx.step("OWNER saves prompts/a.md with the text the head holds → 200 noop: true with the head version; no version is made", async () => {
        const r = await w.change(owner, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: v1, message: "Same text" });
        r.status(200);
        const result = r.json<Result>();
        check(result.status === "applied" && result.noop === true && result.version.id === v1, "a noop on the head", result);
        await w.unchanged(v1);
      });

      await ctx.step("GET /files/content reads A2 at the head and A1 at the import", async () => {
        check((await w.content("prompts/a.md")) === "A2\n", "the head reads A2", await w.content("prompts/a.md"));
        check((await w.content("prompts/a.md", w.imported)) === "A1\n", "the import reads A1", await w.content("prompts/a.md", w.imported));
      });

      let v3 = "";
      await ctx.step("two changes from the same base to different files (prompts/b.md, prompts/c.md) → both 200; the second lands on the first", async () => {
        const first = await w.applied(owner, { files: [{ path: "prompts/b.md", content: "B2\n" }], base: v1, message: "Edit b" });
        const second = await w.applied(owner, { files: [{ path: "prompts/c.md", content: "C1\n" }], base: v1, message: "Add c" });
        const detail = await w.detail(second.version.id);
        check(detail.version.parent_id === first.version.id, "the second's parent is the first", detail.version);
        ConfigWorld.diffIs(detail, { "prompts/c.md": "added" });
        ConfigWorld.fileIs(detail, "prompts/b.md", "B2\n");
        check((await w.content("prompts/b.md")) === "B2\n" && (await w.content("prompts/c.md")) === "C1\n", "the head reads B2 and C1", null);
        v3 = second.version.id;
      });

      await ctx.step("two changes from the same base to the same file → the first 200, the second 409 config_conflict naming prompts/a.md; nothing saved", async () => {
        await w.applied(owner, { files: [{ path: "prompts/a.md", content: "A3\n" }], base: v3, message: "Edit a again" });
        const head = await w.head();
        const r = await w.change(owner, { files: [{ path: "prompts/a.md", content: "A4\n" }], base: v3, message: "Edit a too" });
        r.status(409).body().has("$.status", "refused").has("$.http_status", 409).has("$.code", "config_conflict");
        check(JSON.stringify(r.json<{ files: string[] }>().files) === '["prompts/a.md"]', "the refusal names prompts/a.md", r.text());
        check(!r.text().includes("A4"), "the refusal carries no file content", r.text());
        await w.unchanged(head.id);
        check((await w.content("prompts/a.md")) === "A3\n", "the head reads A3", null);
      });

      await ctx.step("the list pages newest first: limit 2, then the cursor; limit 0, limit 101 and a malformed cursor → 400; an unknown cursor → 404", async () => {
        const all = (await w.versions(owner, { limit: 100 })).status(200).json<{ versions: Entry[]; next_cursor: string | null }>();
        check(all.next_cursor === null, "one page holds every version", all.next_cursor);
        const first = (await w.versions(owner, { limit: 2 })).status(200).json<{ versions: Entry[]; next_cursor: string | null }>();
        check(first.versions.map((v) => v.id).join() === all.versions.slice(0, 2).map((v) => v.id).join() && first.next_cursor === first.versions[1]!.id, "page one", first);
        const second = (await w.versions(owner, { limit: 2, cursor: first.next_cursor! })).status(200).json<{ versions: Entry[] }>();
        check(second.versions.map((v) => v.id).join() === all.versions.slice(2, 4).map((v) => v.id).join(), "page two", second);
        const created = all.versions.at(-1)!;
        check(created.parent_id === null && created.paths.length === 0, "the oldest version is the volume's creation, with no parent", created);
        (await w.versions(owner, { limit: 0 })).status(400);
        (await w.versions(owner, { limit: 101 })).status(400);
        (await w.versions(owner, { cursor: "not-a-version" })).status(400).body().has("$.code", "config_version_invalid");
        (await w.versions(owner, { cursor: "vc_00000000000000000000000000" })).status(404).body().has("$.code", "config_version_not_found");
      });

      await ctx.step("GET /config/versions/:id of a malformed id → 400 config_version_invalid; of an unknown id → 404 config_version_not_found", async () => {
        (await w.detailOf("v1")).status(400).body().has("$.code", "config_version_invalid");
        (await w.detailOf("vc_00000000000000000000000000")).status(404).body().has("$.code", "config_version_not_found");
      });

      await ctx.step("NONMEMBER reads no version and saves nothing → 403/404", async () => {
        const outsider = ctx.client.as(ctx.P.NONMEMBER);
        (await w.versions(outsider)).status([403, 404]);
        (await w.change(outsider, { files: [{ path: "prompts/a.md", content: "X\n" }], base: w.imported, message: "x" })).status([403, 404]);
      });
    } finally {
      await w.close();
    }
  },
);

// ─── CFGV-2: agent sessions ──────────────────────────────────────────────────

flow(
  "CFGV-2",
  {
    domain: "config-versions",
    requires: ["database", "configVolume"],
    timeoutMs: 240_000,
    routes: [...CONFIG_ROUTES, `POST ${RESTORE}`, `POST ${REVERT}`, ...AGENT_SESSION_ROUTES],
  },
  async (ctx) => {
    const w = await configWorld(ctx, { agents: ["kortix", "limited", "sectioned"] });
    const { kortix, limited, sectioned } = w.agents as Record<"kortix" | "limited" | "sectioned", AgentSession>;
    try {
      await ctx.step("change_request_automerge off: `kortix` (every permission) saves, restores and reverts → 409 config_change_needs_review each; nothing saved", async () => {
        const edit = await w.applied(w.owner, { files: [{ path: "prompts/b.md", content: "B2\n" }], base: w.imported, message: "Edit b" });
        const r = await w.change(kortix.client, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: edit.version.id, message: "agent edit" });
        r.status(409).body().has("$.code", "config_change_needs_review");
        (await w.restore(kortix.client, { version: w.imported, paths: ["prompts/b.md"] })).status(409).body().has("$.code", "config_change_needs_review");
        (await w.revert(kortix.client, edit.version.id)).status(409).body().has("$.code", "config_change_needs_review");
        await w.unchanged(edit.version.id);
        check((await w.content("prompts/a.md")) === "A1\n", "prompts/a.md still reads A1", null);
      });

      await ctx.step("the operator turns change_request_automerge on → 200", async () => {
        const r = await setFeatureAsOperator(ctx, w.projectId, "change_request_automerge", true);
        check(r.enabled === true, "the flag is on", r);
      });

      await ctx.step("`limited` (no project.config.automerge) saves → 409 config_change_needs_review naming the permission; nothing saved", async () => {
        const head = await w.head();
        const r = await w.change(limited.client, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: head.id, message: "limited edit" });
        r.status(409).body().has("$.code", "config_change_needs_review");
        check(r.text().includes("project.config.automerge"), "the refusal names project.config.automerge", r.text());
        await w.unchanged(head.id);
      });

      await ctx.step("`kortix` (holds project.config.automerge) saves → 200 applied, author the agent session; read back through the version and the file", async () => {
        const head = await w.head();
        const result = await w.applied(kortix.client, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: head.id, message: "agent edit" });
        check(
          result.version.author.kind === "agent" && result.version.author.id === kortix.sessionId && result.version.author.label === "kortix",
          "the author is the kortix session",
          result.version.author,
        );
        const detail = await w.detail(result.version.id);
        check(detail.version.author.kind === "agent" && detail.version.message === "agent edit" && detail.version.parent_id === head.id, "the version", detail.version);
        ConfigWorld.diffIs(detail, { "prompts/a.md": "changed" });
        ConfigWorld.fileIs(detail, "prompts/a.md", "A2\n");
        check((await w.content("prompts/a.md")) === "A2\n", "the head reads A2", null);
      });

      await ctx.step("`sectioned` (automerge, no project.settings.write) renames the project in kortix.yaml → 403 refused with action project.settings.write, unchanged; nothing saved", async () => {
        const head = await w.head();
        const renamed = MANIFEST.replace("name: example-org-config", "name: example-org-renamed");
        const r = await w.change(sectioned.client, { files: [{ path: "kortix.yaml", content: renamed }], base: head.id, message: "rename" });
        r.status(403).body().has("$.status", "refused").has("$.http_status", 403).has("$.action", "project.settings.write");
        await w.unchanged(head.id);
      });

      await ctx.step("`sectioned` saves prompts/b.md (project.file.write) → 200 applied", async () => {
        const head = await w.head();
        const result = await w.applied(sectioned.client, { files: [{ path: "prompts/b.md", content: "B3\n" }], base: head.id, message: "sectioned edit" });
        check(result.version.author.label === "sectioned", "the author is sectioned", result.version.author);
        check((await w.content("prompts/b.md")) === "B3\n", "the head reads B3", null);
      });
    } finally {
      await w.close();
    }
  },
);

// ─── CFGV-3: refusals reach the client unchanged ─────────────────────────────

flow(
  "CFGV-3",
  { domain: "config-versions", requires: ["database", "configVolume"], timeoutMs: 180_000, routes: CONFIG_ROUTES },
  async (ctx) => {
    const w = await configWorld(ctx);
    const owner = w.owner;
    try {
      await ctx.step("a kortix.yaml that does not validate → 422 MANIFEST_INVALID with its issues; nothing saved", async () => {
        const broken = MANIFEST.replace("    kortix_permissions: all", "    kortix_permissions: all\n    model: 42");
        const r = await w.change(owner, { files: [{ path: "kortix.yaml", content: broken }], base: w.imported, message: "broken" });
        r.status(422).body().has("$.status", "refused").has("$.http_status", 422).has("$.code", "MANIFEST_INVALID");
        const issues = r.json<{ issues?: unknown[] }>().issues;
        check(Array.isArray(issues) && issues.length > 0, "the refusal lists the issues", r.text());
        await w.unchanged(w.imported);
      });

      await ctx.step("a file that adds a GitHub token → 422 config_secret_detected naming the file, line and rule, never the value; nothing saved", async () => {
        const token = fakeGithubToken();
        const r = await w.change(owner, { files: [{ path: "prompts/creds.md", content: `# creds\nGITHUB_TOKEN=${token}\n` }], base: w.imported, message: "creds" });
        r.status(422).body().has("$.status", "refused").has("$.code", "config_secret_detected").has("$.findings_total", 1);
        const [finding] = r.json<{ findings: Array<{ file: string; line: number; rule: string }> }>().findings;
        check(finding?.file === "prompts/creds.md" && finding.line === 2 && finding.rule === "github_token", "the finding", finding);
        check(!r.text().includes(token) && !r.text().includes(token.slice(4, 16)), "the refusal carries no part of the token", "token in body");
        await w.unchanged(w.imported);
        check((await w.content("prompts/creds.md")) === null, "prompts/creds.md does not exist", null);
      });

      await ctx.step("a path outside the config (memory/notes.md) and a path that climbs (../escape.md) → 400 config_path_invalid naming it; nothing saved", async () => {
        for (const path of ["memory/notes.md", "../escape.md"]) {
          const r = await w.change(owner, { files: [{ path, content: "x\n" }], base: w.imported, message: "bad path" });
          r.status(400).body().has("$.status", "refused").has("$.code", "config_path_invalid");
          check(JSON.stringify(r.json<{ paths: string[] }>().paths) === JSON.stringify([path]), `the refusal names ${path}`, r.text());
        }
        await w.unchanged(w.imported);
      });

      await ctx.step("a base that is no version → 400 config_base_invalid; an unknown version → 400 config_base_unknown", async () => {
        (await w.change(owner, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: "main", message: "x" })).status(400).body().has("$.code", "config_base_invalid");
        (await w.change(owner, { files: [{ path: "prompts/a.md", content: "A2\n" }], base: "vc_00000000000000000000000000", message: "x" }))
          .status(400)
          .body()
          .has("$.code", "config_base_unknown");
        await w.unchanged(w.imported);
      });
    } finally {
      await w.close();
    }
  },
);

// ─── CFGV-4: restore ─────────────────────────────────────────────────────────

flow(
  "CFGV-4",
  { domain: "config-versions", requires: ["database", "configVolume"], timeoutMs: 240_000, routes: [...CONFIG_ROUTES, `POST ${RESTORE}`] },
  async (ctx) => {
    const w = await configWorld(ctx);
    const owner = w.owner;
    try {
      let edited = "";
      await ctx.step("OWNER changes prompts/a.md and prompts/b.md and adds prompts/c.md in one version", async () => {
        const result = await w.applied(owner, {
          files: [
            { path: "prompts/a.md", content: "A2\n" },
            { path: "prompts/b.md", content: "B2\n" },
            { path: "prompts/c.md", content: "C1\n" },
          ],
          base: w.imported,
          message: "Edit a, b, add c",
        });
        edited = result.version.id;
      });

      let restoredOne = "";
      await ctx.step("restore prompts/a.md to the import → 200, message `Restore 1 path to <import>` (no path named); only a.md changed: A1, b.md still B2", async () => {
        const r = await w.restore(owner, { version: w.imported, paths: ["prompts/a.md"] });
        r.status(200);
        const result = r.json<Result>();
        check(result.noop === false && result.version.message === `Restore 1 path to ${w.imported}`, "the restore", result);
        restoredOne = result.version.id;
        const detail = await w.detail(restoredOne);
        check(detail.version.parent_id === edited, "its parent is the edit", detail.version);
        ConfigWorld.diffIs(detail, { "prompts/a.md": "changed" });
        ConfigWorld.fileIs(detail, "prompts/a.md", "A1\n");
        check((await w.content("prompts/a.md")) === "A1\n" && (await w.content("prompts/b.md")) === "B2\n", "the head reads A1 and B2", null);
      });

      await ctx.step("the same restore again → 200 noop: the head version, nothing saved", async () => {
        const r = await w.restore(owner, { version: w.imported, paths: ["prompts/a.md"] });
        r.status(200);
        const result = r.json<Result>();
        check(result.noop === true && result.version.id === restoredOne, "a noop on the head", result);
        await w.unchanged(restoredOne);
      });

      await ctx.step("restore all to the import with a message → 200, `Restore all to <import>` then the message; b.md back to B1, c.md removed; the files equal the import's", async () => {
        const r = await w.restore(owner, { version: w.imported, message: "back to the import" });
        r.status(200);
        const result = r.json<Result>();
        check(result.version.message === `Restore all to ${w.imported}\n\nback to the import`, "the message", result.version.message);
        const detail = await w.detail(result.version.id);
        ConfigWorld.diffIs(detail, { "prompts/b.md": "changed", "prompts/c.md": "removed" });
        const fileList = (d: Detail) => JSON.stringify(d.files.map(({ path, sha256: sum, size }) => [path, sum, size]));
        check(fileList(detail) === fileList(await w.detail(w.imported)), "the files equal the import's", detail.files);
        check((await w.content("prompts/b.md")) === "B1\n" && (await w.content("prompts/c.md")) === null, "the head reads B1 and no c.md", null);
      });

      await ctx.step("restore a path neither side holds → 400 config_path_not_found; an unknown version → 404; a malformed version → 400; `../escape.md` and `memory/notes.md` → 400 config_path_invalid naming the path; nothing saved", async () => {
        const head = await w.head();
        (await w.restore(owner, { version: w.imported, paths: ["prompts/none.md"] })).status(400).body().has("$.code", "config_path_not_found");
        (await w.restore(owner, { version: "vc_00000000000000000000000000" })).status(404).body().has("$.code", "config_version_not_found");
        (await w.restore(owner, { version: "main" })).status(400).body().has("$.code", "config_version_invalid");
        for (const path of ["../escape.md", "memory/notes.md"]) {
          const r = await w.restore(owner, { version: w.imported, paths: [path] });
          r.status(400).body().has("$.status", "refused").has("$.code", "config_path_invalid");
          check(JSON.stringify(r.json<{ paths: string[] }>().paths) === JSON.stringify([path]), `the refusal names ${path}`, r.text());
        }
        await w.unchanged(head.id);
      });

      await ctx.step("two changes add 300 files each; restore all to the import (600 removes) → 400 config_change_too_large; nothing saved", async () => {
        let base = (await w.head()).id;
        for (const batch of [0, 1]) {
          const files = Array.from({ length: 300 }, (_, i) => ({ path: `prompts/bulk/${batch}-${String(i).padStart(3, "0")}.md`, content: `${batch}-${i}\n` }));
          base = (await w.applied(owner, { files, base, message: `bulk ${batch}` })).version.id;
        }
        const r = await w.restore(owner, { version: w.imported });
        r.status(400).body().has("$.code", "config_change_too_large");
        await w.unchanged(base);
        check((await w.content("prompts/bulk/1-299.md")) === "1-299\n", "the bulk files stay", null);
      });
    } finally {
      await w.close();
    }
  },
);

// ─── CFGV-5: revert ──────────────────────────────────────────────────────────

flow(
  "CFGV-5",
  { domain: "config-versions", requires: ["database", "configVolume"], timeoutMs: 180_000, routes: [...CONFIG_ROUTES, `POST ${REVERT}`] },
  async (ctx) => {
    const w = await configWorld(ctx);
    const owner = w.owner;
    try {
      await ctx.step("OWNER changes prompts/a.md and adds prompts/new.md; reverting that version → 200 `Revert <id>`: a.md back to A1, new.md removed", async () => {
        const edit = await w.applied(owner, {
          files: [
            { path: "prompts/a.md", content: "A2\n" },
            { path: "prompts/new.md", content: "N1\n" },
          ],
          base: w.imported,
          message: "Edit a, add new",
        });
        const r = await w.revert(owner, edit.version.id);
        r.status(200);
        const result = r.json<Result>();
        check(result.noop === false && result.version.message === `Revert ${edit.version.id}`, "the revert", result);
        const detail = await w.detail(result.version.id);
        check(detail.version.parent_id === edit.version.id, "its parent is the edit", detail.version);
        ConfigWorld.diffIs(detail, { "prompts/a.md": "changed", "prompts/new.md": "removed" });
        ConfigWorld.fileIs(detail, "prompts/a.md", "A1\n");
        check((await w.content("prompts/a.md")) === "A1\n" && (await w.content("prompts/new.md")) === null, "the head reads A1 and no new.md", null);
      });

      await ctx.step("a revert with a message → `Revert <id>` then the message", async () => {
        const edit = await w.applied(owner, { files: [{ path: "agents/helper.md", content: "# helper\n\nAnswers fast.\n" }], base: (await w.head()).id, message: "Edit helper" });
        const r = await w.revert(owner, edit.version.id, { message: "too terse" });
        r.status(200);
        check(r.json<Result>().version.message === `Revert ${edit.version.id}\n\ntoo terse`, "the message", r.text());
        check((await w.content("agents/helper.md")) === START["agents/helper.md"], "helper.md is back", null);
      });

      await ctx.step("prompts/b.md changed twice; reverting the first change → 409 config_conflict naming prompts/b.md; nothing saved", async () => {
        const first = await w.applied(owner, { files: [{ path: "prompts/b.md", content: "B2\n" }], base: (await w.head()).id, message: "b2" });
        const second = await w.applied(owner, { files: [{ path: "prompts/b.md", content: "B3\n" }], base: first.version.id, message: "b3" });
        const r = await w.revert(owner, first.version.id);
        r.status(409).body().has("$.status", "refused").has("$.code", "config_conflict");
        check(JSON.stringify(r.json<{ files: string[] }>().files) === '["prompts/b.md"]', "the refusal names prompts/b.md", r.text());
        check(!r.text().includes("B2") && !r.text().includes("B3"), "the refusal carries no file content", r.text());
        await w.unchanged(second.version.id);
      });

      await ctx.step("reverting the first version (no parent) → 400 config_version_no_parent; an unknown id → 404; a malformed id → 400", async () => {
        const all = (await w.versions(owner, { limit: 100 })).status(200).json<{ versions: Entry[] }>().versions;
        const first = all.at(-1)!;
        check(first.parent_id === null, "the oldest version has no parent", first);
        (await w.revert(owner, first.id)).status(400).body().has("$.code", "config_version_no_parent");
        (await w.revert(owner, "vc_00000000000000000000000000")).status(404).body().has("$.code", "config_version_not_found");
        (await w.revert(owner, "HEAD")).status(400).body().has("$.code", "config_version_invalid");
        await w.unchanged(all[0]!.id);
      });
    } finally {
      await w.close();
    }
  },
);

// ─── CFGV-6: a workspace whose config is in git ──────────────────────────────

flow(
  "CFGV-6",
  {
    domain: "config-versions",
    requires: ["database", "configVolume"],
    timeoutMs: 120_000,
    routes: [`POST ${CHANGES}`, `GET ${VERSIONS}`, `GET ${VERSION}`, `POST ${RESTORE}`, `POST ${REVERT}`, `PUT ${FEATURES}`, `POST ${IMPORT}`],
  },
  async (ctx) => {
    const { project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const id = "vc_00000000000000000000000000";
    const all = () => [
      owner.post(CHANGES, { files: [{ path: "prompts/a.md", content: "A2\n" }], removes: [], base: id, message: "x" }, { params }),
      owner.get(VERSIONS, { params }),
      owner.get(VERSION, { params: { ...params, versionId: id } }),
      owner.post(RESTORE, { version: id }, { params }),
      owner.post(REVERT, {}, { params: { ...params, versionId: id } }),
    ];
    const off = async () => {
      for (const r of await Promise.all(all())) {
        r.status(409).body().has("$.code", "config_volume_off").has("$.error", "This workspace keeps its config in git: push a branch and open a change request.");
      }
    };
    try {
      await world.commitToMain(START, "ke2e: config");
      await ctx.step("a workspace with no config volume: each of the 5 routes → 409 config_volume_off", off);
      await ctx.step("the flag config_volume on, no volume imported: each of the 5 routes → 409 config_volume_off", async () => {
        await setFeatureAsOperator(ctx, project.id, "config_volume", true);
        await off();
      });
      await ctx.step("the flag cleared, the operator imports the config into a volume (200 imported): each of the 5 routes → 409 config_volume_off", async () => {
        await setFeatureAsOperator(ctx, project.id, "config_volume", null);
        (await asPlatformAdmin(ctx).post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has("$.status", "imported");
        await off();
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, "config_volume", null).catch(() => undefined);
      await world.close();
    }
  },
);
