import { loadAuth, loadAuthForHost } from '../api/auth.ts';
import {
  accountLabel,
  activeAccount,
  defaultProject,
  getHost,
  setActiveAccount,
} from '../api/config.ts';
import { ApiError, clientFromAuth } from '../api/client.ts';
import { selectFromList } from '../tui-select.ts';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  isNoWorkspaceError,
  noWorkspace,
  resolveAccountContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
  tokenRejectedLine,
} from '../command-helpers.ts';
import { NO_WORKSPACE_LINE } from '../api/no-workspace.ts';
import { C, help, pad, status } from '../style.ts';
import type { AccountMembership, MeResponse } from '../api/types.ts';
import type { DataBoundaryBlocker, DataBoundaryPart, DataBoundaryStatus } from '@kortix/sdk';

const HELP = help`Usage: kortix accounts <subcommand> [options]

Read and switch the account behind a workspace: the record that holds its
members, billing and plan. Each workspace has one account. To switch
workspace, use \`kortix workspaces use\` — it switches the account too. This
command stays for scripts. To switch instance instead, use
\`kortix hosts use\`; to sign in, \`kortix hosts login\`.

Inside a Kortix sandbox, plain commands use the delegated session identity,
not stored host credentials. KORTIX_DISABLE_SANDBOX_ENV_FILE=1 disables the
sandbox env-file fallback. To use stored credentials, also unset exported KORTIX_TOKEN,
KORTIX_API_URL, KORTIX_FRONTEND_URL and KORTIX_PROJECT_ID for that invocation.

Subcommands:
  ls                   List the accounts you belong to (--json)
  use [<slug|id>]      Switch the active account (interactive if omitted).
                       The slug is the first 8 characters of the id (ls).
  current              Print the active account (--json)
  info [<slug|id>]     Show one account (defaults to the active one) (--json)
  data-boundary [status|on|off] [--workspace <id>]
                       Show or change the EU data boundary of the active
                       workspace, or of --workspace (--json). On: every
                       feature that would send its data outside the EU is
                       refused. Changing it needs an owner or admin. It
                       turns on only when nothing is listed under
                       "Before it can turn on".
  data-boundary delete-sessions --yes [--workspace <id>]
                       Delete every session whose sandbox runs outside the
                       EU, so the boundary can turn on. Running work in them
                       stops. Each stays restorable for 30 days
                       (kortix sessions ls --deleted).

Global options:
  --host <name>  Use the named host for this invocation.
  --json         Machine-readable JSON output (read subcommands).
  -h, --help     Show this help.

Examples:
  kortix accounts ls
  kortix accounts use 1a2b3c4d
  kortix accounts data-boundary on
  kortix accounts data-boundary status --workspace <workspace-id>
  kortix accounts data-boundary delete-sessions --yes
  kortix workspaces ls        # lists every workspace you belong to
`;

