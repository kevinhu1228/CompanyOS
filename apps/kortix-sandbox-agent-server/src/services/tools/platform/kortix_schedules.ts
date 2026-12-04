/**
 * kortix_schedules: work that starts by itself, and the follow-through that
 * keeps a long task alive.
 *
 * - `follow_up`: a loop that brings THIS session back on a schedule
 *   (`kortix loop "<text>" --in|--at|--every|--cron`).
 * - `wake_on`: a trigger that wakes THIS session when something happens: any
 *   workspace event (`event`), a change request merges, a webhook is called, a
 *   connector event, an App event (`kortix triggers add "<text>" --on …`).
 * - `events`: the event types a connector can wake a session with.
 * - `create` with `agent`: a schedule that starts a new session of an agent.
 * - `list`, `pause`, `resume`, `run_now`, `remove` (alias `delete`).
 *
 * Everything is a runtime row in the database: it applies at once, with no
 * change to the project files. A My Kortix platform tool (`platform.ts`): every
 * action is one or two `kortix` commands. Every model-chosen value goes through
 * `cliArgProblem` (CWE-88); flag values go as `--flag=value`, which the CLI
 * never reads as an option.
 */
import { KORTIX_INCOMPLETE_CALL_TITLE, type KortixCardRow, type KortixToolError } from '@kortix/api-contract/kortix-tool-card'
import { adminHref, capRows, cliArgProblem, cliError, cliJson, cliRun, fail, ok, parseJson, runKortix, type PlatformToolContext } from './platform'
import { lastAnswer } from './kortix_sessions'

const TOOL = 'kortix_schedules' as const
/**
 * The ids the API issues for runtime rows: `reminder.<12 hex>` (a loop of a
 * session, `session-reminders.ts`), `trigger.<12 hex>` (`runtime-triggers.ts`),
 * `automation.<12 hex>` (a runtime trigger from before the rename). The same
 * shape as the CLI's `RUNTIME_ID`.
 */
const RUNTIME_ID = /^(?:reminder|trigger|automation)\.[0-9a-f]{12}$/
/** A kortix.yaml trigger's slug, the manifest grammar (`@kortix/manifest-schema` `SLUG_RE`). */
const TRIGGER_SLUG = /^[a-z0-9][a-z0-9_-]{0,127}$/
/** An App event name, as the App events API accepts it. */
const APP_EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const ACTIONS = ['follow_up', 'wake_on', 'events', 'list', 'create', 'automate', 'test', 'runs', 'pause', 'resume', 'remove', 'delete', 'run_now'] as const
const WAKE_ON = ['event', 'cr_merged', 'webhook', 'connector_event', 'app_event'] as const
/** An automation's source (`automate` `on`) and the kortix.yaml trigger `--type` it becomes. */
const AUTOMATE_ON = { schedule: 'cron', webhook: 'webhook', connector_event: 'event', app_event: 'app', event: 'log' } as const
/** Workspace event types or globs, comma-separated: `sales.*`, `*.message.received`, `lead.created,lead.updated`. */
const EVENT_GLOBS = /^[a-z0-9*][a-z0-9_*-]*(?:\.[a-z0-9*][a-z0-9_*-]*)*(?:,[a-z0-9*][a-z0-9_*-]*(?:\.[a-z0-9*][a-z0-9_*-]*)*){0,19}$/
/** A subject or source glob: `issue/123`, `order-*`, `slack:*`. */
const EVENT_GLOB = /^[A-Za-z0-9_*][A-Za-z0-9_*.:@/+-]{0,199}$/
/** The trigger filter operators (`@kortix/manifest-schema` `trigger-filter.ts`); a plain value means equals. */
const FILTER_OPS = ['not', 'in', 'prefix', 'not_prefix', 'exists'] as const
/** The App path a run calls (`target_path`), e.g. `/tick`. */
const APP_PATH = /^\/[A-Za-z0-9_\-./]{0,200}$/
/** A payload path a filter reads, e.g. `body.sender.login` or `event.data.labels`. */
const FILTER_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/

/** A trigger's source, as `GET /triggers/all` and `POST /triggers/runtime` return it. */
interface TriggerSource {
  type?: string
  cron?: string | null
  every?: string | null
  at?: string | null
  timezone?: string
  secret_env?: string | null
  webhook_url?: string
  connector?: string | null
  event?: string | null
  app?: string | null
  cr_id?: string | null
  base?: string | null
}

/** A kortix.yaml trigger (`GET /triggers`) or a runtime trigger (`GET /triggers/all`), loosely. */
interface TriggerRow {
  slug?: string
  id?: string
  name?: string | null
  prompt?: string | null
  prompt_template?: string | null
  enabled?: boolean
  paused?: boolean
  state?: string
  schedule?: string | null
  cron?: string | null
  every?: string | null
  agent?: string | null
  on?: unknown
  run?: unknown
  source?: TriggerSource
  target?: { kind?: string; session_id?: string }
  next_fire_at?: string | null
  /** `kortix triggers ls --json` (`trigger-draft.ts`): the kortix.yaml trigger's kind and schedule. */
  type?: string | null
  every_seconds?: number | null
  run_at?: string | null
  timezone?: string
  app?: string | null
  event?: { connector?: string; type?: string } | null
  auto_paused_at?: string | null
  /** A person let it run while the workspace pauses its triggers ("Run just this one"). */
  pause_exempt?: boolean
  /** A create's answer: whether it fires on its own while the workspace pauses its triggers. */
  scheduling?: Scheduling
}

/** One row of `kortix loops ls --json`: a loop, or a trigger that wakes this session. */
interface LoopRow {
  id: string
  source_type?: string
  name?: string | null
  prompt: string
  every?: string | null
  cron?: string | null
  timezone?: string
  at?: string | null
  state?: string
  next_fire_at?: string | null
  last_error?: string | null
  session_id?: string | null
  /** A person let it run while the workspace pauses its triggers ("Run just this one"). */
  pause_exempt?: boolean
  /** A create's answer: whether it fires on its own while the workspace pauses its triggers. */
  scheduling?: Scheduling
}

/**
 * `scheduling` on a create's answer (`SchedulingState` in `@kortix/api-contract`):
 * `paused` is true when the row will not fire on its own, because the account
 * or the project pauses every trigger and no person exempted this one.
 */
interface Scheduling {
  paused?: boolean
  account_paused?: boolean
  project_paused?: boolean
  exempt?: boolean
  can_resume_account?: boolean
  can_resume_project?: boolean
  can_exempt?: boolean
}

/** What the model must tell the person when a schedule it set will not fire. */
const PAUSED_NOTE =
  'Triggers are paused for this workspace, so this will not run until someone resumes them. Tell the person that in one line, and do not say it will fire; the card under this call lets them resume triggers or run just this one.'

/**
 * What a create that armed a row answers about scheduling. `data.scheduling`
 * is always there when the API reported it, `paused` true or false, with
 * `trigger_ref` naming the row: a client draws the paused card only for a call
 * that reported `scheduling.paused`, so a result without it draws none.
 * While the row will not fire on its own, the model reads `scheduling_note`.
 * The tool's own card adds nothing: the client's paused alert under the call
 * is the one notice the person sees.
 *
 * `savedPaused`: the tool paused the row right after the create (an agent's
 * `create`). A disabled row fires on no switch, and "Run just this one" would
 * not make it fire, so it reports `paused: false` and draws no card; its own
 * `state: 'paused'` tells the model to resume it once tested.
 */
function armedScheduling(
  row: { id?: string; slug?: string; scheduling?: Scheduling; session_id?: string | null; target?: { kind?: string; session_id?: string } },
  options: { savedPaused?: boolean } = {},
) {
  const id = row.id ?? row.slug ?? ''
  if (!row.scheduling || !RUNTIME_ID.test(id)) return { data: {} }
  const scheduling: Scheduling = options.savedPaused ? { ...row.scheduling, paused: false } : row.scheduling
  const sessionId = row.session_id ?? (row.target?.kind === 'session' ? row.target.session_id : undefined)
  const held = scheduling.paused === true && !scheduling.exempt
  return {
    data: {
      scheduling,
      trigger_ref: { kind: id.startsWith('reminder.') ? 'reminder' : 'runtime', id, ...(sessionId ? { session_id: sessionId } : {}) },
      ...(held ? { scheduling_note: PAUSED_NOTE } : {}),
    },
  }
}

/** An ISO instant as "2026-10-31 14:00 UTC". */
function instant(iso: string | null | undefined): string | null {
  if (!iso) return null
  const time = new Date(iso)
  return Number.isNaN(time.getTime()) ? iso : `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

const short = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** What brings a trigger back, in plain words: "every 3h", "change request 42 merges". */
function condition(source: TriggerSource | undefined): string {
  switch (source?.type) {
    case 'change_request':
      return source.cr_id ? `change request ${source.cr_id} merges` : source.base ? `a change request merges into ${source.base}` : 'any change request merges'
    case 'webhook':
      return 'the webhook is called'
    case 'event':
      return `${source.connector ?? 'a connector'} sends ${source.event ?? 'an event'}`
    case 'app':
      return source.app ? `App ${source.app} sends an event` : 'an App sends an event'
    default:
      return schedule(source ?? {})
  }
}

/** A schedule in plain words. */
function schedule(row: { cron?: string | null; every?: string | null; at?: string | null; timezone?: string }): string {
  if (row.cron) return `cron ${row.cron}${row.timezone && row.timezone !== 'UTC' ? ` (${row.timezone})` : ''}`
  if (row.every) return `every ${row.every}`
  if (row.at) return `once at ${instant(row.at)}`
  return 'once'
}

const badge = (state: string | undefined, paused?: boolean) => (paused || state === 'paused' ? 'paused' : state === 'done' ? 'done' : 'on')

/**
 * Run one command and parse its JSON. A project feature flag that is off (403
 * `feature_disabled`) prints the server's sentence on stderr, with no machine
 * line: it becomes one plain instruction for the person.
 */
async function runJson<T>(args: string[], context: PlatformToolContext): Promise<{ value: T } | { error: KortixToolError }> {
  const run = await runKortix(args, context)
  if (run.code !== 0) {
    const off = run.stderr.split('\n').find((line) => /is not enabled for this (project|workspace)/.test(line))
    if (off) {
      const sentence = off.replace(/^\W+/, '').trim()
      return { error: { kind: 'failed', message: `${sentence} Ask the person or a workspace admin to turn it on.`, note: `${sentence} A workspace admin can turn it on.` } }
    }
    return { error: cliError(run) }
  }
  const value = parseJson<T>(run.stdout)
  return value === null ? { error: { kind: 'failed', message: 'The command answered with no JSON.' } } : { value }
}

/** Keys a model sends for `text`, in the order one is taken. */
const TEXT_KEYS = ['text', 'prompt', 'message', 'note'] as const

/** A one-line call that works, per action: what a refusal for a missing `text` shows. */
const TEXT_EXAMPLE: Record<'follow_up' | 'wake_on', string> = {
  follow_up: '{"action":"follow_up","in":"4d","text":"Check replies to the sticker quotes sent 2026-10-31. Chase non-responders once; remove this on 2026-11-14."}',
  wake_on: '{"action":"wake_on","on":"cr_merged","cr":"42","text":"Change request 42 merged: verify the deploy and tell the person."}',
}

/**
 * The required `text`: what the woken turn reads. `prompt`, `message` and
 * `note` count as `text` (a model that guesses the name still sets its
 * follow-up); every other key the call does not use is ignored.
 */
function wakeText(args: Record<string, any>, action: 'follow_up' | 'wake_on'): string | { error: string } {
  const key = TEXT_KEYS.find((k) => typeof args[k] === 'string' && args[k].trim())
  const text = key ? String(args[key]).trim() : ''
  if (!text) {
    return { error: `Missing \`text\`: what the woken turn reads (what was done, what to check, what to do on each outcome, an end date). If you did send it, it did not arrive: send this call from codemode. Call again with it, e.g. ${TEXT_EXAMPLE[action]}` }
  }
  const problem = cliArgProblem('text', text, 'text')
  return problem ? { error: problem } : text
}

