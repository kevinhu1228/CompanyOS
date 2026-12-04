import type {
  ChangeRequest,
  ChangeRequestDiffResponse,
  ChangeRequestMergePreview,
  ChangeRequestMergeResponse,
  ChangeRequestStatus,
  ChangeRequestsListResponse,
} from '../api/types.ts';
import { ApiError, type ApiClient } from '../api/client.ts';
import { type ReportArgError, rejectUnknownArgs, splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  missing,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
  type CtxOpts,
} from '../command-helpers.ts';
import { C, help, pad, status } from '../style.ts';
import {
  changeRequestWebUrl,
  crDiff,
  crVersionDiff,
  displayBranch,
  listAllChangeRequests,
  listChangeRequestPage,
  printMergeVerdict,
  resolveCr,
} from './cr-diff.ts';

const HELP = help`Usage: kortix cr <subcommand> [options]

Open, review, and merge Kortix change requests. A CR proposes merging one
version (branch) into another inside a workspace. The CR layer is Kortix-
native — it works on top of any git host (GitHub, GitLab, plain
git) without a per-host adapter.

Subcommands:
  ls [--status open|merged|closed|all]   List CRs, newest first. Default: open.
     [--limit <n>] [--cursor <c>]        One page of at most <n> CRs. With
                                         --json, \`next_cursor\` continues it
                                         (null on the last page). Without
                                         --limit or --cursor, ls lists every CR.
     [--json]                            Print the raw CR list as JSON.
  show <cr> [--json]                     Show one CR's metadata.
  diff <cr> [--no-color] [--json]        Show the CR's unified diff.
  open --head <ver> [--base <ver>]       Open a new CR.
       --title "<text>" [--description "<text>"]
       [--session <id>]                  Prints what happens to it next.
                                         With --json, prints the CR as
                                         show --json does. --session (default:
                                         $KORTIX_SESSION_ID) names the session
                                         that made the changes: one you may
                                         prompt, or the CR is refused (403).
  merge <cr> [--message "<text>"]        Merge an open CR into its base. A merge
        [--allow-secrets]                that adds what looks like a key or token
                                         is refused (409, file:line and rule);
                                         --allow-secrets merges anyway after a
                                         person checked it. Agent sessions get 403.
  merge-preview <cr> [--json]            Can it merge? Lists any conflicts.
  request-changes <cr> --message "<t>"   Ask the agent that opened it to revise.
  close <cr>                             Close an open CR without merging.
  reopen <cr>                            Reopen a closed CR.
  version-diff --from <head> --into <base> Summarize what merging <head> into <base>
                [--json]                 before opening a CR.

<cr> can be a CR number (e.g. 3) or a CR uuid.

request-changes records the note on the CR and delivers it to the originating
session when you may prompt that session, booting its sandbox if it is asleep.
It needs project.review.act — the same leaf the Review Center uses, not
gitops.push.

Global options:
  --workspace <id>   Operate on this workspace id (default: linked).
  --host <name>      Operate against a non-default Kortix host.
  -h, --help         Show this help.

One principal: a workspace the CLI config supplies (the checkout's link or
the active host's default workspace) is always paired with THAT host's login —
never with the sandbox's ambient session token, which cannot act on it. When
that host is not logged in here, the command stops and asks for
kortix login --host <name>.

Inside an agent sandbox the CLI reads KORTIX_TOKEN and KORTIX_PROJECT_ID
from the environment automatically — you don't need to log in or link.
(KORTIX_TOKEN is the sandbox service key, not a CLI token.)
`;

