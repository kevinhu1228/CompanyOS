/**
 * Separate-session subagent spawn: the `agent` tool's `session: "separate"`
 * (the default) as a REAL Kortix child session.
 *
 * RFC `.agents/skills/learnings/work/claude-code-harness-parity/README.md`,
 * Pillar 1 (the keystone). The model picks the session per call
 * (`extensions/subagents.ts`); `routeSubagent` below decides where the call
 * runs. A separate call runs here when the box has a control plane. Otherwise
 * it runs in this session (`PiRuntime.spawnSession`), and the tool result says
 * why.
 * A spawn is one `POST /v1/projects/:id/sessions` from this box, which
 * provisions the child its own sandbox + pi and runs the prompt. The child
 * auto-links to this session as its parent: the box's `KORTIX_TOKEN` is
 * session-bound, and the API reads the caller session from it
 * (`middleware/caller-session.ts` → `session-create.ts` `parentSessionId` and
 * `metadata.spawned_by_session`). That same link authorizes every later read
 * of the child from this box (`agentSessionStanding`, connectors/share.ts):
 * the session row, its stored session log (`GET …/sessions/:id/log`), a
 * follow-up prompt, a stop. The v1 transcript route (`GET …/transcript`) was
 * removed by P8.3 of the session-log plan; a daemon older than this file read it.
 *
 * The return shape is `SpawnSessionResult`, identical to the in-process path:
 * the tool part carries the child id in `metadata.sessionId` and the output
 * starts `task_id: <id>`.
 *
 * What a child gets, and why it never has more than its parent:
 *  - A named project agent (`subagent_type: reviewer`) runs as that agent. The
 *    API authorizes the agent exactly as for any session the caller starts.
 *  - A built-in (`general`, `explore`), a fork or an inline spec runs as the
 *    PARENT's own resolved agent (runtime.ts `cloudParent`), My Kortix
 *    included, so its grant, connectors, secrets, sandbox and originating
 *    channel are the parent's, never another agent's. Only a parent with no
 *    resolved agent (a router) omits `agent_name`, and the API picks.
 *  - An inline spec's instructions are the child's own system prompt: they
 *    ride in `runtime_context` ({@link AGENT_INSTRUCTIONS_CONTEXT_KEY}, at most
 *    4,096 characters), and the child's runtime uses them as its base prompt
 *    in place of its agent's (runtime.ts `systemPrompt`). Under the platform
 *    coordinator every spec prompt rides there, because My Kortix's own
 *    prompt never runs in a child; the API lets a My Kortix child carrying the
 *    key through its recursion stop (session-create.ts). Any other spec prompt
 *    (a built-in's, a fork's) is a note beside the agent's own prompt and
 *    rides in `initial_context`, which the child pastes into its first message.
 *  - The parent's effective tool list, intersected with the spec's list, rides
 *    in `runtime_context` (`kortix.subagent.tools`) for EVERY child, named
 *    agents included. The child's runtime narrows its own tools to it
 *    (runtime.ts `rootToolAllowed`), so a child never has a tool its parent
 *    lacks, the same rule as the in-process path.
 *  - Not forwarded: `variant` (a named child applies its own agent's variant;
 *    a built-in or inline spec has none) and the spec `permission` (the child
 *    runs under its agent's permission policy, never a wider one).
 *
 * Background (`run_in_background`): the create body carries
 * `metadata.notify_parent: true` and the call returns as soon as the child
 * exists (`status: 'started'`). The API, not this box, tells the parent when
 * the child finishes: it delivers the child's report into this session as a
 * new message (apps/api `projects/subagent-notice.ts`), so the notice
 * survives this box restarting. A `task_id` resumes a background child in the
 * background.
 *
 * Workflow inputs (`extensions/workflow.ts`): `runtimeContext` adds keys to
 * the create body's `runtime_context` (the subagent keys win; the whole object
 * must fit the API's 16 KiB), `waitMs` replaces the 30 min wait ceiling, and
 * `stallMs` watches the tail of the child's session log at most once a minute:
 * no new message, block, text or reasoning, no status change, and no tool call
 * still running, for `stallMs` stops the child and returns an error with
 * `stalled: true`. `toolTimeoutMs` (with `stallMs`) makes one tool call older
 * than it a stall too; without it a running tool call is progress however long
 * it runs. `onQuiet` gets, at each check, when the log last changed.
 *
 * A child stopped from outside the call (its turn ended `aborted`, or its row
 * says `stopped`) is `aborted`, never a failure; `stoppedBy: 'person'` when
 * the API's turn ledger names a person's Stop (`UserStop`).
 *
 * Names, teams and forks (`agent({ name, fork })`, `extensions/subagents.ts`):
 *  - `handle` stores metadata `agent_handle` (and `kortix.agent.handle` in
 *    `runtime_context`): the name `send_message` resolves. Reuse first: when
 *    the newest child of this session with that name finished its turn
 *    (idle, completed or stopped), the call is a follow-up to it, exactly a
 *    `task_id` resume, and the result carries `continued: true`. A child with
 *    that name that still works (or waits for its person) refuses the call
 *    and is named. A failed, archived or deleted child frees the name.
 *  - `teammate` (`team: true`, flag `agent_teams`, depth 0) also stores
 *    metadata `team_lead` = this session and `kortix.team.lead` in
 *    `runtime_context`, always runs in the background, and its
 *    `initial_context` tells it about `send_message` and the task list.
 *  - `fork` sets `fork_from_session_id` = this session: the API copies this
 *    session's history into the child, which then runs the prompt. The box
 *    flushes its session-log journal first (`flushHistory`, at most
 *    `FORK_HISTORY_FLUSH_MS`), so the copy ends with the step that called
 *    `agent`. A fork to a named agent gets `FORK_PROMPT` as `initial_context`.
 *
 * Stop (`task_stop`): {@link cloudStopChild} stops one child of this session,
 * by id or by its handle.
 *
 * Guardrails: at most `maxLive` children run at once per parent: the ones this
 * box waits on or is creating, plus its background children the API still
 * lists as working. A child at depth `maxDepth` cannot start another separate
 * child (depth rides in `runtime_context` as `kortix.subagent.depth`). Both
 * refuse with an error that names `session: "same"` as the way out. An
 * aborted parent call stops its child.
 */
import { AGENT_HANDLE_KEY, TEAM_LEAD_KEY } from '@kortix/api-contract/multi-agent'
import { SUBAGENT_NOTIFY_PARENT_KEY } from '@kortix/api-contract/runtime-relay'
import { toV1, type SessionLog, type SessionLogPage } from '@kortix/api-contract/session-log'
import { logger } from '@/lib/log/logger'
import { FORK_PROMPT, type SpawnSessionInput, type SpawnSessionResult, type SubagentSession } from './extensions/subagents'
import { flushSessionLogJournal } from '../shared/session-log-journal'
import { AGENT_CHAT_CONTEXT_KEY } from './agent-chat'
import { FRONT_CONTEXT_KEY, FRONT_THREAD_CONTEXT_KEY } from './front'
import { WATCHER_CONTEXT_KEY } from './watcher'
import { withWorkspaceRouteFallback } from '@/lib/kortix-api/workspace-routes'