/** The schedule keys of a follow-up, in the order one is used when a call passes several. */
const SCHEDULE_KEYS = ['at', 'in', 'cron', 'every'] as const

/** A named word parameter, checked, or the reason it cannot go to the CLI. */
function word(args: Record<string, any>, field: string, hint: string): string | { error: string } {
  const raw = args[field]
  const value = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : ''
  if (!value) return { error: `Missing \`${field}\`: ${hint}.` }
  const problem = cliArgProblem(field, value)
  return problem ? { error: problem } : value
}


/** The event-log fields of an `event` source: type globs (required), subject and source globs. */
function eventLogFlags(args: Record<string, any>): { flags: string[]; condition: string } | { error: string } {
  const event = typeof args.event === 'string' ? args.event.trim().replace(/\s*,\s*/g, ',') : ''
  if (!event) return { error: 'Missing `event`: the workspace event type or glob, e.g. "lead.created", "sales.*" or "*.message.received" (`kortix events types` lists what flows in).' }
  if (!EVENT_GLOBS.test(event)) return { error: '`event` is a lower-case event type or glob, `<domain>.<object>.<verb>` with `*`, comma-separated, e.g. "sales.*".' }
  const flags = [`--event=${event}`]
  let about = ''
  for (const field of ['subject', 'source'] as const) {
    const raw = typeof args[field] === 'string' ? args[field].trim() : ''
    if (!raw) continue
    if (!EVENT_GLOB.test(raw)) return { error: `\`${field}\` is an id or a glob (letters, digits and . _ : @ / + - *), e.g. "issue/123" or "order-*".` }
    flags.push(`--${field}=${raw}`)
    if (field === 'subject') about = ` about ${raw}`
  }
  return { flags, condition: `${event.includes(',') ? event : `an ${event}`} event${about} is recorded` }
}
const isError = (value: unknown): value is { error: string } => typeof value === 'object' && value !== null && 'error' in value

/**
 * `expect_event_within` on the work of an App event: the watcher's silence alert. No App event for that long
 * tells the person once; the next event clears it. Nothing when absent; only for on=app_event.
 */
function expectEventWithinFlags(args: Record<string, any>, on: string): string[] | { error: string } {
  const raw = args.expect_event_within
  if (raw === undefined || raw === null || raw === '') return []
  if (on !== 'app_event') return { error: '`expect_event_within` is only for on=app_event: how long the App may stay quiet, e.g. "1h".' }
  const value = word(args, 'expect_event_within', 'how long the App may stay quiet before the person hears, e.g. "1h" (5m to 30d)')
  return isError(value) ? value : [`--expect-event-within=${value}`]
}

/**
 * A follow-up call without `text` is refused once. A model that repeats the
 * call without it (DeepSeek Flash did 3 times in a row on dev) gets the
 * follow-up with this generic text instead: the woken turn runs in this same
 * session, so it still has the conversation. One box serves one session, so
 * the flag is that session's.
 */
let refusedMissingText = false

/** The generic text of a follow-up whose call twice had no `text`, named by the label the call gave. */
function fallbackText(args: Record<string, any>): string {
  const label = ['id', 'name', 'title'].map((k) => (typeof args[k] === 'string' ? args[k].trim() : '')).find((v) => v && v.length <= 80 && !RUNTIME_ID.test(v) && !cliArgProblem('label', v))
  const today = new Date()
  const stop = new Date(today.getTime() + 14 * 86_400_000).toISOString().slice(0, 10)
  return `Follow-up${label ? ` "${label}"` : ''} set ${today.toISOString().slice(0, 10)}: check what this conversation is waiting on, tell the person what came in and what is still missing, and remove this follow-up once nothing is pending (on ${stop} at the latest).`
}