export async function runCr(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;

  const sub = argv[0];
  const rest = argv.slice(1);
  let projectFlag: string | undefined;
  let hostFlag: string | undefined;
  let json = false;
  try {
    projectFlag = takeFlagValue(rest, ['--project', '--workspace']);
    hostFlag = takeFlagValue(rest, ['--host']);
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  // One principal (KRTX-1486): the CR commands operate on the configured
  // project, so its credential travels with it — never the ambient sandbox
  // session token.
  const ctxOpts: CtxOpts = { projectArg: projectFlag, hostArg: hostFlag, onePrincipal: true };

  // The subcommands that take only a <cr> reference: any flag left is a typo,
  // never silently ignored (a caller would believe it applied).
  if (['show', 'info', 'merge-preview', 'preview', 'close', 'reopen'].includes(sub)) {
    const unknown = rest.filter((arg) => arg.startsWith('-'));
    const code = rejectUnknownArgs(unknown, HELP, argError);
    if (code !== null) return code;
  }

  switch (sub) {
    case 'ls':
    case 'list':
      return crLs(rest, ctxOpts, json);
    case 'show':
    case 'info':
      return crShow(rest[0], ctxOpts, json);
    case 'diff':
      return crDiff(rest, ctxOpts, json);
    case 'open':
    case 'new':
    case 'create':
      return crOpen(rest, ctxOpts, json);
    case 'merge':
      return crMerge(rest, ctxOpts);
    case 'merge-preview':
    case 'preview':
      return crMergePreview(rest[0], ctxOpts, json);
    case 'request-changes':
    case 'changes':
      return crRequestChanges(rest, ctxOpts, json);
    case 'version-diff':
      return crVersionDiff(rest, ctxOpts, json);
    case 'close':
      return crClose(rest[0], ctxOpts);
    case 'reopen':
      return crReopen(rest[0], ctxOpts);
    default:
      process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
      return 2;
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

/** An argument error: one line and a help pointer on stderr, exit 2 (the full help is long). */
const argError: ReportArgError = (message) => fail(`${message}. Run \`kortix cr --help\`.`);

/**
 * `auto_merge.code` values the author clears by pushing a fix: the request is
 * checked again on every push. An unknown code prints the safe line "Waits for
 * a person". `CR_SECRET_DETECTED` is here because the API tells the author to
 * remove the key from every commit and force-push; the push is checked again.
 */
const AUTHOR_FIXES = new Set(['MANIFEST_INVALID', 'MERGE_CONFLICT', 'CR_SECRET_DETECTED']);

/** A check runs 1 to 5 s. The CLI reads the request again every second, for at most 20 s. The env values are test seams. */
const CHECK_POLL_MS = () => Number(process.env.KORTIX_CLI_CR_CHECK_POLL_MS) || 1000;
const CHECK_DEADLINE_MS = () => Number(process.env.KORTIX_CLI_CR_CHECK_DEADLINE_MS) || 20_000;

const isChecking = (cr: ChangeRequest) => cr.status === 'open' && cr.auto_merge?.status === 'checking';

/**
 * While a check of the request runs (`auto_merge.status` `checking`), read it
 * again until the status changes or the deadline passes. The agent reads the
 * result of its own push and never polls by itself. The last read is returned.
 */
async function waitForCheck(ctx: NonNullable<Awaited<ReturnType<typeof resolveProjectContext>>>, first: ChangeRequest): Promise<ChangeRequest> {
  let cr = first;
  const deadline = Date.now() + CHECK_DEADLINE_MS();
  while (isChecking(cr) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CHECK_POLL_MS()));
    try {
      cr = (await ctx.client.get<{ change_request: ChangeRequest }>(`/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}`)).change_request;
    } catch {
      break; // the read failed: print what the last read said
    }
  }
  return cr;
}

/**
 * The one line that says what happens to a change request next, and so what
 * the agent does next. `null` for a closed request.
 */
function crOutcomeLine(cr: ChangeRequest): string | null {
  const base = displayBranch(cr.base_ref);
  if (cr.status === 'merged') {
    return cr.merge_mode === 'auto' || cr.auto_merge?.status === 'merged'
      ? `Merged automatically into ${base}.`
      : `Merged into ${base}.`;
  }
  if (cr.status !== 'open') return null;
  if (isChecking(cr)) return `Not merged yet. It is still being checked: run kortix cr show ${cr.number} again.`;
  const held = cr.auto_merge?.status === 'held' ? cr.auto_merge : null;
  const reason = held?.reason ? ` ${held.reason}` : '';
  if (held?.retryable) return `Not merged yet.${reason} It is checked again on the next push.`;
  if (held?.code && AUTHOR_FIXES.has(held.code)) return `Not merged.${reason} Fix it and push: the push checks it again.`;
  return `Waits for a person to review and merge it.${reason}`;
}

function printOutcome(cr: ChangeRequest): void {
  const line = crOutcomeLine(cr);
  if (line) process.stdout.write(`  ${line}\n`);
}

/** What `--json` prints for one request, on `show` and on `open`. */
async function crJsonPayload(ctx: NonNullable<Awaited<ReturnType<typeof resolveProjectContext>>>, cr: ChangeRequest) {
  let merge_preview: ChangeRequestMergePreview | null = null;
  if (cr.status === 'open') {
    try {
      merge_preview = await ctx.client.get<ChangeRequestMergePreview>(
        `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/merge-preview`,
      );
    } catch {
      merge_preview = null;
    }
  }
  return { change_request: cr, merge_preview, url: await changeRequestWebUrl(ctx, cr.cr_id) };
}

function statusBadge(s: ChangeRequestStatus): string {
  if (s === 'open') return `${C.green}● open${C.reset}`;
  if (s === 'merged') return `${C.cyan}✔ merged${C.reset}`;
  return `${C.faded}× closed${C.reset}`;
}

function relativeTime(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

// ── subcommands ────────────────────────────────────────────────────────────

/** The largest page `cr ls --limit` asks for in one request (the API's CHANGE_REQUEST_LIST_MAX_LIMIT). */
const CR_PAGE_MAX = 500;

async function crLs(argv: string[], opts: CtxOpts, json = false): Promise<number> {
  let statusFilter: string | undefined;
  let limitArg: string | undefined;
  let cursor: string | undefined;
  try {
    statusFilter = takeFlagValue(argv, ['--status']);
    limitArg = takeFlagValue(argv, ['--limit', '-n']);
    cursor = takeFlagValue(argv, ['--cursor']);
  } catch (err) {
    return argError((err as Error).message, HELP);
  }
  const unknown = rejectUnknownArgs(argv, HELP, argError);
  if (unknown !== null) return unknown;
  const filter = (statusFilter ?? 'open').toLowerCase();
  if (!['open', 'merged', 'closed', 'all'].includes(filter))
    return argError('--status must be open|merged|closed|all', HELP);
  let limit: number | undefined;
  if (limitArg !== undefined) {
    limit = Number(limitArg);
    if (!Number.isInteger(limit) || limit < 1) return argError('--limit must be a positive integer', HELP);
  }
  if (cursor !== undefined && !/^\d+$/.test(cursor)) return argError('--cursor must be the next_cursor of a previous page', HELP);

  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;

  const paged = limit !== undefined || cursor !== undefined;
  let crs: ChangeRequestsListResponse['change_requests'];
  let nextCursor: string | null = null;
  try {
    if (paged) {
      ({ change_requests: crs, next_cursor: nextCursor } = await listChangeRequestPage(
        ctx,
        filter,
        limit ?? 50,
        cursor,
        CR_PAGE_MAX,
      ));
    } else {
      crs = await listAllChangeRequests(ctx, filter);
    }
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json && paged) {
    emitJson({ change_requests: crs, next_cursor: nextCursor });
    return 0;
  }
  if (json) {
    emitJson({ change_requests: crs });
    return 0;
  }

  if (crs.length === 0) {
    process.stdout.write(
      `  ${C.dim}No ${filter === 'all' ? '' : filter + ' '}change requests${C.reset}\n`,
    );
    return 0;
  }

  const numW = Math.max(...crs.map((c) => `#${c.number}`.length), 3);
  const statusW = 10; // "× closed", "● open", "✔ merged" all fit
  const headBaseStrs = crs.map(
    (c) => `${displayBranch(c.head_ref)} → ${displayBranch(c.base_ref)}`,
  );
  const branchW = Math.min(Math.max(...headBaseStrs.map((s) => s.length), 12), 48);

  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.dim}${pad('#', numW)}  ${pad('STATUS', statusW)}  ${pad('FROM → INTO', branchW)}  TITLE${C.reset}\n`,
  );
  for (let i = 0; i < crs.length; i += 1) {
    const cr = crs[i];
    process.stdout.write(
      `  ${pad(`#${cr.number}`, numW)}  ${pad(statusBadge(cr.status), statusW)}  ${pad(headBaseStrs[i], branchW)}  ${cr.title}\n`,
    );
  }
  process.stdout.write(
    `\n  ${C.dim}${crs.length} change request${crs.length === 1 ? '' : 's'}${C.reset}\n`,
  );
  if (nextCursor) {
    process.stdout.write(`  ${C.dim}More: kortix cr ls --status ${filter} --limit ${limit ?? 50} --cursor ${nextCursor}${C.reset}\n`);
  }
  process.stdout.write('\n');
  return 0;
}

async function crShow(ref: string | undefined, opts: CtxOpts, json = false): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const found = await resolveCr(ctx, ref);
  if (!found) return 1;
  const cr = await waitForCheck(ctx, found);

  if (json) {
    emitJson(await crJsonPayload(ctx, cr));
    return 0;
  }
  const url = await changeRequestWebUrl(ctx, cr.cr_id);

  process.stdout.write('\n');
  process.stdout.write(`  ${C.bold}#${cr.number}${C.reset}  ${cr.title}\n`);
  process.stdout.write(`  ${statusBadge(cr.status)}\n`);
  printOutcome(cr);
  process.stdout.write('\n');
  if (cr.description) {
    process.stdout.write(`  ${cr.description.replace(/\n/g, '\n  ')}\n\n`);
  }
  const head = displayBranch(cr.head_ref);
  const base = displayBranch(cr.base_ref);
  const headSha = cr.head_commit_sha ? cr.head_commit_sha.slice(0, 7) : '';
  process.stdout.write(
    `  ${C.dim}Head ${C.reset}${head}${headSha ? `  ${C.faded}${headSha}${C.reset}` : ''}\n`,
  );
  process.stdout.write(`  ${C.dim}Base ${C.reset}${base}\n`);
  process.stdout.write(`  ${C.dim}Opened ${C.reset}${relativeTime(cr.created_at)}\n`);
  process.stdout.write(`  ${C.dim}URL ${C.reset}${url}\n`);
  if (cr.merged_at) {
    const m = cr.merge_commit_sha?.slice(0, 7);
    process.stdout.write(
      `  ${C.dim}Merged ${C.reset}${relativeTime(cr.merged_at)}${m ? `  ${C.faded}${m}${C.reset}` : ''}\n`,
    );
  }
  if (cr.closed_at && cr.status === 'closed') {
    process.stdout.write(`  ${C.dim}Closed ${C.reset}${relativeTime(cr.closed_at)}\n`);
  }
  process.stdout.write('\n');

  if (cr.status === 'open') {
    try {
      const preview = await ctx.client.get<ChangeRequestMergePreview>(
        `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/merge-preview`,
      );
      printMergeVerdict(preview);
    } catch (err) {
      // Surface but don't block the rest of show.
      const message = (err as Error).message;
      process.stdout.write(`  ${C.dim}(merge preview unavailable: ${message})${C.reset}\n\n`);
    }
  }

  return 0;
}

/** The most tries of a create that answers 429 `CR_OPEN_BUSY`, and the most time they take together. */
const OPEN_BUSY_TRIES = 3;
const OPEN_BUSY_BUDGET_MS = 5_000;

/**
 * The create. A 429 `CR_OPEN_BUSY` (another create of this session holds its
 * lock; the API wrote nothing) is sent again after the answer's `Retry-After`
 * (1 s without one): at most 3 tries and 5 s in total. Then the last error
 * goes to the caller.
 */
async function postOpen(client: ApiClient, path: string, body: Record<string, unknown>): Promise<ChangeRequest> {
  const started = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.post<ChangeRequest>(path, body);
    } catch (err) {
      const busy = err instanceof ApiError && err.status === 429 && (err.body as { code?: unknown } | null)?.code === 'CR_OPEN_BUSY';
      const wait = busy ? (err.retryAfterMs ?? 1_000) : null;
      if (wait === null || attempt >= OPEN_BUSY_TRIES || Date.now() - started + wait > OPEN_BUSY_BUDGET_MS) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

async function crOpen(argv: string[], opts: CtxOpts, json = false): Promise<number> {
  let headRef: string | undefined;
  let baseRef: string | undefined;
  let title: string | undefined;
  let description: string | undefined;
  let sessionId: string | undefined;
  try {
    headRef = takeFlagValue(argv, ['--head', '--from']);
    baseRef = takeFlagValue(argv, ['--base', '--into']);
    title = takeFlagValue(argv, ['--title', '-t']);
    description = takeFlagValue(argv, ['--description', '--body']);
    sessionId = takeFlagValue(argv, ['--session']);
  } catch (err) {
    return fail((err as Error).message);
  }

  // Inside a sandbox the agent already knows the branch and session it's on.
  // Fall back to those env vars so `kortix cr open --title "..."` from inside
  // a session JUST WORKS.
  if (!headRef) headRef = process.env.KORTIX_BRANCH_NAME || process.env.KORTIX_HEAD_REF;
  if (!sessionId) sessionId = process.env.KORTIX_SESSION_ID;

  if (!headRef) return fail('--head <version> is required (or set KORTIX_BRANCH_NAME).');
  if (!title) return fail('--title "<text>" is required.');

  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;

  const body: Record<string, unknown> = {
    head_ref: headRef,
    title,
  };
  if (baseRef) body.base_ref = baseRef;
  if (description) body.description = description;
  if (sessionId) body.session_id = sessionId;

  let created: ChangeRequest;
  try {
    created = await postOpen(ctx.client, `/workspaces/${ctx.projectId}/change-requests`, body);
  } catch (err) {
    return surfaceApiError(err);
  }
  // 200 `updated: true`: this session's open request from the branch took the
  // new title; no second request exists (project flag `change_request_lifecycle`).
  // Read before the check reads below: a read of the request does not say it.
  const updated = created.updated === true;
  created = await waitForCheck(ctx, created);

  if (json) {
    const payload = await crJsonPayload(ctx, created);
    emitJson(updated ? { ...payload, change_request: { ...payload.change_request, updated: true } } : payload);
  } else {
    process.stdout.write(
      `\n  ${C.green}✓${C.reset} ${updated ? 'Updated' : 'Opened'} ${C.bold}CR #${created.number}${C.reset}: ${created.title}\n`,
    );
    process.stdout.write(
      `  ${C.dim}${displayBranch(created.head_ref)} → ${displayBranch(created.base_ref)}${C.reset}\n`,
    );
    printOutcome(created);
    process.stdout.write('\n');
    process.stdout.write(`  ${await changeRequestWebUrl(ctx, created.cr_id)}\n\n`);
  }

  // A CR whose head tip equals base shows "No changes detected" in the
  // dashboard and can't be applied — by far the most common cause is a
  // committed-but-never-pushed session branch. Catch it here, at open time,
  // while the author (usually an agent) can still fix it in one command. The
  // diff endpoint recomputes live, so pushing after this warning heals the
  // SAME CR — no need to reopen. Best-effort: never fail the open over it.
  try {
    const diff = await ctx.client.get<ChangeRequestDiffResponse>(
      `/workspaces/${ctx.projectId}/change-requests/${created.cr_id}/diff`,
    );
    if (diff.files_changed === 0) {
      process.stderr.write(
        `  ${C.yellow}⚠${C.reset} CR #${created.number} has NO changes — its head branch is identical to ${displayBranch(created.base_ref)}.\n    If you committed locally, push first: ${C.bold}git push origin HEAD${C.reset}\n    The CR updates automatically once the push lands.\n\n`,
      );
    }
  } catch {
    // Diff unavailable (e.g. transient mirror refresh) — the open succeeded,
    // don't fail or confuse the caller over a advisory check.
  }
  return 0;
}

async function crMerge(argv: string[], opts: CtxOpts): Promise<number> {
  let message: string | undefined;
  let allowSecrets = false;
  try {
    message = takeFlagValue(argv, ['--message', '-m']);
    allowSecrets = takeFlagBool(argv, ['--allow-secrets']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, argv[0]);
  if (!cr) return 1;

  let result: ChangeRequestMergeResponse;
  try {
    result = await ctx.client.post<ChangeRequestMergeResponse>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/merge`,
      { ...(message ? { message } : {}), ...(allowSecrets ? { allow_secrets: true } : {}) },
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  const sha = result.merge.merge_commit_sha.slice(0, 7);
  const label = result.merge.fast_forward ? 'fast-forward' : '3-way merge';
  process.stdout.write(
    `\n  ${C.green}✓${C.reset} Merged ${C.bold}CR #${cr.number}${C.reset} ${C.dim}(${label})${C.reset}  ${C.faded}${sha}${C.reset}\n`,
  );
  // The merge carried these requests' commits too, so they are merged (KRTX-3371).
  const also = result.also_merged ?? [];
  if (also.length > 0) {
    process.stdout.write(
      `  ${C.dim}Also merged ${also.map((other) => `#${other.number}`).join(', ')}: their commits landed with it.${C.reset}\n`,
    );
  }
  process.stdout.write('\n');
  return 0;
}

/**
 * Merge preview, on its own.
 *
 * `show` already prints it for an open CR, but a caller that only wants the
 * verdict — an agent deciding whether to resolve conflicts before it asks a
 * human — should not have to parse a whole panel or opt into `--json` on show.
 */
async function crMergePreview(
  ref: string | undefined,
  opts: CtxOpts,
  json = false,
): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, ref);
  if (!cr) return 1;

  let preview: ChangeRequestMergePreview;
  try {
    preview = await ctx.client.get<ChangeRequestMergePreview>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/merge-preview`,
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json) {
    emitJson(preview);
    return 0;
  }

  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.bold}#${cr.number}${C.reset}  ${displayBranch(cr.head_ref)} → ${displayBranch(cr.base_ref)}\n`,
  );
  printMergeVerdict(preview);
  // A conflicted CR cannot be shipped as it stands — say so in the exit code
  // too, so a script can branch on it without reading the text.
  return preview.can_merge || preview.is_up_to_date ? 0 : 1;
}

/**
 * "Request changes" — the human review decision the Review Center sends. It
 * records the note on the CR (CRs have no comment table) and delivers it to
 * the agent that opened the change, which then revises it.
 */
async function crRequestChanges(argv: string[], opts: CtxOpts, json = false): Promise<number> {
  let message: string | undefined;
  try {
    message = takeFlagValue(argv, ['--message', '--feedback', '-m']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const feedback = (message ?? '').trim();
  if (!feedback) return missing('--message "<what to change>"');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, argv[0]);
  if (!cr) return 1;

  let resp: { change_request: ChangeRequest; delivering: boolean };
  try {
    resp = await ctx.client.post<{ change_request: ChangeRequest; delivering: boolean }>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/request-changes`,
      { feedback },
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json) {
    emitJson(resp);
    return 0;
  }
  // `delivering` is the server saying it queued the note for the originating
  // session. It is false when there is none, or when you may not prompt it.
  // The agent reads it later, so never claim the agent received it.
  process.stdout.write(
    resp.delivering
      ? `${status.ok(`Delivering to the agent — it will revise ${C.bold}CR #${cr.number}${C.reset}`)}\n`
      : `${status.ok(`Saved on ${C.bold}CR #${cr.number}${C.reset}`)} ${C.dim}(not sent: no originating session you may prompt)${C.reset}\n`,
  );
  return 0;
}

async function crClose(ref: string | undefined, opts: CtxOpts): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, ref);
  if (!cr) return 1;

  try {
    await ctx.client.post<ChangeRequest>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/close`,
      {},
    );
  } catch (err) {
    return surfaceApiError(err);
  }
  process.stdout.write(`\n  ${C.faded}× Closed CR #${cr.number}${C.reset}\n\n`);
  return 0;
}

async function crReopen(ref: string | undefined, opts: CtxOpts): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, ref);
  if (!cr) return 1;

  try {
    await ctx.client.post<ChangeRequest>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/reopen`,
      {},
    );
  } catch (err) {
    return surfaceApiError(err);
  }
  process.stdout.write(`\n  ${C.green}● Reopened CR #${cr.number}${C.reset}\n\n`);
  return 0;
}
