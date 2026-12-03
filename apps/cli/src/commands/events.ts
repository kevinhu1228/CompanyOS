/**
 * `kortix events` — the workspace event log: every
 * occurrence in the workspace, in order. Read it, emit custom events, follow it
 * live, and run a short-lived monitor that emits an event when a command ends
 * or a condition holds.
 */
import { spawn } from 'node:child_process';
import type { EmittedWorkspaceEvent, WorkspaceEvent, WorkspaceEventDetail, WorkspaceEventPage, WorkspaceEventTypeCount } from '@kortix/sdk';
import type { ApiClient } from '../api/client.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, missing, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { C, help, pad, status } from '../style.ts';
import { printable } from './apps-events.ts';

const HELP = help`Usage: kortix events <subcommand> [options]

The workspace event log: every occurrence in the workspace, in order and kept
365 days. Messages from Slack, Teams, Telegram, Discord and email, webhooks,
schedules, connector and App events, change request merges, and the custom
events people, agents and Apps emit. A trigger with \`on: { event: "<type>" }\`
reacts to any of them (kortix triggers add … --on log --event <type>).

Subcommands:
  ls                      The newest events (or a page from --after).
  show <event-id>         One event, the events that caused it, the events it
                          caused, the sessions it started, and what happened
                          to it: handled, pending, failed, skipped or ignored,
                          with each handler run.
  emit <type> [--data <json>] [--subject <s>] [--id <your-id>] [--caused-by <event-id>]
                          Record a custom event. Every trigger that names the
                          type fires. --id makes a retry a no-op.
  tail                    Follow the log live (Ctrl+C stops).
  claim <subject> [--for 4h] [--note <text>]
                          Say you work on a subject (an issue, a lead, a
                          thread): a trigger that starts an agent skips its
                          events until you release it or the claim expires
                          (default 4h). Check first: kortix events ls --subject <subject>
  release <subject>       End your claim.
  types                   The types recorded in the last --days (default 30).
  watch --emit <type> -- <command…>
                          Run a command and emit one event when it ends:
                          { exit_code, duration_ms, stdout, stderr }.
  watch --emit <type> --until "<shell check>" [--every 60s] [--timeout 24h]
                          Run the check every --every until it exits 0, then
                          emit one event with its output. On --timeout, emit
                          the event with { timed_out: true } and exit 1.

Filters (ls, tail):
  --type <globs>          Type globs, comma-separated: "slack.*,*.message.received".
  --source <globs>        Source globs: "app:shop", "session:*", "person:*".
  --subject <s>           One subject: a thread, a session, a goal.
  --session <id>          Events about or from this session.
  --root <event-id>       Every event of the chain that starts at this event.
  --after <cursor> / --before <cursor> / --limit <n>
                          Page from an event's cursor (--json prints it; ls
                          prints the next one). A tail from a cursor never
                          misses a late commit.

Types:
  A type is lower case <domain>.<object>.<verb>: sales.lead.qualified. Kortix
  emits the domains slack, teams, telegram, discord, email, webhook, schedule,
  connector, app, change_request, session, goal, review, trigger, handler and
  kortix;
  a custom event uses any other domain.

Options:
  --workspace <id>        Workspace (default: linked or $KORTIX_PROJECT_ID).
  --host <name>           Operate against a non-default Kortix host.
  --json                  Machine-readable output (tail and watch: one JSON line per event).
  -h, --help              Show this help.

Examples:
  kortix events ls --type "*.message.received" --limit 20
  kortix events emit deal.stage.changed --subject deal-7 --data '{"stage":"won"}'
  kortix events watch --emit build.export.finished -- ./export.sh
  kortix events watch --emit vendor.reply.arrived --until "grep -q PAID status.txt" --every 5m --timeout 2d
  kortix triggers add "Handle {{ event.data }}" --on log --event vendor.reply.arrived
`;

const DURATION = /^(\d+)(ms|s|m|h|d)$/;

/** `90s`, `5m`, `2h`, `1d` in milliseconds, or null. */
export function parseDurationMs(value: string): number | null {
  const match = DURATION.exec(value.trim());
  if (!match) return null;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 'ms' | 's' | 'm' | 'h' | 'd'];
  return Number(match[1]) * unit;
}

/** At most this many characters of a command's output ride in the event. */
const OUTPUT_TAIL = 8_000;

/** The last OUTPUT_TAIL characters of a stream. */
export function outputTail(text: string): string {
  return text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text;
}