/** Why a separate call ran in this session instead. The tool result carries it to the model. */
export const NO_CONTROL_PLANE_NOTICE =
  'This session has no Kortix control plane to start a separate session from, so the subagent ran inside this session.'
/** Why a `run_in_background` call waited for its result. */
export const FOREGROUND_NOTICE = 'Only a separate session runs in the background, so this subagent ran in the foreground.'

/**
 * Where one `agent` call runs. A `task_id` resumes the child where it was
 * created: a child this session holds in process is `same`, any other id is
 * a separate session. A new call runs where `requested` says (default
 * `separate`). A separate call the box cannot serve runs in
 * this session, with a notice; it never fails.
 */
export function routeSubagent(input: {
  requested?: SubagentSession
  taskId?: string
  /** The task_id names a child this session runs in process. */
  localChild: boolean
  /** The box can reach its control plane (`cloudSubagentApiFrom` is not null). */
  controlPlane: boolean
  /** The call asked for `run_in_background`. */
  background?: boolean
}): { session: SubagentSession; notice?: string } {
  const same = (notice?: string) => {
    const text = [notice, input.background ? FOREGROUND_NOTICE : undefined].filter(Boolean).join(' ')
    return text ? { session: 'same' as const, notice: text } : { session: 'same' as const }
  }
  if (input.taskId) return input.localChild ? same() : { session: 'separate' }
  if (input.requested === 'same') return same()
  if (!input.controlPlane) return same(NO_CONTROL_PLANE_NOTICE)
  return { session: 'separate' }
}

/** `runtime_context` key: this session's subagent depth (a root session has none = 0). */
export const SUBAGENT_DEPTH_KEY = 'kortix.subagent.depth'
/** `runtime_context` key: comma-separated tool names this session may use (absent = no narrowing). */
export const SUBAGENT_TOOLS_KEY = 'kortix.subagent.tools'
/** `runtime_context` key: the name the parent gave this session (`agent({ name })`). */
export const AGENT_HANDLE_CONTEXT_KEY = 'kortix.agent.handle'
/** `runtime_context` key: the lead session of this teammate (agent teams). */
export const TEAM_LEAD_CONTEXT_KEY = 'kortix.team.lead'
/**
 * `runtime_context` key: an inline agent's instructions, this session's own
 * system prompt in place of its agent's. Only a box creating its own child
 * sets a `kortix.` key (apps/api `session-runtime-context.ts`).
 */
export const AGENT_INSTRUCTIONS_CONTEXT_KEY = 'kortix.agent.instructions'
/**
 * `runtime_context` key: `all` on a Kortix Bot session (apps/api
 * `bots/keys.ts`): the session sees every workspace skill, whatever `skills:`
 * its agent grants. Only the API sets it.
 */
export const BOT_SKILLS_CONTEXT_KEY = 'kortix.bot.skills'
/** A name `agent({ name })` takes: what `send_message` addresses. */
export const AGENT_HANDLE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/

/** Defaults for the two guardrails; the box env can override both (config.ts). */
export const DEFAULT_MAX_LIVE_CLOUD_SUBAGENTS = 4
export const DEFAULT_MAX_CLOUD_SUBAGENT_DEPTH = 2

/** The API's caps on the two create fields this module fills (`@kortix/api-contract`). */
const INITIAL_CONTEXT_MAX_CHARS = 8_192
const RUNTIME_CONTEXT_STRING_MAX = 4_096
const RUNTIME_CONTEXT_MAX_BYTES = 16 * 1024
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/

/** The API callback target and this parent's limits, from the box env. */
/** `runtime_context` key: the model the parent's turn runs, for a child created with no model (`session-create.ts`). */
export const PARENT_MODEL_CONTEXT_KEY = 'kortix.parent_model'

export interface CloudSubagentApi {
  /** `KORTIX_API_URL`, with or without the `/v1` suffix. */
  apiUrl: string
  projectId: string
  /** The session's sandbox token (`KORTIX_TOKEN`); its bearer identifies this session as the parent. */
  token: string
  /** This box's own session id (`KORTIX_SESSION_ID`): a resumed `task_id` must name one of its children. */
  sessionId?: string
  /** The parent's resolved agent, set per call. Built-in, fork and inline children run as it. Absent (a router): the API picks. */
  parentAgent?: string
  /** This session is the platform coordinator (My Kortix): every spec prompt is its child's own system prompt. */
  coordinator?: boolean
  /**
   * The model this session's turn runs on (`provider/model`), set per call. A
   * child the call names no model for inherits it, unless its agent pins one
   * (the API decides that: this box may not compile the child's agent).
   */
  parentModel?: string
  /** This session's own subagent depth (0 for a root session). */
  depth: number
  maxDepth: number
  maxLive: number
  /** Every tool the parent agent may use, set per call. A child gets at most these. Absent: the parent is not narrowed. */
  toolAllowlist?: string[]
  /** Children this box is creating or waiting on right now. One counter per box, shared by every call. */
  live: { count: number }
  fetchImpl?: typeof fetch
  /** Send this session's history to the API before a fork copies it (default: the session-log journal). True when acknowledged. */
  flushHistory?: () => Promise<boolean>
}

/**
 * How long a fork waits for this session's history to reach the API: the journal's
 * attachment budget (10 s) plus its acknowledgement wait (3 s), rounded up.
 */
export const FORK_HISTORY_FLUSH_MS = 15_000

/** What a session's own `runtime_context` says about it as a subagent. */
export interface SubagentContext {
  depth: number
  tools?: string[]
  /** The name the parent gave this session. */
  handle?: string
  /** The lead session of this teammate. */
  teamLead?: string
  /** A router (`kortix.front`, front.ts): messaging tools only, and its workers are not narrowed to them. */
  front?: boolean
  /** A worker of a router (`kortix.front.thread`): its answer reaches the thread as its run's report. */
  frontThread?: boolean
  /** A space's watcher (`kortix.watcher`, watcher.ts): no tools, one JSON decision per turn. */
  watcher?: boolean
  /** A thread of a person's chat with an agent (`kortix.agent_chat`, agent-chat.ts): its reply leads with a short overview. */
  agentChat?: boolean
  /** An inline agent's instructions ({@link AGENT_INSTRUCTIONS_CONTEXT_KEY}): the base system prompt. */
  instructions?: string
  /** A Kortix Bot session ({@link BOT_SKILLS_CONTEXT_KEY} = `all`): every workspace skill is listed. */
  allSkills?: boolean
}

