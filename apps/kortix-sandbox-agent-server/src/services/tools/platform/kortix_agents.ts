/**
 * kortix_agents: the project's agents — list them, read one, create one,
 * change its settings, and set what it may use — and the models a project
 * agent, a hand-off or a workflow agent may run on (`models`). A My Kortix
 * platform tool (`platform.ts`): every action is one `kortix agents …` or
 * `kortix models …` command.
 */
import { adminHref, agentHref, capRows, cliJson, cliRun, diff, fail, listArg, ok, show, withJsonFile, cliArgProblem, type PlatformToolContext } from './platform'
import type { KortixCardChange } from '@kortix/api-contract/kortix-tool-card'

const TOOL = 'kortix_agents' as const
const ACTIONS = ['list', 'get', 'create', 'update', 'set_access', 'models'] as const

interface ListedAgent {
  name: string
  model?: string | null
  description?: string
  builtin?: boolean
  enabled?: boolean
}

interface AgentConfig {
  agent?: string
  builtin?: string
  editable?: boolean
  block?: Record<string, unknown> | null
}

/** The settings a before → after row names, in the order a person reads them. */
const SETTING_FIELDS = ['description', 'model', 'prompt', 'primary', 'connectors', 'secrets', 'apps', 'skills', 'tools', 'kortix_permissions', 'space', 'enabled']

/** One flat view of an agent block: `behavior.description`, `.prompt`, `.model` and `.primary` lifted to the top. */
function flat(block: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const b = block ?? {}
  const behavior = (b.behavior ?? {}) as Record<string, unknown>
  return { ...b, description: behavior.description ?? b.description, prompt: behavior.prompt ?? b.prompt, model: behavior.model ?? b.model, primary: behavior.primary === true || behavior.mode === 'primary' ? true : undefined }
}

/**
 * The keys `PUT /agents/:name/config` accepts (`AgentBlockSchema`,
 * apps/api/src/projects/routes/agent-config.ts). The GET answers more (its
 * mirror of `behavior` under its old harness name, `network_egress`), and the strict PUT
 * refuses any key it does not know.
 */
const PUT_KEYS = new Set([
  'enabled', 'tools', 'sandbox', 'space', 'connectors', 'connectors_required', 'policy_sets', 'secrets', 'skills', 'apps',
  'kortix_permissions', 'subagents', 'commands', 'extensions', 'codemode', 'repository_access', 'workspace', 'file', 'behavior',
])

async function list(context: PlatformToolContext) {
  const read = await cliJson<{ agents?: ListedAgent[] }>(['agents', 'ls', '--json'], context)
  if ('error' in read) return fail(TOOL, 'list', 'Could not list the agents', read.error, context)
  const agents = read.value.agents ?? []
  return ok(
    TOOL,
    'list',
    {
      title: agents.length === 1 ? '1 agent' : `${agents.length} agents`,
      rows: capRows(
        agents.map((agent) => ({
          title: agent.name,
          ...(agent.description ? { detail: agent.description } : {}),
          ...(agent.enabled === false ? { badge: 'off' } : agent.builtin ? { badge: 'built in' } : {}),
          // A built-in agent (My Kortix) has no agent page: the project home starts it.
          ...(agent.builtin ? {} : { href: agentHref(context.env, agent.name) }),
        })),
      ),
    },
    read.value,
  )
}

/** One entry of `kortix models ls --json` (`GET /projects/:id/model-picker`). Prices are never read. */
interface PickerModel {
  name?: string
  provider?: string
  provider_name?: string
  enabled?: boolean
  available?: boolean
  reasoning?: boolean
  attachment?: boolean
  modalities?: { input?: string[] }
  limit?: { context?: number }
  description?: string
  /** For `available: false`: `login` (a ChatGPT login) or `provider` (a provider key). */
  availability?: 'login' | 'provider'
}

interface ModelPicker {
  models?: Record<string, PickerModel>
  defaultModel?: string
  claudeSubscription?: { connected?: boolean; models?: Array<{ id: string; name?: string; description?: string; limit?: { context?: number }; efforts?: string[]; connected?: boolean; enabled?: boolean }> }
}

/** A model a spawn may name, as the model reads it. */
interface UsableModel {
  /** The exact ref an `agent` call, a workflow `agent()` or an agent setting takes. */
  id: string
  name: string
  provider?: string
  good_for: string[]
  context?: number
  default: boolean
  description?: string
}