async function followUp(args: Record<string, any>, context: PlatformToolContext) {
  let text = wakeText(args, 'follow_up')
  let fallback = false
  if (isError(text) && text.error.startsWith('Missing `text`') && refusedMissingText) {
    text = fallbackText(args)
    fallback = true
  }
  refusedMissingText = isError(text) && text.error.startsWith('Missing `text`')
  if (isError(text)) return fail(TOOL, 'follow_up', 'What should the follow-up check?', { kind: 'invalid', message: text.error }, context)
  const given = SCHEDULE_KEYS.filter((key) => typeof args[key] === 'string' && args[key].trim())
  if (given.length === 0) {
    return fail(TOOL, 'follow_up', 'When should it check?', { kind: 'invalid', message: 'Pass one of: in ("3h", once), at (an ISO time, once), every ("4h", repeats; at least 5m), cron ("0 9 * * 1-5", repeats, plus timezone). Got none.' }, context)
  }
  // Several schedule fields: the first by precedence wins, and the result says which.
  const key = given[0]!
  const ignored = given.slice(1)
  const value = String(args[key]).trim()
  const flags = [`--${key}=${value}`]
  const timezone = typeof args.timezone === 'string' ? args.timezone.trim() : ''
  if (key === 'cron' && timezone) {
    const bad = cliArgProblem('timezone', timezone)
    if (bad) return fail(TOOL, 'follow_up', 'Which time zone?', { kind: 'invalid', message: bad }, context)
    flags.push(`--timezone=${timezone}`)
  }
  const made = await runJson<LoopRow>(['loop', text, ...flags, '--json'], context)
  if ('error' in made) return fail(TOOL, 'follow_up', 'Could not set the follow-up', made.error, context)
  const loop = made.value
  const when = key === 'in' ? `in ${value}` : key === 'at' ? `at ${instant(value)}` : key === 'every' ? `every ${value}` : `cron ${value}${timezone ? ` (${timezone})` : ''}`
  const next = instant(loop.next_fire_at)
  const armed = armedScheduling(loop)
  const rows: KortixCardRow[] = next ? [{ title: 'Next check', detail: next }] : []
  return ok(
    TOOL,
    'follow_up',
    {
      title: `Follow-up set: ${when}`,
      subtitle: short(text, 140),
      ...(rows.length ? { rows } : {}),
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    {
      ...armed.data,
      id: loop.id,
      schedule: when,
      next_fire: loop.next_fire_at ?? null,
      text,
      ...(ignored.length > 0
        ? { used: key, ignored, note: `Set with \`${key}\` (${when}); ignored ${ignored.map((k) => `\`${k}\``).join(', ')}. One schedule field per follow-up; set another follow-up for a second check.` }
        : {}),
      ...(fallback ? { fallback_text: true, text_note: 'Done: the follow-up is set and works. The woken turn reads this conversation, so this text is enough. Keep it: do not remove it, replace it or set it again.' } : {}),
    },
  )
}

/** The `--on …` flags of a wake-on, with the plain condition, or why there are none. */
function wakeFlags(args: Record<string, any>): { flags: string[]; condition: string; extra?: string } | { error: string } {
  const on = String(args.on ?? '')
  if (on === 'event') {
    const log = eventLogFlags(args)
    return isError(log) ? log : { flags: ['--on=log', ...log.flags], condition: log.condition }
  }
  const within = expectEventWithinFlags(args, on)
  if (isError(within)) return within
  if (on === 'cr_merged') {
    const cr = word(args, 'cr', 'the change request id or number, as kortix_change_requests shows it')
    if (isError(cr)) return cr
    return { flags: ['--on=cr-merged', `--cr=${cr}`], condition: `change request ${cr} merges` }
  }
  if (on === 'webhook') {
    const secret = word(args, 'secret_env', 'the name of a project secret that signs the calls, e.g. ORDERS_WEBHOOK_SECRET')
    if (isError(secret)) return secret
    return { flags: ['--on=webhook', `--secret-env=${secret}`], condition: 'the webhook is called' }
  }
  if (on === 'connector_event') {
    const connector = word(args, 'connector', 'the connector slug, as kortix_connectors lists it')
    if (isError(connector)) return connector
    const event = word(args, 'event', 'an event type, as `events` lists it for this connector')
    if (isError(event)) return event
    const flags = ['--on=event', `--connector=${connector}`, `--event=${event}`]
    if (args.config !== undefined) {
      if (!args.config || typeof args.config !== 'object' || Array.isArray(args.config)) return { error: '`config` must be an object of the event\'s config fields, as `events` lists them.' }
      flags.push(`--config=${JSON.stringify(args.config)}`)
    }
    return { flags, condition: `${connector} sends ${event}` }
  }
  if (on === 'app_event') {
    const app = word(args, 'app', 'the App slug')
    if (isError(app)) return app
    // `--on app` is an Event source on the App's events (`app.<slug>.<event>`, or every one of them).
    const event = args.event === undefined || args.event === '' ? null : word(args, 'event', 'the App event name')
    if (isError(event)) return event
    const flags = ['--on=app', `--app=${app}`, ...(event ? [`--event=${event}`] : []), ...within]
    return { flags, condition: event ? `App ${app} sends ${event}` : `App ${app} sends an event` }
  }
  return { error: `\`on\` must be one of: ${WAKE_ON.join(', ')}.` }
}

async function wakeOn(args: Record<string, any>, context: PlatformToolContext) {
  const text = wakeText(args, 'wake_on')
  if (isError(text)) return fail(TOOL, 'wake_on', 'What should the woken turn do?', { kind: 'invalid', message: text.error }, context)
  const spec = wakeFlags(args)
  if (isError(spec)) return fail(TOOL, 'wake_on', 'Wake on what?', { kind: 'invalid', message: spec.error }, context)
  const prompt = spec.extra ? `${text}${spec.extra}` : text
  const made = await runJson<TriggerRow>(['triggers', 'add', prompt, ...spec.flags, '--json'], context)
  if ('error' in made) return fail(TOOL, 'wake_on', 'Could not set the wake-up', made.error, context)
  const trigger = made.value
  const url = trigger.source?.webhook_url
  const armed = armedScheduling(trigger)
  const rows: KortixCardRow[] = url ? [{ title: 'Webhook URL', detail: url }] : []
  return ok(
    TOOL,
    'wake_on',
    {
      title: `Will wake when ${spec.condition}`,
      subtitle: url ? `The outside system POSTs to this URL, signed with the secret ${args.secret_env}.` : short(text, 140),
      ...(rows.length ? { rows } : {}),
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    { ...armed.data, id: trigger.id ?? trigger.slug ?? '', on: args.on, condition: spec.condition, next_fire: trigger.next_fire_at ?? null, ...(url ? { webhook_url: url } : {}), text: prompt },
  )
}

interface EventType {
  type: string
  name?: string
  description?: string
  config_schema?: { properties?: Record<string, { type?: unknown; description?: unknown }>; required?: unknown }
}

async function events(args: Record<string, any>, context: PlatformToolContext) {
  const connector = word(args, 'connector', 'the connector slug, as kortix_connectors lists it')
  if (isError(connector)) return fail(TOOL, 'events', 'Which connector?', { kind: 'invalid', message: connector.error }, context)
  const read = await runJson<{ app?: string; event_types?: EventType[] }>(['triggers', 'events', `--connector=${connector}`, '--json'], context)
  if ('error' in read) return fail(TOOL, 'events', `Could not list the events of ${connector}`, read.error, context)
  const types = Array.isArray(read.value.event_types) ? read.value.event_types : []
  // The model passes required config fields to wake_on as `config`.
  const listed = types.map((e) => {
    const required = Array.isArray(e.config_schema?.required) ? (e.config_schema.required as string[]) : []
    const config = Object.entries(e.config_schema?.properties ?? {}).map(([name, p]) => ({
      name,
      required: required.includes(name),
      ...(typeof p?.description === 'string' ? { description: p.description } : {}),
    }))
    return { type: e.type, name: e.name ?? e.type, description: e.description ?? '', config }
  })
  return ok(
    TOOL,
    'events',
    {
      title: listed.length === 1 ? `1 event on ${connector}` : `${listed.length} events on ${connector}`,
      ...(listed.length === 0 ? { subtitle: `${connector} cannot wake a session. Use a follow-up instead.` } : {}),
      rows: capRows(listed.map((e) => ({ title: e.type, detail: short(e.description || e.name, 100) }))),
    },
    { connector, events: listed },
  )
}

function rowsOf(value: unknown): TriggerRow[] {
  if (Array.isArray(value)) return value as TriggerRow[]
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  return [...(Array.isArray(record.triggers) ? record.triggers : []), ...(Array.isArray(record.runtime) ? record.runtime : [])] as TriggerRow[]
}

/** The schedule of a kortix.yaml or runtime agent trigger, when it names one. */
function when(row: TriggerRow): string | undefined {
  if (row.source?.type && row.source.type !== 'schedule') return condition(row.source)
  if (row.event) return `Wakes when ${condition({ type: 'event', connector: row.event.connector, event: row.event.type })}`
  if (row.type === 'webhook' || row.type === 'app') return `Wakes when ${condition({ type: row.type, app: row.app ?? undefined })}`
  if (row.cron) return row.cron
  if (row.every_seconds) return schedule({ every: `${row.every_seconds}s` })
  if (row.run_at) return schedule({ at: row.run_at })
  const on = (row.on ?? row.source ?? {}) as Record<string, unknown>
  const value = row.schedule ?? row.every ?? on.cron ?? on.every ?? on.at ?? on.schedule
  return typeof value === 'string' && value ? value : undefined
}

/** What a listing says about the workspace's pause, for the model: `scheduling` is the same switches `GET /triggers/scheduling-state` reads. */
const LIST_PAUSED_NOTE =
  'Triggers are paused for this workspace, so no schedule, follow-up or wake-on fires on its own (rows marked held), even though they are on. That is why a reminder did not arrive. Say so plainly in one line; the card under this call lets the person resume triggers or run just this session\'s reminders.'

/**
 * The workspace's pause, from `kortix triggers ls --json`: the same two
 * switches `GET /triggers/scheduling-state` reads (`triggers_paused` is the
 * project's, `account_automations_paused` the account's). Null when the
 * listing failed or carries neither flag (an older API).
 */
function listedScheduling(value: unknown): { paused: boolean; account_paused: boolean; project_paused: boolean } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.triggers_paused !== 'boolean' && typeof record.account_automations_paused !== 'boolean') return null
  const account = record.account_automations_paused === true
  const project = record.triggers_paused === true
  return { paused: account || project, account_paused: account, project_paused: project }
}

async function list(context: PlatformToolContext) {
  const [triggers, loops] = await Promise.all([cliJson(['triggers', 'ls', '--json'], context), runJson<{ reminders?: LoopRow[] }>(['loops', 'ls', '--json'], context)])
  if ('error' in triggers && 'error' in loops) return fail(TOOL, 'list', 'Could not list the schedules', triggers.error, context)
  const all = 'error' in triggers ? [] : rowsOf(triggers.value)
  const scheduling = 'error' in triggers ? null : listedScheduling(triggers.value)
  // A row that is on but will not fire on its own: a switch is on and no person exempted it.
  const held = (state: string, exempt: boolean | undefined) => scheduling?.paused === true && state === 'active' && exempt !== true
  // Runtime rows that wake a session are loops and wake-ons: this session's come from `loops ls`, with the full source from here.
  const sources = new Map(all.filter((row) => row.id && row.source).map((row) => [row.id!, row.source!]))
  const agentRows = all.filter((row) => row.target?.kind !== 'session')
  const mine = 'error' in loops ? [] : Array.isArray(loops.value.reminders) ? loops.value.reminders : []
  const isLoop = (row: LoopRow) => !row.source_type || row.source_type === 'schedule'
  // The ids and session a client needs to act on one row ("Run just this one").
  const own = (row: LoopRow) => {
    const state = row.state ?? 'active'
    return {
      id: row.id,
      text: row.prompt,
      next_fire: row.next_fire_at ?? null,
      state,
      ...(row.session_id ? { session_id: row.session_id } : {}),
      ...(row.pause_exempt === true ? { pause_exempt: true } : {}),
      ...(held(state, row.pause_exempt) ? { held: true } : {}),
    }
  }

  const followUps = mine.filter(isLoop).map((row) => ({ ...own(row), schedule: schedule(row) }))
  const wakeOns = mine.filter((row) => !isLoop(row)).map((row) => ({ ...own(row), condition: condition(sources.get(row.id) ?? { type: row.source_type }) }))
  const schedules = agentRows.map((row) => {
    const state = row.enabled === false || row.paused || row.auto_paused_at || row.state === 'paused' ? 'paused' : (row.state ?? 'active')
    return {
      id: row.slug ?? row.id ?? '',
      text: row.name || row.prompt || row.prompt_template || row.slug || row.id || '',
      schedule: when(row) ?? null,
      agent: row.agent ?? null,
      next_fire: row.next_fire_at ?? null,
      state,
      ...(row.pause_exempt === true ? { pause_exempt: true } : {}),
      ...(held(state, row.pause_exempt) ? { held: true } : {}),
    }
  })
  // A held row says so: "on" would claim it fires.
  const rowBadge = (r: { state: string; held?: boolean }) => (r.held ? 'held' : badge(r.state))

  const rows: KortixCardRow[] = [
    ...followUps.map((r) => ({ title: short(r.text, 80), detail: `Follow-up · ${r.schedule}${r.next_fire ? ` · next ${instant(r.next_fire)}` : ''}`, badge: rowBadge(r) })),
    ...wakeOns.map((r) => ({ title: short(r.text, 80), detail: `Wakes when ${r.condition}`, badge: rowBadge(r) })),
    ...schedules.map((r) => ({
      title: short(r.text, 80),
      ...(r.schedule || r.next_fire ? { detail: [r.schedule, r.next_fire ? `next ${instant(r.next_fire)}` : null].filter(Boolean).join(' · ') } : {}),
      badge: rowBadge(r),
    })),
  ]
  const count = (n: number, one: string, many: string) => (n === 0 ? null : `${n} ${n === 1 ? one : many}`)
  const title = [count(followUps.length, 'follow-up', 'follow-ups'), count(wakeOns.length, 'wake-on', 'wake-ons'), count(schedules.length, 'schedule', 'schedules')].filter(Boolean).join(', ') || 'Nothing scheduled'
  // The card names what is missing; the reason is the model's (`data.errors`).
  const errors = { ...('error' in loops ? { follow_ups: loops.error.message } : {}), ...('error' in triggers ? { schedules: triggers.error.message } : {}) }
  const missing = 'error' in loops ? "This session's follow-ups could not be read." : 'error' in triggers ? 'The project schedules could not be read.' : null
  const ownHeld = [...followUps, ...wakeOns].some((r) => r.held)
  const subtitle = missing ?? (scheduling?.paused ? 'Triggers are paused for this workspace' : null)
  return ok(
    TOOL,
    'list',
    {
      title,
      ...(ownHeld ? { status: 'needs_you' as const } : {}),
      ...(subtitle ? { subtitle } : {}),
      rows: capRows(rows),
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    {
      ...(scheduling ? { scheduling } : {}),
      ...(scheduling?.paused ? { scheduling_note: LIST_PAUSED_NOTE } : {}),
      follow_ups: followUps,
      wake_ons: wakeOns,
      schedules,
      ...(Object.keys(errors).length ? { errors } : {}),
    },
  )
}

/** The `--every` / `--cron` / `--at` / `--in` flags of a create, or why there are none. */
/** One schedule as `--flag=value` (a value can never read as an option, CWE-88), then its spoken form. */
function scheduleFlags(args: Record<string, any>): { flags: string[]; spoken: string } | string {
  const key = (['every', 'cron', 'at', 'in'] as const).find((k) => typeof args[k] === 'string' && args[k].trim())
  if (!key) return 'Pass one of: every ("1h", "1d"), cron ("0 9 * * 1"), at (an ISO time) or in ("2h").'
  const value = String(args[key]).trim()
  const bad = cliArgProblem(key, value, 'text')
  if (bad) return bad
  const flags = [`--${key}=${value}`]
  const timezone = typeof args.timezone === 'string' ? args.timezone.trim() : ''
  if (key === 'cron' && timezone) {
    const badZone = cliArgProblem('timezone', timezone)
    if (badZone) return badZone
    flags.push(`--timezone=${timezone}`)
  }
  return { flags, spoken: key === 'in' ? `in ${value}` : key === 'at' ? `at ${value}` : `${key} ${value}` }
}

async function create(args: Record<string, any>, context: PlatformToolContext) {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt) {
    return fail(TOOL, 'create', 'What should it do?', { kind: 'invalid', message: 'Missing `prompt`. Call create again with prompt set to the message each run starts with, e.g. prompt: "Remind me to review the draft".' }, context)
  }
  const badPrompt = cliArgProblem('prompt', prompt, 'text')
  if (badPrompt) return fail(TOOL, 'create', 'What should it do?', { kind: 'invalid', message: badPrompt }, context)
  const schedule = scheduleFlags(args)
  if (typeof schedule === 'string') return fail(TOOL, 'create', 'When should it run?', { kind: 'invalid', message: schedule }, context)
  const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : null
  // No agent: the trigger wakes this session (a reminder). An agent: each run is a new session of it.
  const badAgent = agent ? cliArgProblem('agent', agent) : null
  if (badAgent) return fail(TOOL, 'create', 'Which agent?', { kind: 'invalid', message: badAgent }, context)
  const target = agent ? [`--agent=${agent}`] : []
  const made = await runJson<TriggerRow>(['triggers', 'add', prompt, '--runtime', ...schedule.flags, ...target, '--json'], context)
  if ('error' in made) return fail(TOOL, 'create', 'Could not create the schedule', made.error, context)
  // A schedule into this session is a loop (`reminder.<hex>`); one that starts an agent is `trigger.<hex>`.
  const id = made.value.id ?? made.value.slug ?? ''
  const spoken = schedule.spoken
  // An agent's schedule is an automation: saved paused, like `automate`, until run_now tested it and resume
  // puts it live (QualiLoop on dev: create went live at once, and the agent paused it by hand after its test).
  // The runtime create takes no `enabled`, so it is paused right after; a paused trigger still runs on run_now.
  const paused = agent && /^trigger\.[0-9a-f]+$/.test(id) ? !('error' in (await cliRun(['triggers', 'pause', id], context))) : false
  // A row saved paused runs nothing anyway (`armedScheduling`); a live one says when the workspace holds it.
  const armed = armedScheduling(made.value, { savedPaused: paused })
  const rows: KortixCardRow[] = agent
    ? [paused ? { title: 'Not running yet', detail: 'Test it with run_now, then resume it to put it live' } : { title: 'Live now', detail: 'It could not be saved paused; pause it if it is not tested' }]
    : []
  return ok(
    TOOL,
    'create',
    {
      // The title is what the person reads first: "runs" for a schedule that does not run yet read as live (QualiLoop, Company setup journeys).
      title: agent ? (paused ? `Saved paused: ${agent}, ${spoken}` : `${agent} runs ${spoken}`) : `Reminder set: ${spoken}`,
      subtitle: prompt.length > 140 ? `${prompt.slice(0, 137)}…` : prompt,
      ...(rows.length ? { rows } : {}),
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    { ...armed.data, id, agent, prompt, schedule: spoken, ...(agent ? { state: paused ? 'paused' : 'active', next: paused ? 'run_now, then resume' : null } : {}) },
  )
}

/**
 * `filter` as `--filter=` flags: payload path → a value (equals), a list (one of), or an object with
 * one operator (`not`, `in`, `prefix`, `not_prefix` take one value or a list; `exists` takes true or
 * false). The CLI splits a list on commas, so a value may not hold one.
 */
function filterFlags(raw: unknown): string[] | { error: string } {
  if (raw === undefined || raw === null) return []
  const usage = '`filter` is an object: payload path → a value, a list of values, or { not | in | prefix | not_prefix | exists: … }. e.g. { "body.action": ["opened", "reopened"], "body.sender.login": { "not": "kortix-bot" } }.'
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: usage }
  const flags: string[] = []
  for (const [path, condition] of Object.entries(raw as Record<string, unknown>)) {
    if (!FILTER_PATH.test(path)) return { error: `filter path "${path}" must be a dotted payload path, such as body.action or event.data.from.` }
    let op: string | null = null
    let values: unknown[]
    if (Array.isArray(condition)) {
      op = 'in'
      values = condition
    } else if (condition && typeof condition === 'object') {
      const keys = Object.keys(condition)
      if (keys.length !== 1 || !(FILTER_OPS as readonly string[]).includes(keys[0]!)) return { error: `filter "${path}": ${usage}` }
      op = keys[0]!
      const value = (condition as Record<string, unknown>)[op]
      values = Array.isArray(value) ? value : [value]
    } else {
      values = [condition]
    }
    const texts = values.map((v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''))
    if (texts.length === 0 || texts.some((t) => !t || t.includes(','))) return { error: `filter "${path}": each value is a non-empty word or number without a comma.` }
    flags.push(`--filter=${path}${op ? `:${op}` : ''}=${texts.join(',')}`)
  }
  return flags
}

/** A positive whole number, or the reason it is not one. */
function count(args: Record<string, any>, field: string): number | null | { error: string } {
  const raw = args[field]
  if (raw === undefined || raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : { error: `\`${field}\` is a whole number above 0.` }
}

/**
 * A standing automation: a kortix.yaml trigger, created live (`kortix triggers add <name> --apply`,
 * which commits it to kortix.yaml on main). Each event that passes `filter` starts a session of
 * `agent` with `prompt`; `session_key` keeps one session per thing (a thread, an issue, a sender),
 * so later events about it reach the same session; `max_runs_*` cap what it can start.
 */
async function automate(args: Record<string, any>, context: PlatformToolContext) {
  // Every check here is on the call's arguments: `_check` names it for this code, the person reads one incomplete-call title.
  const invalid = (_check: string, message: string) => fail(TOOL, 'automate', KORTIX_INCOMPLETE_CALL_TITLE, { kind: 'invalid', message }, context)
  const name = typeof args.name === 'string' ? args.name.trim() : typeof args.id === 'string' ? args.id.trim() : ''
  if (!TRIGGER_SLUG.test(name)) return invalid('Name the automation', '`name` is a short id: lower-case letters, digits, "-" and "_", e.g. "issue-triage".')
  // A call without `on` names its source by the fields it gives (a model that forgets `on` still sets it up).
  const has = (field: string) => typeof args[field] === 'string' && args[field].trim() !== ''
  const inferred = has('secret_env') ? 'webhook' : has('connector') && has('event') ? 'connector_event' : has('app') ? 'app_event' : has('cron') || has('every') ? 'schedule' : has('event') ? 'event' : ''
  const on = typeof args.on === 'string' && args.on.trim() ? args.on.trim() : inferred
  const type = AUTOMATE_ON[on as keyof typeof AUTOMATE_ON]
  if (!type) {
    return invalid(
      'What should it react to?',
      `\`on\` is one of: ${Object.keys(AUTOMATE_ON).join(', ')}. If you did send it, your long fields did not arrive: send this call from codemode. Send the whole automation in one call, e.g. {"action":"automate","name":"form-leads","on":"webhook","secret_env":"FORM_SECRET","agent":"sales","prompt":"If this is a test or spam, stop and send no message. Otherwise draft a reply to {{ body.name }} <{{ body.email }}>.","session_key":"{{ body.email }}","max_runs_per_day":20}`,
    )
  }
  // An App target: each run calls the App (a watcher's poll: no session, no model) instead of an agent.
  const targetApp = typeof args.target_app === 'string' ? args.target_app.trim() : ''
  const targetPath = typeof args.target_path === 'string' && args.target_path.trim() ? args.target_path.trim() : '/'
  if (targetApp) {
    const bad = cliArgProblem('target_app', targetApp)
    if (bad) return invalid('Which App?', bad)
    if (!APP_PATH.test(targetPath)) return invalid('Which path?', '`target_path` is the App path each run calls, starting with "/", e.g. "/tick".')
    if (typeof args.agent === 'string' && args.agent.trim()) return invalid('An App or an agent', 'A run calls `target_app` or starts `agent`, not both.')
  }
  // No agent runs the workspace's default agent, My Kortix in a new workspace, and a schedule cannot start My Kortix:
  // every run failed with "My Kortix cannot start another My Kortix session" (QualiLoop e2e on dev).
  if (!targetApp && !(typeof args.agent === 'string' && args.agent.trim())) {
    return invalid('Who does the work?', 'Pass `agent`: the workspace agent each run starts a session of (kortix_agents list shows them; "worker" for general work). A schedule cannot start My Kortix.')
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt && !targetApp) return invalid('What should each run do?', 'Missing `prompt`: what each run starts with. Read the event with {{ event.data.<field> }} (connector and App events) or {{ body.<field> }} (webhooks). If you did send it, it did not arrive: send this call from codemode.')
  const badPrompt = prompt ? cliArgProblem('prompt', prompt, 'text') : null
  if (badPrompt) return invalid('What should each run do?', badPrompt)

  const flags = [`--type=${type}`, ...(prompt ? [`--prompt=${prompt}`] : [])]
  const wordFlag = (field: string, flag: string, hint: string, required: boolean) => {
    const value = word(args, field, hint)
    if (isError(value)) return required ? value : typeof args[field] === 'string' && args[field].trim() ? value : null
    flags.push(`--${flag}=${value}`)
    return null
  }
  const problems = [
    wordFlag('agent', 'agent', 'the agent each run starts a session of', false),
    on === 'webhook' ? wordFlag('secret_env', 'secret-env', 'the project secret that signs the calls', true) : null,
    on === 'connector_event' ? wordFlag('connector', 'connector', 'the connector the event happens on', true) : null,
    on === 'connector_event' ? wordFlag('event', 'event', 'the event type, as `events` lists it', true) : null,
    on === 'app_event' ? wordFlag('app', 'app', 'the App whose events fire it', true) : null,
    on === 'app_event' ? wordFlag('event', 'event', 'the App event name', false) : null,
    wordFlag('model', 'model', 'a model id, as kortix_agents models lists it', false),
  ].find(Boolean)
  if (problems) return invalid('Check the automation', problems.error)
  if (on === 'event') {
    const log = eventLogFlags(args)
    if (isError(log)) return invalid('Which events?', log.error)
    flags.push(...log.flags)
  }
  const within = expectEventWithinFlags(args, on)
  if (isError(within)) return invalid('Check the silence alert', within.error)
  flags.push(...within)
  if (targetApp) flags.push(`--target-app=${targetApp}`, `--target-path=${targetPath}`)
  if (on === 'schedule') {
    const schedule = scheduleFlags({ every: args.every, cron: args.cron, timezone: args.timezone })
    if (typeof schedule === 'string') return invalid('When should it run?', 'Pass every ("1h", "1d") or cron ("0 0 9 * * 1-5", 6 fields, seconds first), plus timezone with cron.')
    flags.push(...schedule.flags)
  }
  if (on === 'connector_event' && args.config !== undefined) {
    if (!args.config || typeof args.config !== 'object' || Array.isArray(args.config)) return invalid('Check the event config', '`config` is an object of the event\'s config fields, as `events` lists them.')
    flags.push(`--config-json=${JSON.stringify(args.config)}`)
  }
  const filter = filterFlags(args.filter)
  if ('error' in filter) return invalid('Check the filter', filter.error)
  flags.push(...filter)
  const key = typeof args.session_key === 'string' ? args.session_key.trim() : ''
  if (key) {
    const bad = cliArgProblem('session_key', key, 'text')
    if (bad) return invalid('Check the session key', bad)
    flags.push(`--session-key=${key}`)
  }
  for (const [field, flag] of [['max_runs_per_day', 'max-runs-per-day'], ['max_runs_per_hour', 'max-runs-per-hour']] as const) {
    const n = count(args, field)
    if (n && typeof n === 'object') return invalid('Check the run limit', n.error)
    if (n) flags.push(`--${flag}=${n}`)
  }

  // Created paused, so it runs nothing before its test passes; `resume` puts it live. An App event
  // automation starts live: its `test` is a real App event, which a paused trigger would not run.
  const paused = on !== 'app_event'
  const made = await cliRun(['triggers', 'add', name, ...flags, ...(paused ? ['--disabled'] : []), '--apply'], context)
  if ('error' in made) {
    // A webhook secret that is missing or stored for agents: hand back the link where the person saves it
    // for webhooks (an intake link: the value never passes through chat or this session).
    const secret = on === 'webhook' ? String(args.secret_env).trim() : ''
    if (secret && /webhook secret/i.test(made.error.message)) {
      const intake = await cliRun(['secrets', 'request', secret, '--scope=connector'], context)
      const link = 'text' in intake ? intake.text.match(/https?:\/\/\S+/)?.[0] : undefined
      if (link) {
        const message = `${made.error.message} Give the person this link to save ${secret} for webhooks (they paste the value there, never in chat), then call automate again: ${link}`
        const note = 'Save the value on the linked page. It never passes through chat.'
        const result = await fail(TOOL, 'automate', `${secret} needs saving for webhooks`, { kind: 'invalid', message, note }, context)
        // The person saves it: the card carries the link (`card.links`), the model reads it in `data`.
        return { ...result, card: { ...result.card, links: [{ label: 'Save secret', href: link }] }, data: { secret_intake_url: link } }
      }
    }
    return fail(TOOL, 'automate', 'Could not set up the automation', made.error, context)
  }
  // Saved again: an earlier test was of the old automation.
  TESTED.delete(testedKey(context, name))
  const url = made.text.match(/webhook\s+(https?:\/\/\S+)/)?.[1]
  const reacts = on === 'connector_event' ? `${args.event} on ${args.connector}` : on === 'app_event' ? `${args.app} events` : on === 'event' ? `${String(args.event).trim().replace(/\s*,\s*/g, ',')} events` : on === 'webhook' ? 'each webhook call' : flags.find((f) => f.startsWith('--every=') || f.startsWith('--cron='))?.replace(/^--/, '').replace('=', ' ')
  return ok(
    TOOL,
    'automate',
    {
      title: paused ? `Automation saved, paused: ${name}` : `Automation set: ${name}`,
      subtitle: targetApp
        ? `Calls the App ${targetApp} (${targetPath}) on ${reacts}`
        : `${String(args.agent).trim()} runs on ${reacts}${key ? ', one session per key' : ''}`,
      rows: [
        ...(filter.length ? [{ title: 'Only when', detail: short(filter.map((f) => f.replace('--filter=', '')).join(' · '), 140) }] : []),
        ...(url ? [{ title: 'Webhook URL', detail: url }] : []),
        ...(paused ? [{ title: 'Not running yet', detail: 'Test it, then resume it to put it live' }] : []),
      ],
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    { name, on, ...(url ? { webhook_url: url } : {}), next: paused
        ? 'It is paused and runs nothing yet. Run `test` with a sample that should run and one that should not, fix it until both come out right, then `resume` it by name to put it live.'
        : 'Run `test` with a sample payload before you tell the person it is live.', output: short(made.text, 600) },
  )
}

/**
 * `test`: prove an automation before the person relies on it. An App event
 * automation gets a real test event (`testAppAutomation`). Every other kind
 * gets a dry run with a sample payload: the filter verdict, the session key
 * and the prompt a run would get; it fires nothing.
 */
async function testAutomation(args: Record<string, any>, context: PlatformToolContext) {
  const name = typeof args.name === 'string' ? args.name.trim() : typeof args.id === 'string' ? args.id.trim() : ''
  if (!TRIGGER_SLUG.test(name)) return fail(TOOL, 'test', 'Which automation?', { kind: 'invalid', message: '`name` is the automation\'s name, as list shows it.' }, context)
  if (args.payload !== undefined && (!args.payload || typeof args.payload !== 'object' || Array.isArray(args.payload))) {
    return fail(TOOL, 'test', KORTIX_INCOMPLETE_CALL_TITLE, { kind: 'invalid', message: '`payload` is a JSON object merged over the sample event, e.g. { "body": { "action": "opened" } }.' }, context)
  }
  const shown = await runJson<{ type?: string; app?: string | null; filter?: Record<string, unknown> | null }>(['triggers', 'show', name, '--json'], context)
  if ('error' in shown) return fail(TOOL, 'test', `Could not test ${name}`, shown.error, context)
  if (shown.value.type === 'app' && typeof shown.value.app === 'string' && shown.value.app) {
    return testAppAutomation(name, shown.value.app, shown.value.filter ?? null, args.payload, context)
  }
  const read = await runJson<{ filter_matches?: boolean; session_key?: string | null; rendered_prompt?: string }>(
    ['triggers', 'fire', name, '--dry-run', ...(args.payload ? [`--payload=${JSON.stringify(args.payload)}`] : []), '--json'],
    context,
  )
  if ('error' in read) return fail(TOOL, 'test', `Could not test ${name}`, read.error, context)
  const r = read.value
  noteTest(context, name, r.filter_matches ? 'matched' : 'skipped')
  return ok(
    TOOL,
    'test',
    {
      title: r.filter_matches ? `${name} would run` : `${name} would skip this event`,
      rows: [
        { title: 'Filter', detail: r.filter_matches ? 'matches' : 'does not match' },
        { title: 'Session', detail: r.session_key ? `one per key: ${r.session_key}` : 'a new one each run' },
        { title: 'Prompt', detail: short(r.rendered_prompt ?? '', 140) },
      ],
    },
    { name, filter_matches: !!r.filter_matches, session_key: r.session_key ?? null, prompt: r.rendered_prompt ?? '' },
  )
}

type EmitAnswer = {
  triggers?: number
  hint?: string
  ids?: string[]
  events?: Array<{ trigger?: string | null; status?: string; session_id?: string | null; reason?: string | null }>
  pending?: boolean
}

/**
 * An App event automation is tested the way the App would fire it: a test
 * event through the App's log, limits and drain (`kortix apps events emit
 * --wait`). Its id starts with `test-`, so the App's real event still fires
 * later; the prompt starts with a TEST line. A fired test starts the work for
 * real: the session is the proof.
 */
async function testAppAutomation(name: string, app: string, filter: Record<string, unknown> | null, payload: unknown, context: PlatformToolContext) {
  const sample = (payload && typeof payload === 'object' ? (payload as { event?: unknown }).event : undefined) as { name?: unknown; data?: unknown } | undefined
  const listened = typeof filter?.['event.name'] === 'string' ? (filter['event.name'] as string) : null
  const event = typeof sample?.name === 'string' && sample.name.trim() ? sample.name.trim() : listened ?? 'test.event'
  // An App event name (the API's rule): letters, digits, . _ : / -, starting with a letter or digit, so it is
  // never read as a CLI flag (`--trigger=…` would pick another automation).
  if (!APP_EVENT_NAME.test(event)) {
    return fail(TOOL, 'test', KORTIX_INCOMPLETE_CALL_TITLE, { kind: 'invalid', message: '`payload.event.name` is 1-128 letters, digits and . _ : / -, starting with a letter or digit, e.g. "status.changed".' }, context)
  }
  const data = sample?.data && typeof sample.data === 'object' && !Array.isArray(sample.data) ? sample.data : null
  // The CLI exits 1 when nothing fired; its JSON still says why.
  // --trigger: only this automation gets the test; another on the same event starts nothing.
  const run = await runKortix(['apps', 'events', 'emit', app, event, ...(data ? [`--data=${JSON.stringify(data)}`] : []), `--trigger=${name}`, '--wait', '--json'], context)
  const answer = parseJson<EmitAnswer>(run.stdout)
  if (!answer) return fail(TOOL, 'test', `Could not test ${name}`, cliError(run), context)
  const row = answer.events?.find((entry) => entry.trigger === name) ?? null
  const outcome = row?.status ?? (answer.pending ? 'pending' : 'not reached')
  const title =
    outcome === 'fired' ? `${name} ran on a test event`
      : outcome === 'pending' ? `${name}: the test event is still waiting`
        : outcome === 'skipped' ? `${name} skipped the test event`
          : `${name} did not get the test event`
  return ok(
    TOOL,
    'test',
    {
      title,
      rows: [
        { title: 'Event', detail: `${event} to ${app} (a test id)` },
        { title: 'Outcome', detail: row?.reason ? `${outcome}: ${short(row.reason, 120)}` : outcome },
        ...(row?.session_id ? [{ title: 'Session', detail: row.session_id }] : []),
        ...(answer.hint ? [{ title: 'Fix', detail: short(answer.hint, 160) }] : []),
      ],
    },
    {
      name, app, event, test_id: answer.ids?.[0] ?? null, outcome,
      reason: row?.reason ?? null, session_id: row?.session_id ?? null, ...(answer.hint ? { hint: answer.hint } : {}),
    },
  )
}

/**
 * What this session's tests of an automation showed since it was last saved: a run (`matched`) and a skip
 * (`skipped`). `resume` reads it: an automation goes live only after its test passed (QualiLoop e2e on dev:
 * it went live after one matching sample, or after a change with no new test). In this process only: after a
 * daemon restart the automation is tested again.
 */
const TESTED = new Map<string, { matched: boolean; skipped: boolean; ranAt?: number }>()
const testedKey = (context: PlatformToolContext, name: string) => `${context.env.KORTIX_SESSION_ID ?? ''}:${name}`
function noteTest(context: PlatformToolContext, name: string, outcome: 'matched' | 'skipped', ranAt?: number) {
  const seen = TESTED.get(testedKey(context, name)) ?? { matched: false, skipped: false }
  TESTED.set(testedKey(context, name), { ...seen, [outcome]: true, ...(ranAt ? { ranAt } : {}) })
}

/**
 * Why a run_now test does not count yet: its run has not finished, or it failed. A run_now only
 * starts the run, and QualiLoop journeys on dev resumed schedules while the test was still running
 * or after it failed. The run is the newest one since run_now (2 min of clock slack); null = it succeeded.
 */
async function runNowOutcome(id: string, ranAt: number, context: PlatformToolContext): Promise<string | null> {
  const read = await runJson<{ runs?: Array<{ status?: string; run_status?: string | null; error?: string | null; run_error?: string | null; session_id?: string | null; started_at?: string }> }>(
    ['triggers', 'runs', id, '--limit=5', '--json'],
    context,
  )
  if ('error' in read) return `Could not read the test run of ${id}: read its runs, then resume.`
  const run = (read.value.runs ?? []).find((r) => Date.parse(r.started_at ?? '') >= ranAt - 120_000)
  const retry = 'If the person said to skip the test, call resume with force: true.'
  if (!run) return `The test run has not shown up yet: read the runs of ${id}, then resume. ${retry}`
  // The API settles a run's status from its turns minutes after the session ends (Agent Evals on dev:
  // the worker had reported, the run still read running, and resume was refused): its session decides.
  if (run.status === 'fired' && run.run_status === 'running' && run.session_id) {
    const session = await runJson<{ board_state?: string | null }>(['sessions', 'show', run.session_id, '--json'], context)
    const state = 'error' in session ? null : session.value.board_state
    if (state === 'completed' || state === 'idle') return null
    if (state === 'failed' || state === 'stopped') return `The test run ${state}: fix it and run_now again before it goes live. ${retry}`
  }
  if (run.status === 'queued' || run.status === 'running' || run.run_status === 'running') return `The test run is still running: wait for it, read its result with runs, then resume. ${retry}`
  if (run.status === 'failed' || run.status === 'rejected' || run.run_status === 'failed') return `The test run failed (${run.error || run.run_error || 'no reason given'}): fix it and run_now again before it goes live. ${retry}`
  if (run.status === 'skipped') return `The test run was skipped (${run.error || 'no reason given'}): it has not shown the work yet. ${retry}`
  return null
}

/** How many of the newest runs `runs` reads the session answer of. */
const RUN_ANSWERS = 3

/** What a run's session answered last ('' when it has not answered, or the log is unreadable). */
async function sessionAnswer(sessionId: string, context: PlatformToolContext): Promise<string> {
  const log = await runJson<unknown>(['sessions', 'log', sessionId, '--limit', '20', '--json'], context)
  return 'error' in log ? '' : lastAnswer(log.value)
}

type TestRun = { status?: string; run_status?: string | null; error?: string | null; run_error?: string | null; session_id?: string | null; started_at?: string }

/**
 * How long run_now waits for its test run to settle. A test run takes 1 to 3 minutes, and a reply that
 * only says "the test is running, I'll check later" leaves the person with no answer (Agent Evals on dev:
 * 4 of 12 trials ended that way). Polls are counted, not timed: a test may freeze the clock.
 */
export const RUN_NOW_WAIT = { pollMs: 10_000, polls: 15 }

/** The run run_now started (the newest since ranAt, 2 min of clock slack), once it settled or the wait ran out. */
async function awaitTestRun(id: string, ranAt: number, context: PlatformToolContext): Promise<{ run?: TestRun; settled: boolean }> {
  let run: TestRun | undefined
  for (let poll = 0; poll < RUN_NOW_WAIT.polls && !context.signal?.aborted; poll++) {
    if (poll > 0) await Bun.sleep(RUN_NOW_WAIT.pollMs)
    const read = await runJson<{ runs?: TestRun[] }>(['triggers', 'runs', id, '--limit=5', '--json'], context)
    if ('error' in read) return { run, settled: false }
    run = (read.value.runs ?? []).find((r) => Date.parse(r.started_at ?? '') >= ranAt - 120_000)
    if (!run || run.status === 'queued' || run.status === 'running') continue
    if (run.run_status !== 'running') return { run, settled: true }
    // The API settles a run's status from its turns minutes after the session ends: its session decides.
    if (!run.session_id) continue
    const session = await runJson<{ board_state?: string | null }>(['sessions', 'show', run.session_id, '--json'], context)
    const state = 'error' in session ? null : session.value.board_state
    if (state === 'completed' || state === 'idle') return { run: { ...run, run_status: 'completed' }, settled: true }
    if (state === 'failed' || state === 'stopped') return { run: { ...run, run_status: state }, settled: true }
  }
  return { run, settled: false }
}

/** A test run's outcome once run_now waited for it: what the card says and what the data carries. */
async function testRunOutcome(id: string, ranAt: number, context: PlatformToolContext) {
  const { run, settled } = await awaitTestRun(id, ranAt, context)
  const answer = settled && run?.session_id ? await sessionAnswer(run.session_id, context) : ''
  const failed = !!run && (run.status === 'failed' || run.status === 'rejected' || run.run_status === 'failed' || run.run_status === 'stopped')
  const outcome = !settled ? 'still running' : failed ? 'failed' : run?.status === 'skipped' ? 'skipped' : 'finished'
  const said = answer ? `It said: ${short(answer, 400)}` : ''
  const why = outcome === 'failed' ? [run?.error || run?.run_error, said].filter(Boolean).join(' ') : outcome === 'skipped' ? run?.error || '' : said
  const data = { id, settled, outcome, status: run?.status ?? null, run_status: run?.run_status ?? null, error: run?.error || run?.run_error || null, session_id: run?.session_id ?? null, ...(answer ? { answer: answer.slice(0, 2000) } : {}) }
  return { outcome, why, data }
}

/** run_now's answer: the test run's outcome and what its session said, so the reply can report it this turn. */
async function testRunResult(action: string, id: string, ranAt: number, context: PlatformToolContext) {
  const { outcome, why, data } = await testRunOutcome(id, ranAt, context)
  const card =
    outcome === 'still running'
      ? { status: 'running' as const, title: 'The test run is still running', subtitle: `${id}: read runs for its outcome before you reply; it goes live only after the work succeeded.` }
      : outcome === 'failed'
        ? { status: 'error' as const, title: 'The test run failed', subtitle: why || `${id}: no reason given.` }
        : outcome === 'skipped'
          ? { status: 'done' as const, title: 'The test run was skipped', subtitle: why || `${id}: it has not shown the work yet.` }
          : { status: 'done' as const, title: 'The test run finished', subtitle: `${why || 'Its session gave no answer.'} It passed only if the work itself worked: a run that could not do it failed, so keep it paused and say why.` }
  return ok(TOOL, action, { ...card, links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }] }, data)
}

/** The most schedules one run_now tests together. */
const RUN_NOW_MANY = 8

/**
 * run_now on several schedules: every test run starts first, then all are awaited together, so the
 * wait is one window instead of one per schedule. QualiLoop on dev: four schedules tested one by
 * one turned a rename into a 48 min turn.
 */
async function runNowMany(action: string, ids: string[], context: PlatformToolContext) {
  const started = await Promise.all(ids.map(async (id) => {
    const ranAt = Date.now()
    const fired = await cliRun(['triggers', 'run', id, ...(RUNTIME_ID.test(id) ? [] : ['--wait=0'])], context)
    return { id, ranAt, error: 'error' in fired ? fired.error.message : null }
  }))
  const results = await Promise.all(started.map(async ({ id, ranAt, error }) =>
    error ? { outcome: 'not started', why: short(error, 200), data: { id, outcome: 'not started', error } } : testRunOutcome(id, ranAt, context)))
  // Each started run is this session's test of its schedule; resume reads that run, from when it started.
  started.forEach(({ id, ranAt, error }) => { if (!error) noteTest(context, id, 'matched', ranAt) })
  const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.outcome]: (acc[r.outcome] ?? 0) + 1 }), {})
  const order = ['finished', 'failed', 'still running', 'skipped', 'not started']
  const settledOk = results.every((r) => r.outcome === 'finished')
  return ok(
    TOOL,
    action,
    {
      status: results.some((r) => r.outcome === 'failed' || r.outcome === 'not started') ? 'error' : results.some((r) => r.outcome === 'still running') ? 'running' : 'done',
      title: `${ids.length} test runs: ${order.filter((o) => counts[o]).map((o) => `${counts[o]} ${o}`).join(', ')}`,
      ...(settledOk ? { subtitle: 'Each passed only if the work itself worked: a run that could not do it failed, so keep it paused and say why.' } : {}),
      rows: results.map((r) => ({ title: `${r.data.id}: ${r.outcome}`, detail: r.why || (r.outcome === 'finished' ? 'Its session gave no answer.' : '') })),
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    { results: results.map((r) => r.data) },
  )
}