export async function runAccounts(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;

  const sub = argv[0];
  const rest = argv.slice(1);
  let hostArg: string | undefined;
  try {
    hostArg = takeFlagValue(rest, ['--host']);
    if (hostArg === '') throw new Error('--host requires a value');
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  switch (sub) {
    case 'ls':
    case 'list':
      return accountsLs(takeFlagBool([...rest], ['--json']), hostArg);
    case 'use':
    case 'switch':
      return accountsUse(rest.find((a) => !a.startsWith('-')), hostArg);
    case 'current':
      return accountsCurrent(takeFlagBool([...rest], ['--json']), hostArg);
    case 'info':
    case 'show': {
      const restCopy = [...rest];
      const json = takeFlagBool(restCopy, ['--json']);
      return accountsInfo(restCopy.find((a) => !a.startsWith('-')), json, hostArg);
    }
    case 'data-boundary': {
      const restCopy = [...rest];
      let workspaceArg: string | undefined;
      try {
        workspaceArg = takeFlagValue(restCopy, ['--workspace', '--project', '--account']);
        if (workspaceArg === '') throw new Error('--workspace requires a value');
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      const json = takeFlagBool(restCopy, ['--json']);
      const yes = takeFlagBool(restCopy, ['--yes', '-y']);
      const action = restCopy.find((a) => !a.startsWith('-'));
      if (action === 'delete-sessions') return accountsDataBoundaryDelete(yes, json, hostArg, workspaceArg);
      return accountsDataBoundary(action, json, hostArg, workspaceArg);
    }
    default:
      process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
      return 2;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function requireAuth(hostArg?: string) {
  const auth = hostArg ? loadAuthForHost(hostArg) : loadAuth();
  if (!auth?.token) {
    process.stderr.write(`${status.err(hostArg ? `Not logged in to host "${hostArg}". Run \`kortix login --host ${hostArg}\`.` : 'Not logged in. Run `kortix login`.')}\n`);
    return null;
  }
  return auth;
}

/** Fetch the caller's account memberships. `/accounts/me` is identity-scoped,
 *  so it stays unscoped (no account_id query param). */
async function fetchAccounts(hostArg?: string): Promise<{ me: MeResponse } | number> {
  const auth = requireAuth(hostArg);
  if (!auth) return 1;
  const client = clientFromAuth(auth);
  try {
    const me = await client.get<MeResponse>('/me');
    return { me };
  } catch (err) {
    return surface(err);
  }
}

function accountJson(a: AccountMembership, active: boolean) {
  return {
    account_id: a.account_id,
    slug: a.slug,
    name: a.name,
    role: a.role,
    active,
  };
}

// ── ls ─────────────────────────────────────────────────────────────────────

async function accountsLs(json = false, hostArg?: string): Promise<number> {
  const result = await fetchAccounts(hostArg);
  if (typeof result === 'number') return result;
  const { me } = result;
  const activeId = (hostArg ? getHost(hostArg)?.account_id : activeAccount()?.id) ?? '';

  if (json) {
    emitJson(me.accounts.map((a) => accountJson(a, a.account_id === activeId)));
    return 0;
  }

  if (me.accounts.length === 0) {
    process.stdout.write(`${C.dim}${NO_WORKSPACE_LINE}${C.reset}\n`);
    return 0;
  }

  const nameW = Math.max(...me.accounts.map((a) => a.name.length), 4);
  const slugW = Math.max(...me.accounts.map((a) => a.slug.length), 4);
  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.dim}${pad('   NAME', nameW + 3)}   ${pad('SLUG', slugW)}   ROLE${C.reset}\n`,
  );
  for (const a of me.accounts) {
    const mark = a.account_id === activeId ? `${C.green}● ${C.reset}` : '  ';
    process.stdout.write(
      `${mark}${pad(a.name, nameW)}   ${pad(a.slug, slugW)}   ${C.faded}${a.role}${C.reset}\n`,
    );
  }
  const active = me.accounts.find((a) => a.account_id === activeId);
  process.stdout.write(`\n  ${C.green}●${C.reset}${C.dim} active${C.reset}`);
  if (active) {
    process.stdout.write(`${C.dim}: ${C.reset}${C.bold}${active.name}${C.reset}`);
  }
  process.stdout.write(
    `\n  ${C.dim}Switch with ${C.reset}${C.cyan}kortix accounts use <slug>${C.reset}\n\n`,
  );
  return 0;
}

// ── use ──────────────────────────────────────────────────────────────────

async function accountsUse(arg?: string, hostArg?: string): Promise<number> {
  const result = await fetchAccounts(hostArg);
  if (typeof result === 'number') return result;
  const { me } = result;
  if (me.accounts.length === 0) return noWorkspace();

  let target: AccountMembership | undefined;
  if (arg) {
    target = me.accounts.find((a) => a.account_id === arg || a.slug === arg);
    if (!target) {
      const known = me.accounts.map((a) => a.slug).join(', ');
      process.stderr.write(
        `${status.err(`No account "${arg}". You belong to: ${known}`)}\n`,
      );
      return 1;
    }
  } else {
    const activeId = (hostArg ? getHost(hostArg)?.account_id : activeAccount()?.id) ?? '';
    const picked = await selectFromList<AccountMembership>({
      title: 'Switch active account',
      items: me.accounts.map((a) => ({
        value: a,
        label: a.account_id === activeId ? `${a.name}  ${C.green}●${C.reset}` : a.name,
        sublabel: `${a.slug} · ${a.role}`,
      })),
      initialIndex: Math.max(0, me.accounts.findIndex((a) => a.account_id === activeId)),
    });
    if (!picked) {
      process.stdout.write(`${C.dim}Cancelled.${C.reset}\n`);
      return 0;
    }
    target = picked;
  }

  // Capture whether switching will orphan the current default workspace.
  const prevDefault = hostArg ? getHost(hostArg)?.default_project : defaultProject();
  setActiveAccount({ id: target.account_id, slug: target.slug, name: target.name }, hostArg);

  process.stdout.write(
    `${status.ok(`Active account is now ${C.bold}${target.name}${C.reset} ${C.faded}(${target.slug}, ${target.role})${C.reset}`)}\n`,
  );
  if (prevDefault && prevDefault.account_id !== target.account_id) {
    process.stdout.write(
      `  ${C.dim}Cleared the default workspace ${prevDefault.name ?? prevDefault.project_id} (it belongs to another account).${C.reset}\n` +
        `  ${C.dim}Set a new one with ${C.reset}${C.cyan}kortix workspaces use <id>${C.reset}\n`,
    );
  }
  return 0;
}

// ── current ──────────────────────────────────────────────────────────────

function accountsCurrent(json = false, hostArg?: string): number {
  const auth = requireAuth(hostArg);
  if (!auth) return 1;
  const host = hostArg ? getHost(hostArg) : null;
  const active = hostArg
    ? host?.account_id ? { id: host.account_id, slug: host.account_slug || host.account_id.slice(0, 8), name: host.account_name || '' } : null
    : activeAccount();
  if (!active) {
    // Both forms fail together: stdout stays valid JSON (null), exit 1, diagnostic on stderr.
    if (json) emitJson(null);
    process.stderr.write(
      `${status.err('No active account.')} Run ${C.cyan}kortix workspaces use${C.reset}.\n`,
    );
    return 1;
  }
  if (json) {
    emitJson({ account_id: active.id, slug: active.slug, name: active.name });
    return 0;
  }
  process.stdout.write(`${accountLabel(active)}\n`);
  return 0;
}

// ── info ───────────────────────────────────────────────────────────────────

async function accountsInfo(arg?: string, json = false, hostArg?: string): Promise<number> {
  const result = await fetchAccounts(hostArg);
  if (typeof result === 'number') return result;
  const { me } = result;
  const activeId = (hostArg ? getHost(hostArg)?.account_id : activeAccount()?.id) ?? '';
  const wanted = arg ?? activeId;
  const a = me.accounts.find((x) => x.account_id === wanted || x.slug === wanted);
  if (!a) {
    process.stderr.write(`${status.err(`No account "${wanted}".`)}\n`);
    return 1;
  }
  if (json) {
    emitJson(accountJson(a, a.account_id === activeId));
    return 0;
  }
  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.bold}${a.name}${C.reset}${a.account_id === activeId ? `  ${C.green}● active${C.reset}` : ''}\n`,
  );
  process.stdout.write(`  ${C.dim}slug       ${C.reset}${a.slug}\n`);
  process.stdout.write(`  ${C.dim}account_id ${C.reset}${a.account_id}\n`);
  process.stdout.write(`  ${C.dim}role       ${C.reset}${a.role}\n`);
  process.stdout.write('\n');
  return 0;
}

// ── data-boundary ──────────────────────────────────────────────────────────

const PART_STATE: Record<DataBoundaryPart['state'], string> = {
  in_eu: `${C.green}in EU${C.reset}`,
  blocked: `${C.dim}blocked${C.reset}`,
  open: `${C.yellow}outside EU${C.reset}`,
  depends: `${C.cyan}depends${C.reset}`,
};

async function accountsDataBoundary(
  action: string | undefined,
  json: boolean,
  hostArg?: string,
  workspaceArg?: string,
): Promise<number> {
  if (action !== undefined && !['status', 'on', 'off'].includes(action)) {
    process.stderr.write(`${status.err(`unknown action "${action}": use status, on, off or delete-sessions`)}\n`);
    return 2;
  }
  const ctx = resolveAccountContext({ workspaceArg, hostArg });
  if (!ctx) return 1;
  let result: DataBoundaryStatus;
  try {
    result =
      action === 'on' || action === 'off'
        ? await ctx.client.patch<DataBoundaryStatus>(`/accounts/${ctx.accountId}/data-boundary`, { boundary: action === 'on' ? 'eu' : null })
        : await ctx.client.get<DataBoundaryStatus>(`/accounts/${ctx.accountId}/data-boundary`);
  } catch (err) {
    const blockers = blockedBy(err);
    if (blockers) {
      if (json) emitJson((err as ApiError).body);
      process.stderr.write(`${status.err((err as ApiError).message)}\n`);
      for (const blocker of blockers) process.stderr.write(`  ${C.dim}•${C.reset} ${blocker.message}\n`);
      if (blockers.some((blocker) => blocker.id === 'sandbox')) process.stderr.write(`${DELETE_HINT}\n`);
      return 1;
    }
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(result);
    return 0;
  }
  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.bold}EU data boundary${C.reset}  ${result.boundary ? `${C.green}● on${C.reset}` : `${C.dim}○ off${C.reset}`}` +
      `${result.boundary && !result.complete ? `  ${C.yellow}some parts are still outside the EU${C.reset}` : ''}\n\n`,
  );
  // The state column fits the widest label ("outside EU"); the detail sits under the name.
  for (const part of result.parts) {
    process.stdout.write(`  ${pad(PART_STATE[part.state], 12)}${part.name}\n`);
    process.stdout.write(`  ${' '.repeat(12)}${C.dim}${part.detail}${C.reset}\n`);
  }
  if (result.blockers.length) {
    process.stdout.write(`\n  ${C.bold}Before it can turn on:${C.reset}\n`);
    for (const blocker of result.blockers) process.stdout.write(`  ${C.dim}•${C.reset} ${blocker.message}\n`);
    if (result.blockers.some((blocker) => blocker.id === 'sandbox')) process.stdout.write(`${DELETE_HINT}\n`);
  }
  process.stdout.write('\n');
  return 0;
}

const DELETE_HINT = `  ${C.dim}Delete those sessions: kortix accounts data-boundary delete-sessions --yes${C.reset}`;

interface DataBoundaryDeleteResult {
  deleted: number;
  not_allowed: number;
  failed: number;
  status: DataBoundaryStatus;
}

/** `data-boundary delete-sessions`: clears the sandbox blocker. Destructive, so it needs --yes. */
async function accountsDataBoundaryDelete(yes: boolean, json: boolean, hostArg?: string, workspaceArg?: string): Promise<number> {
  const ctx = resolveAccountContext({ workspaceArg, hostArg });
  if (!ctx) return 1;
  if (!yes) {
    let current: DataBoundaryStatus;
    try {
      current = await ctx.client.get<DataBoundaryStatus>(`/accounts/${ctx.accountId}/data-boundary`);
    } catch (err) {
      return surfaceApiError(err);
    }
    const count = current.blockers.find((blocker) => blocker.id === 'sandbox')?.count ?? 0;
    if (!count) {
      process.stdout.write(`${status.ok('No session keeps its sandbox outside the EU.')}\n`);
      return 0;
    }
    process.stderr.write(
      `${status.warn(`This deletes ${count === 1 ? '1 session' : `${count} sessions`}. Running work in them stops. Each stays restorable for 30 days.`)}\n` +
        `  Run again with --yes to delete them.\n`,
    );
    return 1;
  }
  let result: DataBoundaryDeleteResult;
  try {
    result = await ctx.client.post<DataBoundaryDeleteResult>(`/accounts/${ctx.accountId}/data-boundary/delete-sessions`, {});
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(result);
    return result.not_allowed + result.failed > 0 ? 1 : 0;
  }
  if (!result.deleted && !result.not_allowed && !result.failed) {
    process.stdout.write(`${status.ok('No session keeps its sandbox outside the EU.')}\n`);
    return 0;
  }
  const deleted = result.deleted === 1 ? '1 session' : `${result.deleted} sessions`;
  process.stdout.write(`${status.ok(`Deleted ${deleted}. Each stays restorable for 30 days: kortix sessions ls --deleted`)}\n`);
  if (result.not_allowed) {
    process.stderr.write(`${status.warn(`${result.not_allowed} not deleted: only a session's owner or a workspace manager can delete it.`)}\n`);
  }
  if (result.failed) process.stderr.write(`${status.warn(`${result.failed} could not be deleted. Run the command again.`)}\n`);
  const left = result.status.blockers.length;
  if (left) {
    process.stdout.write(`  ${left === 1 ? '1 item still blocks' : `${left} items still block`} the EU data boundary: kortix accounts data-boundary status\n`);
  }
  return result.not_allowed + result.failed > 0 ? 1 : 0;
}

/** The blockers of a 409 `data_boundary_blocked`, else null. */
function blockedBy(err: unknown): DataBoundaryBlocker[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body as { code?: unknown; blockers?: unknown } | null;
  return body?.code === 'data_boundary_blocked' && Array.isArray(body.blockers) ? (body.blockers as DataBoundaryBlocker[]) : null;
}

// ── error surface ──────────────────────────────────────────────────────────

function surface(err: unknown): number {
  if (isNoWorkspaceError(err)) return noWorkspace();
  if (err instanceof ApiError) {
    if (err.status === 401) {
      process.stderr.write(`${status.err(tokenRejectedLine(err.message))}\n`);
    } else {
      process.stderr.write(`${status.err(`HTTP ${err.status}: ${err.message}`)}\n`);
    }
    return 1;
  }
  process.stderr.write(`${status.err((err as Error).message)}\n`);
  return 1;
}