function query(flags: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [flag, key] of [['after', 'after'], ['before', 'before'], ['limit', 'limit'], ['type', 'type'], ['source', 'source'], ['subject', 'subject'], ['session', 'session_id'], ['root', 'root']] as const) {
    if (flags[flag] !== undefined) params.set(key, flags[flag]!);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function when(iso: string): string {
  return iso.slice(0, 19).replace('T', ' ');
}

function oneLine(event: WorkspaceEvent): string {
  const data = printable(JSON.stringify(event.data));
  return `  ${C.dim}${pad(String(event.position), 7)}${C.reset} ${when(event.time)}  ${C.cyan}${pad(printable(event.type), 32)}${C.reset} ${pad(printable(event.source), 28)} ${C.dim}${data.length > 70 ? `${data.slice(0, 69)}…` : data}${C.reset}\n`;
}

function printDetail(detail: WorkspaceEventDetail): void {
  const { event } = detail;
  const field = (label: string, value: string) => process.stdout.write(`  ${C.dim}${pad(label, 10)}${C.reset}${value}\n`);
  process.stdout.write(`\n  ${C.bold}${printable(event.type)}${C.reset} ${C.dim}#${event.position} ${event.id}${C.reset}\n`);
  field('source', printable(event.source));
  if (event.subject) field('subject', printable(event.subject));
  field('time', event.time);
  if (event.actor) field('actor', `${event.actor.type}${event.actor.id ? ` ${printable(event.actor.id)}` : ''}`);
  if (event.session_id) field('session', event.session_id);
  field('depth', String(event.depth));
  const handled = detail.handled ?? 'ignored';
  const tone = handled === 'handled' ? C.green : handled === 'failed' ? C.red : handled === 'ignored' ? C.dim : C.yellow;
  field('handled', `${tone}${handled}${C.reset}${handled === 'ignored' ? `${C.dim} (no trigger names ${printable(event.type)})${C.reset}` : ''}`);
  process.stdout.write(`  ${C.dim}data${C.reset}\n${printable(JSON.stringify(event.data, null, 2)).replace(/^/gm, '    ')}\n`);
  if (detail.causes.length > 0) {
    process.stdout.write(`\n  ${C.dim}Caused by (nearest first)${C.reset}\n`);
    for (const cause of detail.causes) process.stdout.write(oneLine(cause));
  }
  if (detail.effects.length > 0) {
    process.stdout.write(`\n  ${C.dim}Caused${C.reset}\n`);
    for (const effect of detail.effects) process.stdout.write(oneLine(effect));
  }
  if ((detail.handlers ?? []).length > 0) {
    process.stdout.write(`\n  ${C.dim}Handlers${C.reset}\n`);
    for (const run of detail.handlers) {
      const reason = run.reason ? `  ${C.dim}${printable(run.reason).slice(0, 80)}${C.reset}` : '';
      process.stdout.write(`  ${pad(printable(run.trigger), 28)} ${pad(run.source, 14)} ${pad(run.status, 8)}${run.session_id ? ` ${run.session_id}` : ''}${reason}\n`);
    }
  }
  if (detail.sessions.length > 0) {
    process.stdout.write(`\n  ${C.dim}Started sessions${C.reset}\n`);
    for (const session of detail.sessions) {
      process.stdout.write(`  ${session.session_id}  ${session.agent}${session.trigger_slug ? `  ${C.dim}trigger ${session.trigger_slug}${C.reset}` : ''}\n`);
    }
  }
  process.stdout.write('\n');
}

async function emit(client: ApiClient, projectId: string, body: Record<string, unknown>): Promise<EmittedWorkspaceEvent> {
  const { events } = await client.post<{ events: EmittedWorkspaceEvent[] }>(`/workspaces/${encodeURIComponent(projectId)}/events`, body);
  return events[0]!;
}

function run(command: string[] | string): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = Array.isArray(command)
      ? spawn(command[0]!, command.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = outputTail(stdout + chunk.toString());
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = outputTail(stderr + chunk.toString());
    });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}`, ms: Date.now() - started }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started }));
  });
}

async function watch(
  client: ApiClient,
  projectId: string,
  flags: Record<string, string | undefined>,
  command: string[],
  json: boolean,
): Promise<number> {
  const type = flags.emit;
  if (!type) return missing('--emit <type>: the event to record, e.g. --emit build.export.finished');
  const base = { type, ...(flags.subject ? { subject: flags.subject } : {}) };
  const report = (event: EmittedWorkspaceEvent, data: Record<string, unknown>) => {
    if (json) emitJson({ event, data });
    else process.stdout.write(`${status.ok(`Emitted ${C.bold}${type}${C.reset} #${event.position} ${C.dim}${event.id}${C.reset}`)}\n`);
  };

  if (flags.until) {
    const every = parseDurationMs(flags.every ?? '60s');
    const timeout = flags.timeout ? parseDurationMs(flags.timeout) : null;
    if (!every || every < 1_000) return fail('--every is a duration of at least 1s: 30s, 5m, 1h');
    if (flags.timeout && !timeout) return fail('--timeout is a duration: 30m, 24h, 2d');
    const started = Date.now();
    let checks = 0;
    for (;;) {
      checks += 1;
      const result = await run(flags.until);
      if (result.code === 0) {
        const data = { condition: flags.until, checks, waited_ms: Date.now() - started, stdout: result.stdout };
        report(await emit(client, projectId, { ...base, data }), data);
        return 0;
      }
      if (timeout && Date.now() - started + every > timeout) {
        const data = { condition: flags.until, checks, waited_ms: Date.now() - started, timed_out: true, stdout: result.stdout, stderr: result.stderr };
        report(await emit(client, projectId, { ...base, data }), data);
        return 1;
      }
      await new Promise((resolve) => setTimeout(resolve, every));
    }
  }

  if (command.length === 0) return missing('a command after --, or --until "<shell check>"');
  const result = await run(command);
  const data = { command: command.join(' '), exit_code: result.code, duration_ms: result.ms, stdout: result.stdout, stderr: result.stderr };
  report(await emit(client, projectId, { ...base, data }), data);
  return result.code;
}

export async function runEvents(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;
  // Everything after `--` is the watched command, untouched by flag parsing.
  const dash = argv.indexOf('--');
  const command = dash === -1 ? [] : argv.slice(dash + 1);
  const rest = dash === -1 ? [...argv] : argv.slice(0, dash);

  let flags: Record<string, string | undefined>;
  let json = false;
  try {
    flags = {
      type: takeFlagValue(rest, ['--type']),
      source: takeFlagValue(rest, ['--source']),
      subject: takeFlagValue(rest, ['--subject']),
      session: takeFlagValue(rest, ['--session']),
      root: takeFlagValue(rest, ['--root']),
      after: takeFlagValue(rest, ['--after']),
      before: takeFlagValue(rest, ['--before']),
      limit: takeFlagValue(rest, ['--limit']),
      data: takeFlagValue(rest, ['--data']),
      id: takeFlagValue(rest, ['--id']),
      causedBy: takeFlagValue(rest, ['--caused-by']),
      days: takeFlagValue(rest, ['--days']),
      emit: takeFlagValue(rest, ['--emit']),
      until: takeFlagValue(rest, ['--until']),
      every: takeFlagValue(rest, ['--every']),
      timeout: takeFlagValue(rest, ['--timeout']),
      for: takeFlagValue(rest, ['--for']),
      note: takeFlagValue(rest, ['--note']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const sub = rest.shift() ?? 'ls';
  if (!['ls', 'list', 'show', 'get', 'emit', 'tail', 'types', 'watch', 'claim', 'release'].includes(sub)) {
    return fail(`Unknown subcommand "${sub}". Run \`kortix events --help\`.`);
  }
  let data: Record<string, unknown> | undefined;
  if (flags.data !== undefined) {
    try {
      const parsed = JSON.parse(flags.data) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('--data is a JSON object');
      data = parsed as Record<string, unknown>;
    } catch {
      return fail('--data is a JSON object, e.g. --data \'{"stage":"won"}\'');
    }
  }

  const ctx = await resolveProjectContext({ projectArg: flags.project, hostArg: flags.host });
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  const base = `/workspaces/${encodeURIComponent(projectId)}/events`;
  try {
    if (sub === 'emit') {
      const type = rest[0];
      if (!type) return missing('the event type, e.g. kortix events emit deal.stage.changed');
      const event = await emit(client, projectId, {
        type,
        ...(flags.subject ? { subject: flags.subject } : {}),
        ...(data ? { data } : {}),
        ...(flags.id ? { id: flags.id } : {}),
        ...(flags.causedBy ? { caused_by: flags.causedBy } : {}),
      });
      if (json) emitJson(event);
      else {
        process.stdout.write(`${status.ok(`${event.deduped ? 'Already recorded' : 'Emitted'} ${C.bold}${type}${C.reset} #${event.position} ${C.dim}${event.id}${C.reset}`)}\n`);
        if (!event.deduped) {
          const runs = event.handlers ?? 0;
          process.stdout.write(`  ${C.dim}${runs === 0 ? 'No trigger names this type: nothing runs.' : `${runs} handler run${runs === 1 ? '' : 's'} queued.`} Follow it: kortix events show ${event.id}${C.reset}\n`);
        }
      }
      return 0;
    }
    if (sub === 'claim' || sub === 'release') {
      const subject = rest[0];
      if (!subject) return missing(`a subject, e.g. kortix events ${sub} issue/123`);
      let ttl: number | undefined;
      if (sub === 'claim' && flags.for) {
        const match = /^(\d+)\s*(m|h|d)$/.exec(flags.for.trim());
        if (!match) return fail('--for is a duration in minutes, hours or days: 30m, 4h, 2d');
        ttl = Number(match[1]) * { m: 60, h: 3600, d: 86_400 }[match[2] as 'm' | 'h' | 'd'];
      }
      const event = await emit(client, projectId, {
        type: sub === 'claim' ? 'work.claimed' : 'work.released',
        subject,
        data: {
          ...(process.env.KORTIX_SESSION_ID ? { by: `session ${process.env.KORTIX_SESSION_ID}` } : {}),
          ...(ttl ? { ttl_seconds: ttl } : {}),
          ...(flags.note ? { note: flags.note } : {}),
        },
      });
      if (json) emitJson(event);
      else if (sub === 'claim') {
        process.stdout.write(`${status.ok(`Claimed ${C.bold}${subject}${C.reset} for ${flags.for ?? '4h'}: a trigger that starts an agent skips its events until you release it`)}\n`);
        process.stdout.write(`  ${C.dim}Release: kortix events release ${subject}${C.reset}\n`);
      } else process.stdout.write(`${status.ok(`Released ${C.bold}${subject}${C.reset}`)}\n`);
      return 0;
    }
    if (sub === 'show' || sub === 'get') {
      const id = rest[0];
      if (!id) return missing('an event id: kortix events show <event-id>');
      const detail = await client.get<WorkspaceEventDetail>(`${base}/${encodeURIComponent(id)}`);
      if (json) emitJson(detail);
      else printDetail(detail);
      return 0;
    }
    if (sub === 'types') {
      const days = flags.days ? `?days=${encodeURIComponent(flags.days)}` : '';
      const { types } = await client.get<{ types: WorkspaceEventTypeCount[] }>(`${base}/types${days}`);
      if (json) {
        emitJson({ types });
        return 0;
      }
      if (types.length === 0) {
        process.stdout.write(`  ${C.dim}No events recorded in this window.${C.reset}\n`);
        return 0;
      }
      const width = Math.min(Math.max(...types.map((t) => t.type.length), 4), 60);
      process.stdout.write(`\n  ${C.dim}${pad('TYPE', width)}  ${pad('COUNT', 8)}LAST${C.reset}\n`);
      for (const t of types) process.stdout.write(`  ${pad(printable(t.type), width)}  ${pad(String(t.count), 8)}${when(t.last_at)}\n`);
      process.stdout.write('\n');
      return 0;
    }
    if (sub === 'watch') return await watch(client, projectId, flags, command, json);
    if (sub === 'tail') {
      let cursor = flags.after ?? (await client.get<WorkspaceEventPage>(`${base}?limit=1`)).head_cursor;
      if (!json) process.stderr.write(`${C.dim}Following the event log. Ctrl+C stops.${C.reset}\n`);
      for (;;) {
        const page = await client.get<WorkspaceEventPage>(`${base}${query({ ...flags, after: cursor, before: undefined, limit: '200' })}`);
        for (const event of page.events) {
          cursor = event.cursor;
          if (json) process.stdout.write(`${JSON.stringify(event)}\n`);
          else process.stdout.write(oneLine(event));
        }
        if (page.events.length < 200) await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
    const page = await client.get<WorkspaceEventPage>(`${base}${query(flags)}`);
    if (json) {
      emitJson(page);
      return 0;
    }
    if (page.events.length === 0) {
      process.stdout.write(`  ${C.dim}No events match.${C.reset}\n`);
      return 0;
    }
    process.stdout.write(`\n  ${C.dim}${pad('#', 7)} ${pad('TIME (UTC)', 19)}  ${pad('TYPE', 32)} ${pad('SOURCE', 28)} DATA${C.reset}\n`);
    for (const event of page.events) process.stdout.write(oneLine(event));
    const older = page.events[page.events.length - 1]!.cursor;
    process.stdout.write(`\n  ${C.dim}${page.events.length} event${page.events.length === 1 ? '' : 's'}. Details: kortix events show <id>. Older: --before ${older}${C.reset}\n\n`);
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