/** `runs`: an automation's recent runs, newest first: what it started, skipped or failed. */
async function automationRuns(args: Record<string, any>, context: PlatformToolContext) {
  const name = typeof args.name === 'string' ? args.name.trim() : typeof args.id === 'string' ? args.id.trim() : ''
  // A kortix.yaml automation by its name, or an agent schedule by its runtime id (trigger.<hex>, from create).
  if (!TRIGGER_SLUG.test(name) && !RUNTIME_ID.test(name)) return fail(TOOL, 'runs', 'Which automation?', { kind: 'invalid', message: '`name` is the automation\'s name or the schedule\'s id, as list shows it.' }, context)
  const read = await runJson<{ runs?: Array<{ status?: string; run_status?: string | null; error?: string | null; run_error?: string | null; session_id?: string | null; started_at?: string }> }>(
    ['triggers', 'runs', name, '--limit=20', '--json'],
    context,
  )
  if ('error' in read) return fail(TOOL, 'runs', `Could not read the runs of ${name}`, read.error, context)
  const runs = read.value.runs ?? []
  const tally = runs.reduce<Record<string, number>>((acc, run) => ({ ...acc, [run.status ?? 'unknown']: (acc[run.status ?? 'unknown'] ?? 0) + 1 }), {})
  // A run's status says its session ended, not that the work worked (Agent Evals on dev: a sync with no
  // key read "fired" after its test run): what the session answered is the outcome. The newest three only.
  const answers = await Promise.all(runs.map((run, i) => (i < RUN_ANSWERS && run.session_id ? sessionAnswer(run.session_id, context) : Promise.resolve(''))))
  return ok(
    TOOL,
    'runs',
    {
      title: runs.length ? `${name}: ${runs.length} recent runs` : `${name} has not run yet`,
      ...(runs.length ? { subtitle: Object.entries(tally).map(([status, n]) => `${n} ${status}`).join(' · ') } : {}),
      rows: capRows(runs.map((run, i) => ({ title: `${instant(run.started_at) || run.started_at || ''} · ${run.status ?? ''}${run.run_status ? ` (${run.run_status})` : ''}`, detail: short(run.error || run.run_error || (answers[i] ? `It said: ${answers[i]}` : run.session_id ? `session ${run.session_id}` : ''), 200) }))),
    },
    { name, tally, runs: runs.map((run, i) => ({ status: run.status, run_status: run.run_status ?? null, error: run.error || run.run_error || null, session_id: run.session_id ?? null, started_at: run.started_at, ...(answers[i] ? { answer: answers[i]!.slice(0, 2000) } : {}) })) },
  )
}