/** Every gateway model is a `kortix/<wire id>` ref (`toWireModel` strips the prefix again). */
const KORTIX_REF = 'kortix/'
/** A name that marks a small, quick model. The catalog has no speed field. */
const FAST_NAME = /\b(flash|mini|nano|lite|haiku|fast|turbo|small|air)\b/i

/** The workspace default as the ref a spawn takes: a gateway wire id gains `kortix/`; a Claude subscription ref stays. */
function defaultRefOf(picker: ModelPicker): string | null {
  const wire = picker.defaultModel
  if (!wire) return null
  if (wire.startsWith('claude-agent/')) return wire
  return `${KORTIX_REF}${wire.replace(/^kortix\//, '')}`
}

function contextWords(tokens: number | undefined): string | null {
  if (!tokens || tokens <= 0) return null
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M context` : `${Math.round(tokens / 1000)}k context`
}

function strengths(id: string, model: { name?: string; reasoning?: boolean; attachment?: boolean; modalities?: { input?: string[] } }): string[] {
  const words: string[] = []
  if (FAST_NAME.test(`${id} ${model.name ?? ''}`.replace(/[-_./]/g, ' '))) words.push('fast')
  if (model.reasoning) words.push('reasoning')
  if (model.attachment || model.modalities?.input?.includes('image')) words.push('images')
  return words
}

/** The models this project may run: offered, and reachable for this person. Default first. */
function usableModels(picker: ModelPicker): UsableModel[] {
  const fallback = defaultRefOf(picker)
  const gateway = Object.entries(picker.models ?? {})
    .filter(([, model]) => model.enabled !== false && model.available !== false)
    .map(([wire, model]): UsableModel => {
      const id = `${KORTIX_REF}${wire}`
      return {
        id,
        name: model.name || wire,
        ...(model.provider_name || model.provider ? { provider: model.provider_name || model.provider } : {}),
        good_for: strengths(wire, model),
        ...(model.limit?.context ? { context: model.limit.context } : {}),
        default: id === fallback,
        ...(model.description ? { description: model.description } : {}),
      }
    })
  const claude = picker.claudeSubscription?.connected
    ? (picker.claudeSubscription.models ?? [])
        .filter((model) => model.connected !== false && model.enabled !== false)
        .map((model): UsableModel => ({
          id: model.id,
          name: model.name || model.id,
          provider: 'Claude subscription',
          good_for: strengths(model.id, { name: model.name, reasoning: (model.efforts?.length ?? 0) > 0 }),
          ...(model.limit?.context ? { context: model.limit.context } : {}),
          default: model.id === fallback,
          ...(model.description ? { description: model.description } : {}),
        }))
    : []
  return [...gateway, ...claude].sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name))
}

/** The most offered-but-not-runnable models `models` names; the rest are counted. */
const NOT_RUNNABLE_MAX = 60

/**
 * The workspace's offered models this person cannot run yet: `kortix models ls`
 * counts them as offered (enabled), the gateway refuses them until a provider
 * is connected for this person. Each names the step that makes it runnable.
 */
function notRunnable(picker: ModelPicker): Array<{ id: string; name: string; needs: string }> {
  return Object.entries(picker.models ?? {})
    .filter(([, model]) => model.enabled !== false && model.available === false)
    .map(([wire, model]) => ({
      id: `${KORTIX_REF}${wire}`,
      name: model.name || wire,
      needs: model.availability === 'login' ? 'a ChatGPT login (kortix providers login openai)' : `a ${model.provider_name || model.provider || wire.split('/')[0]} key (kortix providers set ${model.provider || wire.split('/')[0]})`,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function models(context: PlatformToolContext) {
  const read = await cliJson<ModelPicker>(['models', 'ls', '--json'], context)
  if ('error' in read) return fail(TOOL, 'models', 'Could not list the models', read.error, context)
  const picker = read.value
  const usable = usableModels(picker)
  const blocked = notRunnable(picker)
  // `kortix models ls` counts every model the workspace offers (enabled), runnable or not.
  const offered = Object.values(picker.models ?? {}).filter((model) => model.enabled !== false).length
  const defaultRef = defaultRefOf(picker)
  const defaultRunnable = defaultRef ? usable.some((model) => model.id === defaultRef) : false
  if (usable.length === 0) {
    return fail(TOOL, 'models', 'No models to run', { kind: 'failed', message: `This workspace offers no model you can run${offered > 0 ? ` (${offered} offered, none connected for you)` : ''}. A workspace admin connects a provider or turns a model on in Workspace settings → Models.` }, context)
  }
  const runnableWord = usable.length === 1 ? '1 model you can run' : `${usable.length} models you can run`
  return ok(
    TOOL,
    'models',
    {
      title: runnableWord,
      ...(blocked.length > 0 ? { subtitle: `${offered} offered in this workspace; ${blocked.length} need a provider connected first.` } : {}),
      rows: capRows(
        usable.map((model) => ({
          title: model.name,
          detail: [model.id, ...model.good_for, contextWords(model.context)].filter(Boolean).join(' · '),
          ...(model.default ? { badge: 'default' } : {}),
        })),
      ),
      links: [{ label: 'Models', href: adminHref(context.env, 'models') }],
    },
    {
      scope: 'models: the offered models this session can run now. offered: every model the workspace offers (the enabled set `kortix models ls` lists), runnable or not.',
      default: defaultRef,
      default_runnable: defaultRunnable,
      offered,
      runnable: usable.length,
      models: usable,
      ...(blocked.length > 0
        ? { not_runnable: blocked.slice(0, NOT_RUNNABLE_MAX), ...(blocked.length > NOT_RUNNABLE_MAX ? { not_runnable_more: blocked.length - NOT_RUNNABLE_MAX } : {}) }
        : {}),
      note:
        'Use `id` exactly as written. Omit `model` to run on the workspace default. Name a model only when the person asked for that model: never pick a stronger or more expensive one on your own. ' +
        'A model in not_runnable fails until its provider is connected: never pick one.' +
        (defaultRef && !defaultRunnable ? ' The workspace default is not runnable for this person: name a model from models.' : ''),
    },
  )
}

/** The model an agent is pinned to (`kortix agents model`), which wins over the model in its settings; null when none. */
async function pinnedModel(name: string, context: PlatformToolContext): Promise<string | null> {
  const ls = await cliJson<{ agentDefaults?: Record<string, string | null> }>(['agents', 'ls', '--json'], context)
  return 'error' in ls ? null : (ls.value.agentDefaults?.[name] ?? null)
}

/**
 * A model change on an agent with a pin: the pin wins, so move it too. Without this the card said
 * "Changed support-replies" while the agent kept running on its pinned model (Agent Evals on dev).
 */
async function repin(name: string, model: string, context: PlatformToolContext): Promise<{ change: KortixCardChange | null } | { error: Parameters<typeof fail>[3] }> {
  const pin = await pinnedModel(name, context)
  const wire = model.startsWith(KORTIX_REF) ? model.slice(KORTIX_REF.length) : model
  if (!pin || pin === wire) return { change: null }
  const set = await cliRun(['agents', 'model', name, wire], context)
  if ('error' in set) return { error: set.error }
  return { change: { field: 'model (pinned)', before: pin, after: wire } }
}

async function get(name: string, context: PlatformToolContext) {
  const read = await cliJson<AgentConfig>(['agents', 'config', name, '--json'], context)
  if ('error' in read) return fail(TOOL, 'get', `Could not read ${name}`, read.error, context)
  const pin = await pinnedModel(name, context)
  const settings: Record<string, unknown> = { ...flat(read.value.block), ...(pin ? { 'model (pinned)': pin } : {}) }
  return ok(
    TOOL,
    'get',
    {
      title: name,
      ...(typeof settings.description === 'string' ? { subtitle: settings.description } : {}),
      rows: [...SETTING_FIELDS, 'model (pinned)'].filter((field) => field !== 'description' && show(settings[field]) !== null).map((field) => ({
        title: field,
        detail: show(settings[field])!,
      })),
      ...(read.value.builtin ? {} : { links: [{ label: 'Open agent', href: agentHref(context.env, name) }] }),
    },
    read.value,
  )
}

/** The block a create or update sends: the model's fields, mapped onto the config shape. */
function blockFrom(args: Record<string, any>, base: Record<string, unknown>): Record<string, unknown> {
  const block: Record<string, unknown> = Object.fromEntries(Object.entries(base).filter(([key]) => PUT_KEYS.has(key)))
  // The description, instructions and model live in the agent's `.md` (`behavior`), not in its kortix.yaml block.
  const behavior = { ...((base.behavior ?? {}) as Record<string, unknown>) }
  if (typeof args.instructions === 'string') behavior.prompt = args.instructions
  if (typeof args.model === 'string') behavior.model = args.model
  if (typeof args.description === 'string') behavior.description = args.description
  // `primary: true` is the one visibility switch. The deprecated `mode` and `hidden` are never sent.
  if (typeof args.primary === 'boolean') behavior.primary = args.primary
  else if (behavior.mode === 'primary') behavior.primary = true
  delete behavior.mode
  delete behavior.hidden
  if (Object.keys(behavior).length > 0) block.behavior = behavior
  for (const key of ['connectors', 'secrets', 'apps', 'skills', 'tools', 'kortix_permissions', 'subagents'] as const) {
    if (args[key] === undefined) continue
    // A model writes "every" or "nothing" as a one-item list; kortix.yaml refuses `["all"]` as a skill name.
    const one = Array.isArray(args[key]) && args[key].length === 1 ? String(args[key][0]).toLowerCase() : null
    block[key] = one === 'all' || one === '*' ? 'all' : one === 'none' ? 'none' : args[key]
  }
  if (typeof args.space === 'string' && args.space !== 'none') block.space = args.space
  if (typeof args.enabled === 'boolean') block.enabled = args.enabled
  return block
}

async function save(action: 'create' | 'update', name: string, args: Record<string, any>, context: PlatformToolContext) {
  const current = await cliJson<AgentConfig>(['agents', 'config', name, '--json'], context)
  const exists = !('error' in current)
  if (action === 'create' && exists) {
    return fail(TOOL, action, `${name} already exists`, { kind: 'invalid', message: `An agent named ${name} already exists. Use action "update" to change it.` }, context)
  }
  if (action === 'update' && !exists) return fail(TOOL, action, `Could not read ${name}`, current.error, context)
  if (exists && current.value.builtin) {
    return fail(TOOL, action, `${name} is built in`, { kind: 'invalid', message: 'Kortix maintains this agent: its settings cannot be changed.' }, context)
  }
  const before = exists ? (current.value.block ?? {}) : {}
  const block = blockFrom(args, before)
  // The CLI reads the block from a file: its flag parser takes `-` for a missing value.
  const saved = await withJsonFile(block, (file) => cliJson<{ block?: Record<string, unknown> }>(['agents', 'config', name, '--file', file, '--json'], context))
  if ('error' in saved) return fail(TOOL, action, action === 'create' ? `Could not create ${name}` : `Could not change ${name}`, saved.error, context)
  const pinned = action === 'update' && typeof args.model === 'string' ? await repin(name, args.model, context) : { change: null }
  if ('error' in pinned) return fail(TOOL, action, `Could not move the model pin of ${name}`, pinned.error, context)
  const changes = [...diff(flat(before), flat(saved.value.block ?? block), SETTING_FIELDS), ...(pinned.change ? [pinned.change] : [])]
  return ok(
    TOOL,
    action,
    {
      title: action === 'create' ? `Created ${name}` : changes.length > 0 ? `Changed ${name}` : `${name} is unchanged`,
      // Omitted tools mean every tool (`"*"`): say so, or the reply names only the grants that were set.
      subtitle: action === 'create' && args.tools === undefined ? 'Saved to the workspace settings. Tools: every tool (none were listed).' : 'Saved to the workspace settings.',
      changes,
      links: [{ label: 'Open agent', href: agentHref(context.env, name) }],
    },
    saved.value,
  )
}

async function setAccess(name: string, args: Record<string, any>, context: PlatformToolContext) {
  const flags: string[] = []
  for (const key of ['connectors', 'secrets', 'apps'] as const) {
    const value = listArg(args[key])
    if (value !== null) flags.push(`--${key}=${value}`)
  }
  if (flags.length === 0) {
    return fail(TOOL, 'set_access', 'Nothing to change', { kind: 'invalid', message: 'Pass connectors, secrets or apps.' }, context)
  }
  const before = await cliJson<Record<string, unknown>>(['agents', 'scope', name, '--show', '--json'], context)
  if ('error' in before) return fail(TOOL, 'set_access', `Could not read ${name}`, before.error, context)
  const set = await cliJson<Record<string, unknown>>(['agents', 'scope', name, ...flags, '--json'], context)
  if ('error' in set) return fail(TOOL, 'set_access', `Could not change what ${name} may use`, set.error, context)
  const after = await cliJson<Record<string, unknown>>(['agents', 'scope', name, '--show', '--json'], context)
  const now = 'error' in after ? { ...set.value, secrets: set.value.secrets ?? set.value.env } : after.value
  return ok(
    TOOL,
    'set_access',
    {
      title: `Changed what ${name} may use`,
      changes: diff(before.value, now, ['connectors', 'secrets', 'apps']),
      links: [{ label: 'Open agent', href: agentHref(context.env, name) }],
    },
    now,
  )
}

export default {
  description:
    "The project's agents: each one is a colleague with one job, its own instructions and model, and a limited set of connectors, secrets and apps it may use. " +
    'Actions: `list`; `models` (the models a project agent, a hand-off or a workflow agent can run now: each `id` is the exact `model` value, with what it is good for; `offered` counts every model the workspace offers, and `not_runnable` names the offered ones that need a provider connected first); `get` (name); `create` (name, description, instructions, optional model, connectors, skills, tools; a created agent is not shown up front, and people, triggers, channels, Apps and other agents can all start it; pass `primary` = true only when the person will talk to it directly); ' +
    '`update` (name, plus only the fields to change); `set_access` (name, connectors / secrets / apps: a list, "all" or "none"). ' +
    'Before `set_access` or an `update` that gives an agent more access, show the person what changes and ask once. ' +
    'The result shows the person a card; tell them the outcome in plain words.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS], description: 'What to do.' },
      name: { type: 'string', description: 'The agent name (lowercase, hyphens), for every action except list and models.' },
      description: { type: 'string', description: 'One line: what this agent does.' },
      instructions: { type: 'string', description: "The agent's instructions: who it is, what it does, how it works." },
      model: { type: 'string', description: 'A model id exactly as `models` lists it, e.g. `kortix/<model>`; omit to follow the project default.' },
      primary: { type: 'boolean', description: "true only when the person asks for an agent they talk to directly: it shows in the sidebar and the composer's agent list. false takes it out of the sidebar. Omit it otherwise. It restricts nothing: every agent can be started by people, triggers, channels, Apps and other agents." },
      connectors: { description: 'Connector slugs it may use, "all" or "none".', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
      secrets: { description: 'Secret names it receives, "all" or "none".', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
      apps: { description: 'App slugs it may open, "all" or "none".', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
      skills: { type: 'array', items: { type: 'string' }, description: 'Skill names it may load.' },
      subagents: { type: 'array', items: { type: 'string' }, description: 'Agents it may hand work to with the `agent` tool ("the writer passes drafts to the editor" → the writer gets ["editor"]), or ["all"]. Omitted on create: none.' },
      tools: { description: 'Tools it may use. Omitted means every tool: list only the ones the job needs (["read", "web_search"]).', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }, { type: 'object' }] },
      kortix_permissions: { description: 'Kortix actions it may take, or "all".', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
      space: { type: 'string', description: 'The space it belongs to.' },
      enabled: { type: 'boolean', description: 'Turn the agent on or off.' },
    },
    required: ['action'],
  },
  async execute(args: Record<string, any>, context: PlatformToolContext) {
    const action = String(args.action ?? '')
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    if (action === 'list') return list(context)
    if (action === 'models') return models(context)
    if (!(ACTIONS as readonly string[]).includes(action)) return fail(TOOL, action, 'Unknown action', { kind: 'invalid', message: `Use one of: ${ACTIONS.join(', ')}.` }, context)
    if (!name) return fail(TOOL, action, 'Which agent?', { kind: 'invalid', message: 'Pass the agent name.' }, context)
    const badName = cliArgProblem('name', name)
    if (badName) return fail(TOOL, action, 'Which agent?', { kind: 'invalid', message: badName }, context)
    if (action === 'get') return get(name, context)
    if (action === 'set_access') return setAccess(name, args, context)
    return save(action as 'create' | 'update', name, args, context)
  },
}