/** Parse `KORTIX_SESSION_CONTEXT` (the API's JSON envelope of `runtime_context`). Malformed = a root session. */
export function subagentContextFrom(raw: string | undefined): SubagentContext {
  if (!raw?.trim()) return { depth: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { depth: 0 }
  }
  if (!parsed || typeof parsed !== 'object') return { depth: 0 }
  const record = parsed as Record<string, unknown>
  const rawDepth = record[SUBAGENT_DEPTH_KEY]
  const depth = typeof rawDepth === 'number' && Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 0
  const handle = typeof record[AGENT_HANDLE_CONTEXT_KEY] === 'string' && AGENT_HANDLE.test(record[AGENT_HANDLE_CONTEXT_KEY] as string) ? (record[AGENT_HANDLE_CONTEXT_KEY] as string) : undefined
  const lead = typeof record[TEAM_LEAD_CONTEXT_KEY] === 'string' && (record[TEAM_LEAD_CONTEXT_KEY] as string).trim() ? (record[TEAM_LEAD_CONTEXT_KEY] as string).trim() : undefined
  const instructions = typeof record[AGENT_INSTRUCTIONS_CONTEXT_KEY] === 'string' ? (record[AGENT_INSTRUCTIONS_CONTEXT_KEY] as string).trim() : ''
  const named = {
    depth,
    ...(handle ? { handle } : {}),
    ...(lead ? { teamLead: lead } : {}),
    // Only the boolean true marks a front or its worker: the API sets these keys, never a person.
    ...(record[FRONT_CONTEXT_KEY] === true ? { front: true } : {}),
    ...(record[FRONT_THREAD_CONTEXT_KEY] === true ? { frontThread: true } : {}),
    ...(record[WATCHER_CONTEXT_KEY] === true ? { watcher: true } : {}),
    ...(record[AGENT_CHAT_CONTEXT_KEY] === true ? { agentChat: true } : {}),
    ...(instructions ? { instructions } : {}),
    ...(record[BOT_SKILLS_CONTEXT_KEY] === 'all' ? { allSkills: true } : {}),
  }
  const rawTools = record[SUBAGENT_TOOLS_KEY]
  if (typeof rawTools !== 'string') return named
  // A present key always narrows: an empty or all-invalid list means no tools, never all tools.
  return { ...named, tools: rawTools.split(',').map((name) => name.trim()).filter((name) => TOOL_NAME.test(name)) }
}

/** Resolve the callback target, or null when the box has no control plane (a local/offline box). */
export function cloudSubagentApiFrom(input: {
  apiUrl?: string
  projectId?: string
  sandboxToken?: string
  sessionId?: string
  context?: SubagentContext
  maxLive?: number
  maxDepth?: number
}): CloudSubagentApi | null {
  const apiUrl = input.apiUrl?.trim()
  const projectId = input.projectId?.trim()
  const token = input.sandboxToken?.trim()
  if (!apiUrl || !projectId || !token) return null
  return {
    apiUrl,
    projectId,
    token,
    ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
    depth: input.context?.depth ?? 0,
    maxDepth: input.maxDepth ?? DEFAULT_MAX_CLOUD_SUBAGENT_DEPTH,
    maxLive: input.maxLive ?? DEFAULT_MAX_LIVE_CLOUD_SUBAGENTS,
    ...(input.context?.tools ? { toolAllowlist: input.context.tools } : {}),
    live: { count: 0 },
  }
}

/** `https://api.example.com/v1` → `https://api.example.com`. `/v1` is part of every path below. */
function apiOrigin(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -'/v1'.length) : trimmed
}

/** `provider/model` → the two fields `onSession`/the result report. Best-effort; informational only. */
function splitModel(ref: string | undefined): { providerID: string; modelID: string } {
  if (!ref) return { providerID: 'kortix', modelID: 'default' }
  const slash = ref.indexOf('/')
  return slash < 0 ? { providerID: 'kortix', modelID: ref } : { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) }
}

/** Built-in subagent names and the inline label: none is a real project agent, so the child runs as the parent's agent, with the parent's access. */
const CLOUD_UNMAPPABLE_AGENTS = new Set(['general', 'explore', 'inline'])

/** Poll the child session until it goes idle, at most this long. */
// ponytail: fixed 30 min ceiling + 2 s poll; make it env-tunable if a real subagent run needs longer.
const WAIT_CEILING_MS = 30 * 60_000
const POLL_INTERVAL_MS = 2_000
/** A stall watch (`SpawnSessionInput.stallMs`) reads the tail of the child's session log at most this often. */
const STALL_CHECK_MS = 60_000
/** Messages of the child's session log one stall check reads. */
const PROGRESS_MESSAGES = 3
/** Messages read back from the child's session log to find its last report. */
const READ_BACK_MESSAGES = 20
/** The read-back report is cut here, as the v1 transcript's `detail=full` cut it. */
const REPORT_MAX_CHARS = 16_000

export interface CloudSubagentOptions {
  waitCeilingMs?: number
  pollIntervalMs?: number
  now?: () => number
}

interface Http {
  fetchImpl: typeof fetch
  origin: string
  headers: Record<string, string>
  projectId: string
}

interface SessionRow {
  session_id?: string
  name?: string | null
  status?: string
  parent_session_id?: string | null
  metadata?: Record<string, unknown> | null
  working?: { state?: string; since?: string | null; pending_delivery?: boolean }
  /** The API's board state (`SessionBoardState`); absent from an older API. */
  board_state?: string
}

function sessionUrl(http: Http, childId: string, suffix = ''): string {
  return `${http.origin}/v1/workspaces/${encodeURIComponent(http.projectId)}/sessions/${encodeURIComponent(childId)}${suffix}`
}

/** The tools a child may use: the spec's list, inside this session's own list. Undefined = no narrowing. */
export function childToolAllowlist(own: string[] | undefined, requested: string[] | undefined): string[] | undefined {
  if (!own) return requested
  if (!requested) return own
  return requested.filter((name) => own.includes(name))
}

/**
 * Spawn one real cloud child session for an `agent`-tool call (or send a
 * follow-up to an existing one for `task_id`) and wait for its turn to
 * settle; a background call returns `started` once the child exists. Returns
 * the same shape as the in-process spawn. A refused call throws, like the
 * in-process gates do.
 */