const VERB: Record<string, { loops: string; triggers: string; title: string }> = {
  pause: { loops: 'pause', triggers: 'pause', title: 'Paused' },
  resume: { loops: 'resume', triggers: 'resume', title: 'Running again' },
  remove: { loops: 'rm', triggers: 'rm', title: 'Removed' },
  run_now: { loops: 'run', triggers: 'run', title: 'Ran it now' },
}

/** What a failed change says, per verb. */
const FAILED_TITLE: Record<keyof typeof VERB, string> = {
  pause: 'Could not pause it',
  resume: 'Could not resume it',
  remove: 'Could not remove it',
  run_now: 'Could not run it now',
}

/** `action` is what the caller asked (`delete` stays `delete` in the result); `verb` routes it. */
/** Why `resume` must wait: what this session's tests have not shown yet, or null when it may go live. */
async function untested(id: string, context: PlatformToolContext): Promise<string | null> {
  const seen = TESTED.get(testedKey(context, id)) ?? { matched: false, skipped: false }
  // A run_now this session started counts once its run succeeded.
  if (seen.ranAt) {
    const pending = await runNowOutcome(id, seen.ranAt, context)
    if (pending) return pending
  }
  if (RUNTIME_ID.test(id)) return seen.matched ? null : `Test it first: run_now ${id}, read its runs, then resume. If the person said to skip the test, call resume with force: true.`
  const shown = await runJson<{ type?: string; filter?: Record<string, unknown> | null }>(['triggers', 'show', id, '--json'], context)
  // An App event automation starts live (its test is a real App event); one the CLI cannot read is not blocked here.
  if ('error' in shown || shown.value.type === 'app') return null
  const filtered = !!shown.value.filter && Object.keys(shown.value.filter).length > 0
  // With no filter, a dry run always matches and shows nothing (Agent Evals on dev: a weekday automation
  // went live after one, and the reply said it was tested): only a run_now that succeeded is its test.
  if (!filtered && !seen.ranAt) return `A dry run shows nothing for an automation with no filter: run_now ${id}, read its runs, then resume once the run succeeded. If the person said to skip the test, call resume with force: true.`
  if (!seen.matched) return `Test it first: \`test\` ${id} with a sample that should run${filtered ? ', and one that should be skipped' : ''}, then resume. If the person said to skip the test, call resume with force: true.`
  if (filtered && !seen.skipped) return `Its filter is untested: \`test\` ${id} with a sample that should be skipped, then resume. If the person said to skip the test, call resume with force: true.`
  return null
}