export async function cloudSpawnSession(
  api: CloudSubagentApi,
  input: SpawnSessionInput,
  opts: CloudSubagentOptions = {},
): Promise<SpawnSessionResult> {
  const model = splitModel(input.model)
  const http: Http = {
    fetchImpl: withWorkspaceRouteFallback(api.fetchImpl ?? fetch),
    origin: apiOrigin(api.apiUrl),
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    projectId: api.projectId,
  }
  if (input.sessionId) return resumeChild(api, http, input, model, opts)

  if (api.depth >= api.maxDepth) {
    throw new Error(
      `Separate subagent sessions nest at most ${api.maxDepth} levels and this session is level ${api.depth}. Pass session: "same" to run it inside this session, or do the task here.`,
    )
  }
  if (input.fork && !api.sessionId) throw new Error('This session has no session id to fork from, so fork is not possible here.')
  const handle = checkedHandle(input)
  // Reuse first: the name of a finished child of this session continues that child.
  const earlier = handle ? await namedChild(api, http, handle) : null
  if (earlier) {
    if (input.fork) {
      throw new Error(`The name "${handle}" belongs to your subagent ${earlier}, so a fork cannot take it. Omit fork to continue that subagent, or pick another name for the fork.`)
    }
    const result = await resumeChild(api, http, { ...input, sessionId: earlier }, model, opts)
    return { ...result, continued: true }
  }
  const createBody = buildCreateBody(api, input)
  // Reserved before the first await: parallel `agent` calls in one message all pass through here.
  reserveLiveSlot(api)
  try {
    await refuseOverLiveCap(api, http)
    // The API copies this session's history from its journal, which a running turn sends
    // at most every 5 s. Without this the copy lacks the step that called `agent`, so the
    // fork made the same call again; and a session whose first batch was not sent yet
    // could not fork at all (409 "Source history capture is incomplete").
    if (input.fork) {
      const sent = await (api.flushHistory ?? (() => flushSessionLogJournal(FORK_HISTORY_FLUSH_MS)))()
      if (!sent) logger.warn('[cloud-subagent] fork: the history was not acknowledged before the copy', { parent: api.sessionId })
    }
    let created: Response
    try {
      created = await http.fetchImpl(`${http.origin}/v1/workspaces/${encodeURIComponent(api.projectId)}/sessions`, {
        method: 'POST',
        headers: http.headers,
        body: JSON.stringify(createBody),
      })
    } catch (err) {
      return { sessionId: '', status: 'error', text: '', error: `child session create failed: ${errorText(err)}`, model }
    }
    if (created.status !== 201 && created.status !== 202) {
      const body = (await created.text().catch(() => '')).slice(0, 2000)
      // A colleague whose access waits for the person: nothing started, and that is not a failure.
      const pending = created.status === 409 ? accessApproval(body) : null
      if (pending) return { sessionId: '', status: 'awaiting_approval', text: pending.text, ...(pending.askId ? { askId: pending.askId } : {}), model }
      return { sessionId: '', status: 'error', text: '', error: `child session create answered ${created.status}: ${body.slice(0, 500)}`, model }
    }
    const createdJson = (await created.json().catch(() => null)) as { session_id?: string; sessionId?: string } | null
    const childId = createdJson?.session_id ?? createdJson?.sessionId ?? ''
    if (!childId) {
      return { sessionId: '', status: 'error', text: '', error: 'child session create returned no session_id', model }
    }
    // Publish the child id to the tool part NOW, so the UI links the real child while it works.
    input.onSession?.({ sessionId: childId, model })
    // From here the API lists the child as working, so the slot is released below.
    if (input.background || input.teammate) return { sessionId: childId, status: 'started', text: '', model }
    return await settleAndRead(http, childId, null, input, model, opts)
  } finally {
    api.live.count -= 1
  }
}

function liveCapError(api: CloudSubagentApi, running: number): Error {
  return new Error(
    `At most ${api.maxLive} separate subagent sessions run at once for one session, and ${running} are running. Wait for one to finish, or pass session: "same" to run this one inside this session.`,
  )
}

/** Take one slot of this box's counter, or refuse when the box alone is at the cap. */
function reserveLiveSlot(api: CloudSubagentApi): void {
  if (api.live.count >= api.maxLive) throw liveCapError(api, api.live.count)
  api.live.count += 1
}

/**
 * With a slot reserved: refuse when this box's slots plus its background
 * children the API lists as working pass the cap. The list is the truth after
 * a box restart, when the counter starts at 0. An unreadable list counts 0:
 * the counter still bounds one burst.
 */
async function refuseOverLiveCap(api: CloudSubagentApi, http: Http): Promise<void> {
  if (!api.sessionId) return
  let background = 0
  try {
    background = (await listChildren(api, http)).filter(isWorkingBackgroundChild).length
  } catch (err) {
    logger.warn('[pi] cloud subagent child list failed; counting only this box', { err: errorText(err) })
  }
  if (api.live.count + background > api.maxLive) throw liveCapError(api, api.live.count - 1 + background)
}

/** The call's name, checked before any request. */
function checkedHandle(input: SpawnSessionInput): string | undefined {
  const handle = input.teammate?.handle ?? input.handle
  if (handle !== undefined && !AGENT_HANDLE.test(handle)) {
    throw new Error(`"${handle}" is not a name for a subagent: use 1-40 letters, digits, "-" or "_", starting with a letter or digit.`)
  }
  return handle
}

/**
 * The child of this session that holds `handle` and finished its turn: its id,
 * for a follow-up. Null when no child holds it (or the list cannot be read: a
 * new child then takes the name). Throws when the newest child with the name
 * still works or waits for its person: the name is taken.
 */
async function namedChild(api: CloudSubagentApi, http: Http, handle: string): Promise<string | null> {
  if (!api.sessionId) return null
  let rows: SessionRow[]
  try {
    rows = await listChildren(api, http)
  } catch (err) {
    logger.warn('[pi] cloud subagent child list failed; the name is not checked', { err: errorText(err) })
    return null
  }
  // Newest first: the newest child with the name is the one send_message reaches.
  const holder = rows.find((row) => sameHandle(row.metadata?.[AGENT_HANDLE_KEY], handle) && !FREES_NAME.has(row.status ?? '') && row.board_state !== 'failed')
  if (!holder?.session_id) return null
  if (isBusy(holder)) {
    throw new Error(
      `The name "${handle}" is taken: your subagent ${holder.session_id} (${holder.name ?? 'untitled'}) still works under it. Message it with send_message({ to: "${handle}" }), stop it with task_stop({ name: "${handle}" }), or pick another name.`,
    )
  }
  return holder.session_id
}

/** A child in one of these states no longer holds its name: a new child may take it. */
const FREES_NAME = new Set(['failed', 'archived', 'deleted'])

/** A child that still works, or waits for its person: a follow-up cannot start now. */
function isBusy(row: SessionRow): boolean {
  if (row.board_state) return row.board_state === 'working' || row.board_state === 'needs_input'
  return row.status === 'provisioning' || (row.status === 'running' && (row.working?.state === 'working' || row.working?.pending_delivery === true))
}

/** This session's children, newest first (`GET …/sessions?parent=`). Throws when the list cannot be read. */
async function listChildren(api: CloudSubagentApi, http: Http): Promise<SessionRow[]> {
  const res = await http.fetchImpl(
    `${http.origin}/v1/workspaces/${encodeURIComponent(http.projectId)}/sessions?parent=${encodeURIComponent(api.sessionId ?? '')}&limit=200`,
    { headers: http.headers },
  )
  if (res.status !== 200) throw new Error(`the child list answered ${res.status}`)
  const rows = (await res.json().catch(() => [])) as SessionRow[]
  return Array.isArray(rows) ? rows : []
}

/** A child that still holds its name: not stopped, failed, completed or archived. */
function isLive(row: SessionRow): boolean {
  return !['stopped', 'failed', 'completed', 'archived', 'deleted'].includes(row.status ?? '')
}

const sameHandle = (value: unknown, handle: string) => typeof value === 'string' && value.toLowerCase() === handle.toLowerCase()

function isWorkingBackgroundChild(row: SessionRow): boolean {
  if (row.metadata?.[SUBAGENT_NOTIFY_PARENT_KEY] !== true) return false
  return row.status === 'provisioning' || (row.status === 'running' && row.working?.state === 'working')
}