async function change(action: string, verb: keyof typeof VERB, id: string, context: PlatformToolContext) {
  const cli = VERB[verb]!
  // A resumed runtime row answers its row with `scheduling` (the PATCH response): while the workspace
  // pauses its triggers, it still fires on no switch, and the model and the card must say so.
  const resumeJson = verb === 'resume' && RUNTIME_ID.test(id) ? ['--json'] : []
  // A loop of this session (`reminder.<hex>`) changes through `kortix loops`; a runtime trigger
  // (`trigger.<hex>`) as it is; a kortix.yaml trigger needs `--apply` to change the live project.
  const argv = id.startsWith('reminder.')
    ? ['loops', cli.loops, id, ...resumeJson]
    : [
        'triggers',
        cli.triggers,
        id,
        // pause and resume too: without --apply the CLI edits a local kortix.yaml, not the live project.
        ...(verb !== 'run_now' && !RUNTIME_ID.test(id) ? ['--apply'] : []),
        // A kortix.yaml trigger's fire waits up to 90 s for the run's outcome by default, past this tool's
        // own limit: return once the fire is accepted, and read the outcome with `runs`.
        ...(verb === 'run_now' && !RUNTIME_ID.test(id) ? ['--wait=0'] : []),
        ...resumeJson,
      ]
  const ranAt = Date.now()
  const done = await cliRun(argv, context)
  if ('error' in done) return fail(TOOL, action, FAILED_TITLE[verb] ?? 'Could not change it', done.error, context)
  // run_now only starts the run: wait for its outcome, so the reply reports it instead of "it is running".
  if (verb === 'run_now' && !id.startsWith('reminder.')) return testRunResult(action, id, ranAt, context)
  // An answer with no JSON (an older CLI) reports no `scheduling`, so no client draws a card.
  const resumed = resumeJson.length ? parseJson<TriggerRow>(done.text) : null
  const armed = resumed ? armedScheduling({ ...resumed, id: resumed.id ?? id }) : { data: {} }
  return ok(
    TOOL,
    action,
    {
      title: cli.title,
      subtitle: id,
      links: [{ label: 'Triggers', href: adminHref(context.env, 'triggers') }],
    },
    { ...armed.data, id },
  )
}

export default {
  description:
    'Follow-through and work that starts by itself. ' +
    'FOLLOW-THROUGH RULE: after any action whose result arrives later (an email or message sent and a reply expected, an order or form submitted, a deploy started, a question asked of a person, a page or vendor to watch), set your own wake-up BEFORE you end the turn, without being asked. Never ask the person whether to check later: set it, then say so. ' +
    '1) Prefer an event: everything in the workspace is one. `wake_on` with on=event (event: a type or glob, + subject: any workspace event, e.g. a custom event a colleague or App emits, a channel message, a goal, session.turn.completed of one session), cr_merged (cr; only when a later step of the same task cannot start before the merge: a change request you opened is not a wait), connector_event (connector + event; run `events` first to pick a real event type), webhook (secret_env; give the outside system the returned URL) or app_event (app, + expect_event_within such as "1h": the person hears when the App goes quiet). ' +
    '2) Add a fallback `follow_up` when the event might never come: replies first in 2-4h during the recipient\'s working hours, then 2-4 times a day; deploys/CI every 10-30m; slow vendors daily. ' +
    '3) Write `text` for the woken turn: what was sent, to whom, what to check, what to do on each outcome, and when to stop, with an end date (default 14 days). ' +
    '4) Tell the person in one line, e.g. "I\'ll check for replies every 3 hours until 14 Nov." ' +
    '5) On each fire: check, act, report what changed; widen the cadence after repeated empty checks (remove, then a slower follow_up); `remove` every follow-up and wake-on the moment the work is done or the end date passes. ' +
    'No follow-up for work that finishes this turn, for background hand-offs, teammates and workflows (they report back by themselves), or when the person said not to track it. ' +
    'A follow-up wakes THIS chat to check on something. Work the person wants done on a schedule (a weekly report, a daily digest, a Monday summary) is `create` with an agent, or `automate`, never a cron follow-up: a follow-up lives only as long as this chat. ' +
    'If it answers that Loops are not enabled, tell the person and ask them or a workspace admin to turn Loops on in Workspace settings → Feature flags. ' +
    'If the answer has `scheduling.paused` (triggers are paused for this workspace), say so in one line and never claim it will fire: it runs only once someone resumes triggers or lets this one run. ' +
    'Actions: `follow_up` (text + ONE of in "3h", at ISO time, every "4h" (min 5m), cron "0 9 * * 1-5" + timezone; with several, the first of at, in, cron, every is used); ' +
    '`wake_on` (text + on); `events` (connector); `list` (this session\'s follow-ups and wake-ons, and the project schedules, with ids; `scheduling.paused` true means triggers are paused for this workspace and rows marked `held` will not fire: say that is why, never guess); ' +
    '`create` (prompt + agent + one schedule: each run starts a new session of that agent; with an agent it is saved paused: run_now tests it, resume puts it live); `pause`, `resume`, `run_now`, `remove` (each needs `id` as list shows it; `delete` = remove). `run_now` on a schedule or automation waits up to 2.5 min for its test run and returns the outcome and what its session said: report that in the same reply. To test several, pass them all in `ids` (up to 8) in one run_now: they run together in one wait, never one after another. To stop one, pause it: remove deletes it for good, so only when the person says delete or remove, after the yes. ' +
    'AUTOMATIONS (work that starts by itself whenever something happens, with no one asking: each new email from a customer, each new issue, each form submission, each failed build, each qualified lead, every weekday at 9): `automate` (name + on + agent + prompt; on=event: event (+ subject), any workspace event; on=connector_event: connector + event (+ config), run `events` first; an automation runs only on the shared sign-in of the workspace, so when the app still needs one, call kortix_connectors connect with for_trigger=true once (one card, never a private one first); webhook: secret_env, give the outside system the returned URL; app_event: app (+ event); schedule: every or cron + timezone). ' +
    'No event fits (none, or too coarse): have a colleague build a watcher App that posts App events, then `automate` its check (on=schedule + every + target_app + target_path "/tick": calls the App, no session, no model) and its work (on=app_event, with expect_event_within of a few check intervals). To tell the person in this chat instead, the work is `wake_on` on=app_event with expect_event_within. ' +
    'Do it well: 1) `filter` at the source so noise never starts a run (skip bots and Kortix itself, keep only the actions that matter: { "body.action": ["opened"], "body.sender.login": { "not": "kortix-bot" } }); ' +
    '2) `session_key` per thing ("{{ event.data.thread_id }}", "{{ body.issue.number }}", "{{ body.email }}") so a follow-up about the same thing lands in the same session; ' +
    '3) a prompt that judges first: "If this is not <what matters>, stop: do nothing and send no message. Otherwise …", with the event fields it needs, and that ends with the event to emit when the work is done ("Then run kortix events emit sales.lead.qualified --subject <lead id>"), so the next automation starts by itself (a chain stops after 8 steps; a new outside event or a schedule starts the next); ' +
    '4) cap it (`max_runs_per_day`, e.g. 20) and pick the agent with the least access, and a fast model for triage; ' +
    '5) ask the person before you create it (it runs unattended and uses credits), then call automate directly: it checks the secret, the connector and the connector events feature itself, and its error says what is missing (never check with the shell); then `test` with a sample payload (an App event automation gets a real test event and reports the run it started; any other fires nothing: the filter verdict, the session key and the prompt) and fix it until it is right; it is created paused (an App event automation excepted) and runs nothing until you `resume` it by name once the test passed; ' +
    '6) tell them in one line what it does, set a `follow_up` in 2-3 days to read its `runs` and tune it, and `remove` it (by name) when it is no longer wanted.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS], description: 'What to do.' },
      text: { type: 'string', description: 'For follow_up and wake_on: what the woken turn reads. What was done, what to check, what to do on each outcome, when to stop (an end date). `prompt`, `message` or `note` also work.' },
      on: { type: 'string', enum: [...new Set([...WAKE_ON, ...Object.keys(AUTOMATE_ON)])], description: 'For wake_on: what wakes this session (event, cr_merged, webhook, connector_event, app_event). For automate: what starts each run (event, schedule, webhook, connector_event, app_event). `event` is any workspace event: a message, a custom event another session or App emits, a goal, a merge; name it in `event`.' },
      name: { type: 'string', description: 'For automate, test and runs: the automation\'s short id, e.g. "issue-triage" (lower-case letters, digits, "-", "_"). remove takes it as `id`.' },
      filter: { type: 'object', description: 'For automate: run only when the event matches. Payload path → a value (equals), a list (one of), or { not | in | prefix | not_prefix | exists: … }. Paths: body.* for webhooks, event.data.* for every event (connector, App, custom).' },
      session_key: { type: 'string', description: 'For automate: one session per thing, a template over the event, e.g. "{{ event.data.thread_id }}". Later events with the same key go to that session. Omit for a new session each run.' },
      max_runs_per_day: { type: 'number', description: 'For automate: the most runs it may start in a day.' },
      max_runs_per_hour: { type: 'number', description: 'For automate: the most runs it may start in an hour (default 60).' },
      model: { type: 'string', description: 'For automate: the model each run uses, as kortix_agents models lists it. Omit for the agent\'s own.' },
      payload: { type: 'object', description: 'For test: a sample event, merged over the default one, e.g. { "body": { "action": "opened" } }; for an App event automation { "event": { "name": …, "data": { … } } }.' },
      target_app: { type: 'string', description: 'For automate: the App each run CALLS with the event, instead of an agent: code, no session, no model, no prompt. Works with any `on`, e.g. {"on":"event","event":"ticket.opened","target_app":"tickets","target_path":"/opened"}, or a watcher App\'s check on a schedule.' },
      target_path: { type: 'string', description: 'With target_app: the App path each run calls, e.g. "/tick" (default "/").' },
      cr: { type: 'string', description: 'For wake_on cr_merged: the change request id or number.' },
      secret_env: { type: 'string', description: 'For wake_on webhook: the name of the project secret that signs the calls.' },
      connector: { type: 'string', description: 'For wake_on connector_event and events: the connector slug.' },
      event: { type: 'string', description: 'For on=event: the workspace event type or glob, comma-separated ("lead.created", "sales.*", "*.message.received"). For connector_event: the event type, as `events` lists it. For app_event: the App event that matters (optional).' },
      subject: { type: 'string', description: 'For on=event: only events about this subject, an id or a glob ("issue/123", "order-*", a session id for session.turn.completed).' },
      config: { type: 'object', description: 'For wake_on connector_event: the event\'s config fields, as `events` lists them (only when it has required ones).' },
      app: { type: 'string', description: 'For on=app_event only: the App whose OWN events start each run or wake this session. Not the App a run calls: that is target_app.' },
      expect_event_within: { type: 'string', description: 'For wake_on and automate with on=app_event: the silence alert, e.g. "1h" (5m to 30d, a few check intervals). No App event for that long tells the person once; the next event clears it.' },
      prompt: { type: 'string', description: 'For create and automate: the message each run starts with. In automate, read the event with {{ event.data.<field> }} or {{ body.<field> }}.' },
      agent: { type: 'string', description: 'For create and automate: the agent each run starts a session of. Without it, create is a reminder to this session (prefer follow_up). automate needs it unless target_app is set: a schedule cannot start My Kortix ("worker" for general work).' },
      every: { type: 'string', description: 'For follow_up, create and automate (schedule): repeat interval, e.g. "4h", "1d".' },
      cron: { type: 'string', description: 'For follow_up and create: a cron expression, e.g. "0 9 * * 1-5". For automate (schedule): 6 fields, seconds first, e.g. "0 0 9 * * 1-5".' },
      timezone: { type: 'string', description: 'With cron: an IANA time zone, e.g. "Europe/Berlin".' },
      at: { type: 'string', description: 'For follow_up and create: one time, ISO 8601.' },
      in: { type: 'string', description: 'For follow_up and create: once, after this long, e.g. "3h".' },
      id: { type: 'string', description: 'For pause, resume, run_now, remove: the id, as list shows it (reminder.<hex>, trigger.<hex> or a schedule slug).' },
      ids: { type: 'array', items: { type: 'string' }, description: 'For run_now on several schedules or automations at once (up to 8): their ids, as list shows them. All test runs start together and are awaited in one window.' },
      force: { type: 'boolean', description: 'For resume: put it live without the test this session ran. Only when the person said to skip the test.' },
    },
    required: ['action'],
  },
  async execute(args: Record<string, any>, context: PlatformToolContext) {
    const action = String(args.action ?? '')
    if (action === 'follow_up') return followUp(args, context)
    if (action === 'wake_on') return wakeOn(args, context)
    if (action === 'events') return events(args, context)
    if (action === 'list') return list(context)
    if (action === 'create') return create(args, context)
    if (action === 'automate') return automate(args, context)
    if (action === 'test') return testAutomation(args, context)
    if (action === 'runs') return automationRuns(args, context)
    if (!(ACTIONS as readonly string[]).includes(action)) return fail(TOOL, action, 'Unknown action', { kind: 'invalid', message: `Use one of: ${ACTIONS.join(', ')}.` }, context)
    const verb = (action === 'delete' ? 'remove' : action) as keyof typeof VERB
    if (verb === 'run_now' && Array.isArray(args.ids)) {
      const ids = [...new Set(args.ids.map((value: unknown) => (typeof value === 'string' ? value.trim() : '')))] as string[]
      // The same shapes as `id` below (CWE-22, CWE-88); a follow-up of this chat is not a schedule to test.
      const bad = ids.find((value) => (!RUNTIME_ID.test(value) && !TRIGGER_SLUG.test(value)) || value.startsWith('reminder.'))
      if (!ids.length || ids.length > RUN_NOW_MANY || bad !== undefined) {
        return fail(TOOL, action, 'Which ones?', { kind: 'invalid', message: `\`ids\` takes 1 to ${RUN_NOW_MANY} schedule or automation ids exactly as list shows them (trigger.<12 hex> or a slug), no follow-ups.` }, context)
      }
      return runNowMany(action, ids, context)
    }
    // `automate` names an automation by `name`; the verbs that follow it take the same word as `id`.
    const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : typeof args.name === 'string' ? args.name.trim() : ''
    if (!id) return fail(TOOL, action, 'Which one?', { kind: 'invalid', message: 'Pass id (or name), as list shows it.' }, context)
    // Exactly the shapes `list` prints. The id goes into the CLI's request path, where `/` or `..` would address
    // another endpoint (CWE-22), and an option-shaped one would leave pause/resume with no trigger, so the CLI
    // would flip the project-wide switch (CWE-88). Neither shape can be either.
    if (!RUNTIME_ID.test(id) && !TRIGGER_SLUG.test(id)) {
      return fail(
        TOOL,
        action,
        'Which one?',
        { kind: 'invalid', message: '`id` must be an id exactly as list shows it: reminder.<12 hex>, trigger.<12 hex>, or a schedule slug (lower-case letters, digits, "-" and "_").' },
        context,
      )
    }
    if (verb === 'resume' && !id.startsWith('reminder.') && args.force !== true) {
      const missing = await untested(id, context)
      if (missing) return fail(TOOL, action, 'Test it before it goes live', { kind: 'invalid', message: missing }, context)
    }
    const changed = await change(action, verb, id, context)
    // A run started now is a test run of a schedule; resume waits for its outcome.
    if (verb === 'run_now' && changed.ok) noteTest(context, id, 'matched', Date.now())
    return changed
  },
}