/** A start that waits for the person to allow its access (`COLLEAGUE_ACCESS_APPROVAL_REQUIRED`): the API's text and the ask. Null: another 409. */
function accessApproval(body: string): { text: string; askId?: string } | null {
  try {
    const json = JSON.parse(body) as { code?: unknown; error?: unknown; ask_id?: unknown }
    if (json.code !== 'COLLEAGUE_ACCESS_APPROVAL_REQUIRED' || typeof json.error !== 'string') return null
    return { text: json.error, ...(typeof json.ask_id === 'string' ? { askId: json.ask_id } : {}) }
  } catch {
    return null
  }
}

/** The create body. Throws on a spec the API would refuse, before any session exists. */
function buildCreateBody(api: CloudSubagentApi, input: SpawnSessionInput): Record<string, unknown> {
  const named = input.agent && !CLOUD_UNMAPPABLE_AGENTS.has(input.agent) ? input.agent : undefined
  const agentName = named ?? api.parentAgent
  // A named agent brings its own prompt. A built-in, fork or inline spec has only this one.
  const spec = named ? '' : input.systemPrompt.trim()
  // The child's own system prompt: an inline agent's instructions, or any spec of the coordinator,
  // whose own prompt never runs in a child. Otherwise the spec is a note beside the agent's prompt.
  const ownPrompt = input.ownPrompt === true || api.coordinator === true ? spec : ''
  const note = ownPrompt ? '' : spec
  if (ownPrompt.length > RUNTIME_CONTEXT_STRING_MAX) {
    throw new Error(`Inline agent instructions are ${ownPrompt.length} characters; a separate subagent session takes at most ${RUNTIME_CONTEXT_STRING_MAX}.`)
  }
  // Every child, named or not, is narrowed to the parent's tools (the in-process path's `rootToolAllowed`).
  const tools = childToolAllowlist(api.toolAllowlist, input.tools)
  const invalid = (tools ?? []).filter((name) => !TOOL_NAME.test(name))
  if (invalid.length > 0) throw new Error(`Invalid tool names for a separate subagent session: ${invalid.join(', ')}.`)
  const toolsValue = tools?.join(',')
  if (toolsValue && toolsValue.length > RUNTIME_CONTEXT_STRING_MAX) {
    throw new Error(`The tool list for a separate subagent session is longer than ${RUNTIME_CONTEXT_STRING_MAX} characters.`)
  }
  const teammate = input.teammate
  const handle = checkedHandle(input)
  // A fork to a named agent runs on that agent's prompt: the fork notice rides beside it.
  const forkNote = named && input.fork ? FORK_PROMPT : ''
  const context = [note, forkNote, teammate ? teammate.instructions.trim() : ''].filter(Boolean).join('\n\n')
  if (context.length > INITIAL_CONTEXT_MAX_CHARS) {
    throw new Error(`Subagent instructions are ${context.length} characters; a separate subagent session takes at most ${INITIAL_CONTEXT_MAX_CHARS}.`)
  }
  const runtimeContext = {
    ...input.runtimeContext,
    [SUBAGENT_DEPTH_KEY]: api.depth + 1,
    ...(tools ? { [SUBAGENT_TOOLS_KEY]: toolsValue ?? '' } : {}),
    ...(handle ? { [AGENT_HANDLE_CONTEXT_KEY]: handle } : {}),
    ...(teammate ? { [TEAM_LEAD_CONTEXT_KEY]: teammate.lead } : {}),
    ...(ownPrompt ? { [AGENT_INSTRUCTIONS_CONTEXT_KEY]: ownPrompt } : {}),
    // No model on the call: the API runs the child on this turn's model unless its agent pins one.
    ...(!input.model && api.parentModel ? { [PARENT_MODEL_CONTEXT_KEY]: api.parentModel } : {}),
  }
  const bytes = new TextEncoder().encode(JSON.stringify(runtimeContext)).byteLength
  if (bytes > RUNTIME_CONTEXT_MAX_BYTES) {
    throw new Error(`The context of a separate subagent session is ${bytes} bytes; the API takes at most ${RUNTIME_CONTEXT_MAX_BYTES}.`)
  }
  const metadata = {
    // The API tells this session when a background child finishes (projects/subagent-notice.ts).
    ...(input.background || teammate ? { [SUBAGENT_NOTIFY_PARENT_KEY]: true } : {}),
    ...(handle ? { [AGENT_HANDLE_KEY]: handle } : {}),
    ...(teammate ? { [TEAM_LEAD_KEY]: teammate.lead } : {}),
  }
  return {
    initial_prompt: input.prompt,
    name: input.title,
    ...(agentName ? { agent_name: agentName } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(context ? { initial_context: context } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(input.fork && api.sessionId ? { fork_from_session_id: api.sessionId } : {}),
    ...(input.access ? { colleague_access: input.access } : {}),
    runtime_context: runtimeContext,
  }
}

/** `task_id` resume: a follow-up prompt to an existing child of THIS session, then the same wait + read-back (none for a background child). */
async function resumeChild(
  api: CloudSubagentApi,
  http: Http,
  input: SpawnSessionInput,
  model: { providerID: string; modelID: string },
  opts: CloudSubagentOptions,
): Promise<SpawnSessionResult> {
  const childId = input.sessionId!
  const notChild = new Error(`task_id ${childId} is not a subagent session of this session`)
  let res: Response
  try {
    res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
  } catch (err) {
    throw new Error(`task_id ${childId} could not be read: ${errorText(err)}`)
  }
  if (res.status === 404 || res.status === 403 || res.status === 400) throw notChild
  if (res.status !== 200) throw new Error(`task_id ${childId} could not be read: the API answered ${res.status}`)
  const row = (await res.json().catch(() => null)) as SessionRow | null
  if (!row || (api.sessionId && row.parent_session_id !== api.sessionId)) throw notChild
  if (row.working?.state === 'working') throw new Error(`task_id ${childId} is already running`)
  const baseline = row.working?.since ?? null
  // A background child stays one: the API delivers this turn's report too.
  const background = row.metadata?.[SUBAGENT_NOTIFY_PARENT_KEY] === true

  reserveLiveSlot(api)
  try {
    await refuseOverLiveCap(api, http)
    let sent: Response
    try {
      sent = await http.fetchImpl(sessionUrl(http, childId, '/prompts'), {
        method: 'POST',
        headers: http.headers,
        body: JSON.stringify({
          client_message_id: crypto.randomUUID(),
          parts: [{ type: 'text', text: input.prompt }],
          client_sent_at_ms: (opts.now ?? Date.now)(),
        }),
      })
    } catch (err) {
      return { sessionId: childId, status: 'error', text: '', error: `follow-up prompt failed: ${errorText(err)}`, model }
    }
    if (sent.status !== 200 && sent.status !== 202) {
      const body = (await sent.text().catch(() => '')).slice(0, 500)
      return { sessionId: childId, status: 'error', text: '', error: `follow-up prompt answered ${sent.status}: ${body}`, model }
    }
    input.onSession?.({ sessionId: childId, model })
    if (background) return { sessionId: childId, status: 'started', text: '', model }
    return await settleAndRead(http, childId, baseline, input, model, opts)
  } finally {
    api.live.count -= 1
  }
}

async function settleAndRead(
  http: Http,
  childId: string,
  baseline: string | null,
  input: Pick<SpawnSessionInput, 'signal' | 'stallMs' | 'waitMs' | 'toolTimeoutMs' | 'onQuiet'>,
  model: { providerID: string; modelID: string },
  opts: CloudSubagentOptions,
): Promise<SpawnSessionResult> {
  const signal = input.signal
  const settled = await waitForIdle(http, childId, baseline, signal, { ...opts, ...(input.waitMs ? { waitCeilingMs: input.waitMs } : {}) }, {
    ...(input.stallMs ? { stallMs: input.stallMs } : {}),
    ...(input.toolTimeoutMs ? { toolTimeoutMs: input.toolTimeoutMs } : {}),
    ...(input.onQuiet ? { onQuiet: input.onQuiet } : {}),
  })
  if (settled.status === 'stalled') {
    // A new attempt starts in a new session: this one must not keep working beside it.
    await stopChild(http, childId)
    return { sessionId: childId, status: 'error', text: '', error: settled.error, model, stalled: true }
  }
  if (settled.status === 'aborted') {
    // The parent gave up on the call: do not leave the child working (and billing) on its own.
    if (signal?.aborted) {
      await stopChild(http, childId)
      return { sessionId: childId, status: 'aborted', text: '', model }
    }
    // Stopped from outside the call: say who, when the API's ledger knows.
    return { sessionId: childId, status: 'aborted', text: '', model, ...((await stoppedByPerson(http, childId)) ? { stoppedBy: 'person' as const } : {}) }
  }
  if (settled.status === 'timeout') {
    // Stop it: a child nobody waits on would keep using compute, and its freed slot would let the cap be exceeded.
    await stopChild(http, childId)
    return { sessionId: childId, status: 'error', text: '', error: `${settled.error}; the child session was stopped`, model }
  }
  if (settled.status === 'error') return { sessionId: childId, status: 'error', text: '', error: settled.error, model }
  const report = await readFinalText(http, childId)
  // The child's last turn was stopped, not failed: a Stop from outside this call (a person, task_stop).
  if (report.aborted) return { sessionId: childId, status: 'aborted', text: '', model, ...((await stoppedByPerson(http, childId)) ? { stoppedBy: 'person' as const } : {}) }
  if (report.error) return { sessionId: childId, status: 'error', text: '', error: report.error, model }
  return { sessionId: childId, status: 'completed', text: report.text, model }
}

/** The API's turn ledger says a person's Stop ended the child's last turn (`UserStop`). False when it cannot be read. */
async function stoppedByPerson(http: Http, childId: string): Promise<boolean> {
  return (await readLastTurnEnd(http, childId))?.name === 'UserStop'
}

type Settled = { status: 'completed' | 'error' | 'aborted' | 'timeout' | 'stalled'; error?: string }

/** The stall watch of one wait (`SpawnSessionInput.stallMs`, `toolTimeoutMs`, `onQuiet`). */
interface StallWatch {
  stallMs?: number
  toolTimeoutMs?: number
  onQuiet?: (since: number) => void
}

/**
 * Poll `GET /v1/projects/:projectId/sessions/:childId` until the child's turn
 * settles: `working.state` is `idle` after it was seen working, or idle with a
 * `since` newer than `baseline` (a turn that started and ended between two
 * polls), or the lifecycle `status` is terminal.
 */
async function waitForIdle(
  http: Http,
  childId: string,
  baseline: string | null,
  signal: AbortSignal | undefined,
  opts: CloudSubagentOptions,
  watch: StallWatch = {},
): Promise<Settled> {
  const now = opts.now ?? (() => Date.now())
  const ceiling = opts.waitCeilingMs ?? WAIT_CEILING_MS
  const interval = opts.pollIntervalMs ?? POLL_INTERVAL_MS
  const deadline = now() + ceiling
  let everWorked = false
  const stallMs = watch.stallMs
  const toolTimeoutMs = watch.toolTimeoutMs && watch.toolTimeoutMs > 0 ? watch.toolTimeoutMs : undefined
  // `lastOutput`: the log last changed. `lastProgress`: that, or a tool call still running (and within `toolTimeoutMs`).
  const stall =
    stallMs && stallMs > 0
      ? { lastProgress: now(), lastOutput: now(), lastCheck: now(), signature: undefined as string | undefined, toolSeen: new Map<string, number>() }
      : null
  const checkEvery = stallMs ? Math.min(STALL_CHECK_MS, stallMs, toolTimeoutMs ?? Infinity) : Infinity
  for (;;) {
    if (signal?.aborted) return { status: 'aborted' }
    if (now() > deadline) return { status: 'timeout', error: `child session did not settle within ${Math.round(ceiling / 60_000)} min` }
    let res: Response
    try {
      res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    } catch (err) {
      logger.warn('[pi] cloud subagent poll failed, retrying', { childId, err: errorText(err) })
      await delay(interval, signal)
      continue
    }
    if (res.status === 200) {
      const row = (await res.json().catch(() => null)) as SessionRow | null
      if (row) {
        if (row.status === 'failed') return { status: 'error', error: 'child session failed' }
        if (row.status === 'stopped') return { status: 'aborted' }
        const working = row.working
        if (working?.state === 'working' || working?.pending_delivery) everWorked = true
        const idle = working?.state === 'idle' && !working.pending_delivery
        const newTurnEnded = idle && !!working?.since && working.since !== baseline
        if ((idle && (everWorked || newTurnEnded)) || row.status === 'completed') return { status: 'completed' }
      }
    } else if (res.status === 404) {
      return { status: 'error', error: 'child session disappeared' }
    }
    if (stall && stallMs && now() - stall.lastCheck >= checkEvery) {
      stall.lastCheck = now()
      const probe = await progressProbe(http, childId)
      if (probe) {
        // The first read is the baseline; a change after it is new output.
        if (stall.signature !== undefined && probe.signature !== stall.signature) stall.lastOutput = stall.lastProgress = now()
        stall.signature = probe.signature
        if (probe.tool) {
          // A tool call still running is progress, unless it has run past `toolTimeoutMs` (a hung command).
          if (!stall.toolSeen.has(probe.tool.id)) stall.toolSeen.set(probe.tool.id, now())
          const age = now() - (probe.tool.startedAt ?? stall.toolSeen.get(probe.tool.id)!)
          if (toolTimeoutMs && age > toolTimeoutMs) {
            return { status: 'stalled', error: `agent stalled: one tool call ran longer than ${durationText(toolTimeoutMs)} (toolTimeoutMs)` }
          }
          stall.lastProgress = now()
        }
        watch.onQuiet?.(stall.lastOutput)
      }
      if (now() - stall.lastProgress > stallMs) {
        return { status: 'stalled', error: `agent stalled: no new output for ${Math.round(stallMs / 60_000)} min` }
      }
    }
    await delay(interval, signal)
  }
}

/**
 * The tail of the child's session log as a signature (message ids, statuses,
 * block counts, text and reasoning lengths, tool states), and whether a tool
 * call of the newest message still runs. The box journals a running turn at
 * most 5 s behind. Null when the tail could not be read: the probe itself
 * never decides a stall.
 */
async function progressProbe(http: Http, childId: string): Promise<{ signature: string; tool: { id: string; startedAt?: number } | null } | null> {
  try {
    const tail = await readLogTail(http, childId, PROGRESS_MESSAGES)
    if (!tail.ok) return null
    const calls = (m: LogMessage | undefined) => (m?.blocks ?? []).flatMap((b) => (b.type === 'tool_call' ? [b] : []))
    const written = (m: LogMessage) =>
      m.blocks.reduce((n, b) => n + (b.type === 'text' || b.type === 'reasoning' ? (b.text?.length ?? 0) : 0), 0)
    // The oldest tool call of the newest message that still runs: its age is what `toolTimeoutMs` bounds.
    const running = calls(tail.messages.at(-1)).find((call) => call.status === 'running' || call.status === 'pending')
    const startedAt = running?.started_at ? Date.parse(running.started_at) : NaN
    return {
      signature: JSON.stringify(tail.messages.map((m) => [m.message_id, m.status, m.blocks.length, written(m), calls(m).map((c) => c.status)])),
      tool: running ? { id: running.call_id ?? running.id, ...(Number.isFinite(startedAt) ? { startedAt } : {}) } : null,
    }
  } catch {
    return null
  }
}

/** One message of a `GET …/log` page. */
type LogMessage = SessionLogPage['messages'][number]
type LogTail = { ok: true; messages: LogMessage[] } | { ok: false; status: number }

/**
 * The newest `limit` messages of the child's root thread, oldest first, from
 * its stored session log: `GET …/sessions/:id/log`, the API's copy, which
 * answers while the child's box is parked. A child that saved nothing yet
 * (404 `session_log_missing`) reads as no messages. Any other non-200 is
 * `{ ok: false, status }`. Throws on a network failure.
 */
async function readLogTail(http: Http, childId: string, limit: number): Promise<LogTail> {
  const res = await http.fetchImpl(sessionUrl(http, childId, `/log?limit=${limit}`), { headers: http.headers })
  if (res.status === 404) {
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null
    return body?.code === 'session_log_missing' ? { ok: true, messages: [] } : { ok: false, status: 404 }
  }
  if (res.status !== 200) return { ok: false, status: res.status }
  const page = (await res.json().catch(() => null)) as SessionLogPage | null
  return { ok: true, messages: Array.isArray(page?.messages) ? page.messages : [] }
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve() }
    // The listener goes when the timer fires: one wait polls up to ~900 times on the same signal.
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** What `task_stop` came to. */
export interface StopChildResult {
  sessionId: string
  handle: string | null
  title: string | null
  /** False: it had already ended; nothing was stopped. */
  stopped: boolean
}

/**
 * `task_stop`: stop one child of this session, by its session id or by the
 * name it was started with. Throws a plain-words error when no child of this
 * session matches, or the API refuses the stop.
 */
export async function cloudStopChild(api: CloudSubagentApi, target: { taskId?: string; name?: string }): Promise<StopChildResult> {
  const http: Http = {
    fetchImpl: withWorkspaceRouteFallback(api.fetchImpl ?? fetch),
    origin: apiOrigin(api.apiUrl),
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    projectId: api.projectId,
  }
  let row: SessionRow | undefined
  const name = target.name?.trim().replace(/^@/, '')
  if (target.taskId?.trim()) {
    const id = target.taskId.trim()
    const res = await http.fetchImpl(sessionUrl(http, id), { headers: http.headers })
    const read = res.status === 200 ? ((await res.json().catch(() => null)) as SessionRow | null) : null
    if (!read || (api.sessionId && read.parent_session_id !== api.sessionId)) throw new Error(`task_id ${id} is not a subagent session of this session.`)
    row = { ...read, session_id: read.session_id ?? id }
  } else if (name) {
    const rows = await listChildren(api, http)
    const matches = rows.filter((candidate) => sameHandle(candidate.metadata?.[AGENT_HANDLE_KEY], name))
    row = matches.find(isLive) ?? matches[0]
    if (!row?.session_id) throw new Error(`No subagent of this session is named "${name}". list_agents with scope "mine" shows your subagents.`)
  } else {
    throw new Error('Name the subagent to stop: task_id, or the name you started it with.')
  }
  const sessionId = row.session_id!
  const handle = typeof row.metadata?.[AGENT_HANDLE_KEY] === 'string' ? (row.metadata[AGENT_HANDLE_KEY] as string) : null
  if (!isLive(row)) return { sessionId, handle, title: row.name ?? null, stopped: false }
  const res = await http.fetchImpl(sessionUrl(http, sessionId, '/stop'), { method: 'POST', headers: http.headers, body: '{}' })
  if (res.status !== 200 && res.status !== 202 && res.status !== 204) {
    const body = (await res.text().catch(() => '')).slice(0, 300)
    throw new Error(`The stop of ${handle ?? sessionId} was refused: the API answered ${res.status}${body ? `: ${body}` : ''}.`)
  }
  return { sessionId, handle, title: row.name ?? null, stopped: true }
}

/** Where one child of this session stands, for the workflow tool's automatic resume. */
export interface ChildReport {
  /** `working`: a turn runs or a prompt waits; `settled`: its last turn ended; `stopped`/`failed`: its lifecycle says so; `missing`: no such child of this session, or unreadable. */
  state: 'working' | 'settled' | 'stopped' | 'failed' | 'missing'
  /** Its last turn's final text (`settled` and `stopped` only); '' when none. */
  text: string
  /** How its last turn ended, from the API's turn ledger (`GET …/turn` `last_ended`); absent when unknown. */
  lastEnd?: { reason: string; error?: string; name?: string }
}

/**
 * Read one child of this session: its row, then (unless it still works) its
 * last turn's final text. Never throws: an unreadable child is `missing`.
 */
export async function cloudChildReport(api: CloudSubagentApi, childId: string): Promise<ChildReport> {
  const http: Http = {
    fetchImpl: withWorkspaceRouteFallback(api.fetchImpl ?? fetch),
    origin: apiOrigin(api.apiUrl),
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    projectId: api.projectId,
  }
  try {
    const res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    const row = res.status === 200 ? ((await res.json().catch(() => null)) as SessionRow | null) : null
    if (!row || (api.sessionId && row.parent_session_id !== api.sessionId)) return { state: 'missing', text: '' }
    if (row.status === 'failed') return { state: 'failed', text: '' }
    if (row.status === 'provisioning' || (row.status === 'running' && (row.working?.state === 'working' || row.working?.pending_delivery === true))) {
      return { state: 'working', text: '' }
    }
    const [report, lastEnd] = await Promise.all([readFinalText(http, childId), readLastTurnEnd(http, childId)])
    return { state: row.status === 'stopped' ? 'stopped' : 'settled', text: report.error ? '' : report.text, ...(lastEnd ? { lastEnd } : {}) }
  } catch (err) {
    logger.warn('[pi] cloud subagent report read failed', { childId, err: errorText(err) })
    return { state: 'missing', text: '' }
  }
}

/** Messages of a child's session log one `cloudChildToolDetails` read takes, newest last. */
const TOOL_DETAILS_MESSAGES = 40

/**
 * The `details` (part `state.metadata`) of each settled call of `tool` in a
 * child's session log, oldest first: `GET …/sessions/:id/log`, the API's
 * stored copy, which answers while the child's box is parked. The page goes
 * through `toV1`, the conversion the API's v1 reads used, so a call's details
 * are its `result.details`, else its harness's own ext. Null when the child is no child of this session or the read
 * fails. A workflow runner's final run document carries the agents' saved
 * results, which a resume hands to the next runner (`extensions/workflow.ts`).
 */
export async function cloudChildToolDetails(api: CloudSubagentApi, childId: string, tool: string): Promise<Array<Record<string, unknown>> | null> {
  const http: Http = {
    fetchImpl: withWorkspaceRouteFallback(api.fetchImpl ?? fetch),
    origin: apiOrigin(api.apiUrl),
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    projectId: api.projectId,
  }
  try {
    const row = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    const session = row.status === 200 ? ((await row.json().catch(() => null)) as SessionRow | null) : null
    if (!session || (api.sessionId && session.parent_session_id !== api.sessionId)) return null
    const res = await http.fetchImpl(sessionUrl(http, childId, `/log?limit=${TOOL_DETAILS_MESSAGES}`), { headers: http.headers })
    if (res.status !== 200) return null
    const page = (await res.json().catch(() => null)) as SessionLogPage | null
    if (!page || !Array.isArray(page.messages)) return null
    const thread = page.threads?.find((t) => t.thread_id === page.thread_id) ?? { thread_id: page.thread_id ?? childId, parent_thread_id: null }
    const v1 = toV1({ ...page.session, session_id: childId, threads: [{ ...thread, messages: page.messages }] } as unknown as SessionLog)
    const details: Array<Record<string, unknown>> = []
    for (const row of v1.rows) {
      for (const part of Array.isArray(row.parts) ? row.parts : []) {
        const call = part as { type?: unknown; tool?: unknown; state?: { status?: unknown; metadata?: unknown } } | null
        if (call?.type !== 'tool' || typeof call.tool !== 'string' || call.tool.replace(/^oc-/, '') !== tool) continue
        const metadata = call.state?.metadata
        if ((call.state?.status === 'completed' || call.state?.status === 'error') && metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
          details.push(metadata as Record<string, unknown>)
        }
      }
    }
    return details
  } catch (err) {
    logger.warn('[pi] cloud subagent tool details read failed', { childId, err: errorText(err) })
    return null
  }
}

/** The child's last turn end (`GET …/sessions/:id/turn` `last_ended`), or undefined when it cannot be read. */
async function readLastTurnEnd(http: Http, childId: string): Promise<ChildReport['lastEnd']> {
  try {
    const res = await http.fetchImpl(sessionUrl(http, childId, '/turn'), { headers: http.headers })
    if (res.status !== 200) return undefined
    const body = (await res.json().catch(() => null)) as { last_ended?: { end_reason?: string | null; error?: { name?: string | null; message?: string | null } } } | null
    const reason = body?.last_ended?.end_reason
    if (!reason) return undefined
    const error = body?.last_ended?.error?.message
    const name = body?.last_ended?.error?.name
    return { reason, ...(error ? { error } : {}), ...(name ? { name } : {}) }
  } catch {
    return undefined
  }
}

/** Best effort: `POST …/sessions/:childId/stop`. The parent box token owns the child, so it may stop it. */
async function stopChild(http: Http, childId: string): Promise<void> {
  try {
    await http.fetchImpl(sessionUrl(http, childId, '/stop'), { method: 'POST', headers: http.headers, body: '{}' })
  } catch (err) {
    logger.warn('[pi] cloud subagent stop failed', { childId, err: errorText(err) })
  }
}

/**
 * The child's final assistant report, read back from its stored session log
 * (`GET …/sessions/:childId/log`, the newest {@link READ_BACK_MESSAGES}
 * messages of its root thread).
 *
 * Only the turn this call started counts: the conversation messages after the
 * last user message (the prompt just sent). Compaction and context records are
 * not conversation: a compaction inside the turn neither ends it nor becomes
 * its report. An earlier turn's report is never returned as this turn's
 * result. If the newest assistant message of the turn failed, the result is an
 * error, even when an earlier message of the turn has text.
 */
async function readFinalText(http: Http, childId: string): Promise<{ text: string; error?: string; aborted?: true }> {
  const pointer = `The subagent ran as the Kortix child session ${childId}; its transcript is that session.`
  let tail: LogTail
  try {
    tail = await readLogTail(http, childId, READ_BACK_MESSAGES)
  } catch (err) {
    logger.warn('[pi] cloud subagent read-back failed', { childId, err: errorText(err) })
    return { text: `${pointer} Its final report could not be read back: ${errorText(err)}.` }
  }
  if (!tail.ok) return { text: `${pointer} Its final report could not be read back: the API answered ${tail.status}.` }
  const messages = tail.messages.filter((m) => m.kind === 'turn' && (m.role === 'user' || m.role === 'assistant'))
  // No user message in the window: the turn is longer than the window, so the whole window is this turn.
  const turn = messages.slice(messages.findLastIndex((m) => m.role === 'user') + 1)
  const assistants = turn.filter((m) => m.role === 'assistant')
  const last = assistants.at(-1)
  // A turn that was stopped ends `aborted` (its error says "The operation was aborted."): a stop, not a failure.
  if (last && (last.status === 'aborted' || last.finish === 'aborted')) return { text: '', aborted: true }
  if (last?.error) return { text: '', error: `the subagent's last turn failed: ${last.error.message || last.error.code}` }
  const report = [...assistants].reverse().map(reportText).find((text) => text !== '')
  if (report) return { text: report }
  return { text: `${pointer} It finished without a text report.` }
}

/**
 * A message's answer: its text blocks that are not synthetic, joined by line
 * breaks and trimmed, cut at {@link REPORT_MAX_CHARS} with a marker. A text the
 * API stored by reference (over 256 kB) arrives as its 16 KiB preview, so its
 * report always carries the marker. '' when the message has no text.
 */
function reportText(message: LogMessage): string {
  const blocks = message.blocks.flatMap((b) => (b.type === 'text' && !b.synthetic && b.text ? [b] : []))
  const text = blocks.map((b) => b.text).join('\n').trim()
  if (!text) return ''
  const stored = blocks.reduce((n, b) => n + (b.ref !== undefined ? (b.bytes ?? 0) : 0), 0)
  if (stored > 0) return `${text.slice(0, REPORT_MAX_CHARS)}…[truncated: ${Math.min(text.length, REPORT_MAX_CHARS)} chars of a stored text of ${stored} bytes]`
  return text.length <= REPORT_MAX_CHARS ? text : `${text.slice(0, REPORT_MAX_CHARS)}…[truncated: ${REPORT_MAX_CHARS} of ${text.length} chars]`
}

/** `90 s`, `3 min`. */
function durationText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>
    const data = record.data as Record<string, unknown> | undefined
    const message = data?.message ?? record.message ?? record.name
    if (typeof message === 'string') return message
    return JSON.stringify(err).slice(0, 300)
  }
  return String(err)
}
