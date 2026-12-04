import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KortixToolResult } from '@kortix/api-contract/kortix-tool-card'
import { PLATFORM_TOOLS, loadTools, runTool } from '@/services/tools/host'
import { adminHref, runKortix } from '@/services/tools/platform/platform'
import { RUN_NOW_WAIT } from '@/services/tools/platform/kortix_schedules'
import { isWorkspaceSettingsSection, workspaceSettingsPath } from '@kortix/shared/workspace-settings'

/**
 * The My Kortix platform tools (services/tools/platform/kortix_*.ts) at their
 * boundary: the `kortix` process. A fake `kortix` on PATH records every argv
 * and answers from a script per test, as the real CLI answers with `--json`
 * and `KORTIX_ERROR_FORMAT=json`.
 */
let bin: string
let calls: string

/** Install a fake `kortix` whose body is a POSIX `case "$*"` table. */
function fakeKortix(cases: string) {
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
for a in "$@"; do case "$prev" in --file|--role|--connectors|--secrets|--apps) case "$a" in -*) echo '{"kortix_error":{"kind":"failed","message":"'"$prev"' requires a value"}}' >&2; exit 2 ;; esac ;; esac; prev="$a"; done
case "$*" in
${cases}
  *) echo '{"kortix_error":{"kind":"failed","message":"unexpected: '"$*"'"}}' >&2; exit 1 ;;
esac
`
  writeFileSync(join(bin, 'kortix'), script)
  chmodSync(join(bin, 'kortix'), 0o755)
}

const env = () => ({ PATH: `${bin}:/usr/bin:/bin`, KORTIX_PROJECT_ID: 'proj_1' })
RUN_NOW_WAIT.pollMs = 1

const run = async (name: string, args: Record<string, unknown>) =>
  JSON.parse(await runTool({ ...PLATFORM_TOOLS[name]!, name }, args, { sessionId: 'ses_1', agent: 'meta', directory: bin, env: env(), signal: new AbortController().signal })) as KortixToolResult
const argvs = () => readFileSync(calls, 'utf8').trim().split('\n')

const ROSTER = `'access ls --json') echo '{"can_manage":false,"members":[{"user_id":"u_sam","name":"Sam","account_role":"member","effective_project_role":"manager"},{"user_id":"u_ada","email":"ada@example.com","account_role":"owner","effective_project_role":"manager"},{"user_id":"u_me","name":"Lee","account_role":"member","effective_project_role":"member"}],"group_access":[]}' ;;`

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'platform-tools-'))
  calls = join(bin, 'calls.log')
  writeFileSync(calls, '')
})
afterEach(() => rmSync(bin, { recursive: true, force: true }))

describe('loading', () => {
  test('a project without a tools key never gets the platform tools; the My Kortix config names them', async () => {
    const plain = (await loadTools(null, undefined)).tools.map((tool) => tool.name)
    expect(plain.some((name) => name.startsWith('kortix_'))).toBe(false)
    const named = (await loadTools(null, { kortix_tools: ['kortix_agents', 'kortix_usage'] })).tools.map((tool) => tool.name)
    expect(named).toContain('kortix_agents')
    expect(named).toContain('kortix_usage')
    expect(named).not.toContain('kortix_people')
    expect(Object.keys(PLATFORM_TOOLS)).toContain('kortix_change_requests')
  })
})

describe('kortix_agents', () => {
  test('list: one row per agent, with its description and its page', async () => {
    fakeKortix(`'agents ls --json') echo '{"agents":[{"name":"researcher","model":"kimi","description":"Digs into a topic"},{"name":"mykortix","builtin":true}]}' ;;`)
    const result = await run('kortix_agents', { action: 'list' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('2 agents')
    expect(result.card.rows?.[0]).toEqual({ title: 'researcher', detail: 'Digs into a topic', href: '/workspaces/proj_1/admin/agents/researcher' })
    expect(result.card.rows?.[1]?.badge).toBe('built in')
    // My Kortix has no agent page (the project home starts it): its row links nowhere.
    expect(result.card.rows?.[1]?.href).toBeUndefined()
  })

  test('create: sends the whole block in a file (the CLI refuses `--file -`) and shows every new setting', async () => {
    fakeKortix(`'agents config writer --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent writer"}}' >&2; exit 1 ;;
  'agents config writer --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'stdin.json'))}; echo '{"ok":true,"agent":"writer","block":{"description":"Writes posts","behavior":{"prompt":"You write."},"connectors":["gmail"]}}' ;;`.replaceAll('$BIN', bin))
    const result = await run('kortix_agents', { action: 'create', name: 'writer', description: 'Writes posts', instructions: 'You write.', connectors: ['gmail'] })
    expect(result.card.title).toBe('Created writer')
    // The PUT schema has no top-level `description`: it lives in `behavior` with the prompt.
    // A created agent carries no `primary`, `mode` or `hidden`: it is not shown up front, and anything can start it.
    expect(JSON.parse(readFileSync(join(bin, 'stdin.json'), 'utf8'))).toEqual({ behavior: { prompt: 'You write.', description: 'Writes posts' }, connectors: ['gmail'] })
    expect(result.card.changes).toContainEqual({ field: 'connectors', before: null, after: 'gmail' })
    expect((result.card.changes ?? []).some((change) => change.field === 'primary' || change.field === 'mode')).toBe(false)
  })

  test('create: omitted tools mean every tool, and the card says so; listed tools do not', async () => {
    fakeKortix(`'agents config digest --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent digest"}}' >&2; exit 1 ;;
  'agents config digest --file '*' --json') echo '{"ok":true,"agent":"digest","block":{"connectors":["notion"]}}' ;;
  'agents config reader --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent reader"}}' >&2; exit 1 ;;
  'agents config reader --file '*' --json') echo '{"ok":true,"agent":"reader","block":{"tools":["read"]}}' ;;`)
    const open = await run('kortix_agents', { action: 'create', name: 'digest', description: 'Ticket digest', connectors: ['notion'] })
    expect(open.card.subtitle).toBe('Saved to the workspace settings. Tools: every tool (none were listed).')
    const listed = await run('kortix_agents', { action: 'create', name: 'reader', description: 'Reads', tools: ['read'] })
    expect(listed.card.subtitle).toBe('Saved to the workspace settings.')
  })

  test.each([true, false] as const)('create: primary %s is written as given', async (primary) => {
    fakeKortix(`'agents config explicit-writer --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent explicit-writer"}}' >&2; exit 1 ;;
  'agents config explicit-writer --file '*' --json') cp "$5" ${JSON.stringify(join(bin, 'explicit.json'))}; echo '{"ok":true,"agent":"explicit-writer","block":{}}' ;;`)
    const result = await run('kortix_agents', { action: 'create', name: 'explicit-writer', description: 'Explicit role', primary })
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(join(bin, 'explicit.json'), 'utf8'))).toEqual({
      behavior: { description: 'Explicit role', primary },
    })
  })

  test('update: making an old hidden subagent primary drops `mode` and `hidden` and keeps its instructions', async () => {
    fakeKortix(`'agents config support-replies --json') echo '{"block":{"behavior":{"prompt":"Never send anything.","mode":"subagent","hidden":true}}}' ;;
  'agents config support-replies --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'promote.json'))}; echo '{"ok":true,"agent":"support-replies","block":{}}' ;;`.replaceAll('$BIN', bin))
    expect((await run('kortix_agents', { action: 'update', name: 'support-replies', primary: true, model: 'kortix/glm-5.3-flash' })).ok).toBe(true)
    expect(JSON.parse(readFileSync(join(bin, 'promote.json'), 'utf8'))).toEqual({ behavior: { prompt: 'Never send anything.', primary: true, model: 'kortix/glm-5.3-flash' } })
  })

  // Agent Evals on dev: the card said "Changed support-replies" while its pin kept it on DeepSeek.
  test('update: a model change moves the agent\'s pin too, and get shows the pin', async () => {
    fakeKortix(`'agents config support-replies --json') echo '{"block":{"behavior":{"prompt":"Draft replies."}}}' ;;
  'agents config support-replies --file '*' --json') echo '{"ok":true,"agent":"support-replies","block":{"behavior":{"prompt":"Draft replies.","model":"kortix/glm-5.3-flash"}}}' ;;
  'agents ls --json') echo '{"agentDefaults":{"support-replies":"deepseek-v4.1-flash"},"agents":[]}' ;;
  'agents model support-replies glm-5.3-flash') echo 'pinned' ;;`)
    const result = await run('kortix_agents', { action: 'update', name: 'support-replies', model: 'kortix/glm-5.3-flash' })
    expect(result.ok).toBe(true)
    expect(result.card.changes).toContainEqual({ field: 'model (pinned)', before: 'deepseek-v4.1-flash', after: 'glm-5.3-flash' })
    expect(argvs()).toContain('agents model support-replies glm-5.3-flash')
    const got = await run('kortix_agents', { action: 'get', name: 'support-replies' })
    expect(got.card.rows).toContainEqual({ title: 'model (pinned)', detail: 'deepseek-v4.1-flash' })
  })

  test('update: an agent with no pin gets no pin call', async () => {
    fakeKortix(`'agents config writer --json') echo '{"block":{"behavior":{"prompt":"Write."}}}' ;;
  'agents config writer --file '*' --json') echo '{"ok":true,"agent":"writer","block":{"behavior":{"prompt":"Write.","model":"kortix/glm-5.3-flash"}}}' ;;
  'agents ls --json') echo '{"agentDefaults":{},"agents":[]}' ;;`)
    expect((await run('kortix_agents', { action: 'update', name: 'writer', model: 'kortix/glm-5.3-flash' })).ok).toBe(true)
    expect(argvs().some((a) => a.startsWith('agents model'))).toBe(false)
  })

  test('create: the person asked for a primary agent — primary: true, no mode, nothing hidden', async () => {
    fakeKortix(`'agents config primary-writer --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent primary-writer"}}' >&2; exit 1 ;;
  'agents config primary-writer --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'primary.json'))}; echo '{"ok":true,"agent":"primary-writer","block":{}}' ;;`.replaceAll('$BIN', bin))
    const result = await run('kortix_agents', { action: 'create', name: 'primary-writer', description: 'Writes posts', primary: true })
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(join(bin, 'primary.json'), 'utf8'))).toEqual({ behavior: { description: 'Writes posts', primary: true } })
  })

  test('update: an agent with the deprecated `mode: primary` stays primary, written as `primary: true`', async () => {
    fakeKortix(`'agents config writer --json') echo '{"block":{"behavior":{"prompt":"Old.","mode":"primary"}}}' ;;
  'agents config writer --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'updated.json'))}; echo '{"ok":true,"agent":"writer","block":{"behavior":{"prompt":"New.","mode":"primary"}}}' ;;`.replaceAll('$BIN', bin))
    const result = await run('kortix_agents', { action: 'update', name: 'writer', instructions: 'New.' })
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(join(bin, 'updated.json'), 'utf8'))).toEqual({ behavior: { prompt: 'New.', primary: true } })
  })

  test('update sends back only the keys the PUT accepts, and shows what changed', async () => {
    fakeKortix(`'agents config writer --json') echo '{"block":{"file":"agents/writer.md","tools":"all","network_egress":{"version":1},"behavior":{"prompt":"Old.","description":"Writes posts"},"opencode":{"prompt":"Old.","description":"Writes posts"}}}' ;;
  'agents config writer --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'sent.json'))}; echo '{"ok":true,"agent":"writer","block":{"file":"agents/writer.md","tools":"all","behavior":{"prompt":"New.","description":"Writes posts"}}}' ;;`.replaceAll('$BIN', bin))
    const result = await run('kortix_agents', { action: 'update', name: 'writer', instructions: 'New.' })
    expect(JSON.parse(readFileSync(join(bin, 'sent.json'), 'utf8'))).toEqual({ file: 'agents/writer.md', tools: 'all', behavior: { prompt: 'New.', description: 'Writes posts' } })
    expect(result.card.changes).toEqual([{ field: 'prompt', before: 'Old.', after: 'New.' }])
  })

  test('models: each model the project may run, with the exact ref a spawn takes and what it is good for; never a price', async () => {
    fakeKortix(`'models ls --json') echo '{"models":{"deepseek-v4.1-flash":{"name":"DeepSeek V4.1 Flash","provider":"kortix","enabled":true,"reasoning":false,"limit":{"context":1000000},"cost":{"input":0.1,"output":0.4},"free":true},"openai/gpt-6":{"name":"GPT-6","provider":"openai","provider_name":"OpenAI","enabled":true,"reasoning":true,"attachment":true,"limit":{"context":400000},"cost":{"input":5,"output":20}},"kimi-k3":{"name":"Kimi K3","provider":"kortix","enabled":false},"anthropic/claude-x":{"name":"Claude X","provider":"anthropic","enabled":true,"available":false}},"catalog":{"glm-6":{"availability":"plan"}},"defaultModel":"deepseek-v4.1-flash","platformFeePercent":10,"claudeSubscription":{"providerId":"claude-agent","name":"Claude","connected":true,"models":[{"id":"claude-agent/claude-opus","name":"Claude Opus","description":"Deep work","limit":{"context":200000,"output":32000},"efforts":["low","high"],"requires":"claude_subscription","connected":true}]}}' ;;`)
    const result = await run('kortix_agents', { action: 'models' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('3 models you can run')
    expect(result.card.subtitle).toBe('3 offered in this workspace; 1 need a provider connected first.')
    // The default first; a model the project turned off, or one this person cannot reach, is left out.
    expect(result.card.rows).toEqual([
      { title: 'DeepSeek V4.1 Flash', detail: 'kortix/deepseek-v4.1-flash · fast · 1M context', badge: 'default' },
      { title: 'Claude Opus', detail: 'claude-agent/claude-opus · reasoning · 200k context' },
      { title: 'GPT-6', detail: 'kortix/openai/gpt-6 · reasoning · images · 400k context' },
    ])
    expect(result.data).toMatchObject({
      default: 'kortix/deepseek-v4.1-flash',
      default_runnable: true,
      // offered is the enabled set `kortix models ls` counts: the one off model is out, the unreachable one is in.
      offered: 3,
      runnable: 3,
      not_runnable: [{ id: 'kortix/anthropic/claude-x', name: 'Claude X', needs: 'a anthropic key (kortix providers set anthropic)' }],
      models: [
        { id: 'kortix/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', good_for: ['fast'], context: 1000000, default: true },
        { id: 'claude-agent/claude-opus', provider: 'Claude subscription', good_for: ['reasoning'] },
        { id: 'kortix/openai/gpt-6', provider: 'OpenAI', good_for: ['reasoning', 'images'], default: false },
      ],
    })
    // No price, cost, fee or "free" reaches the model or the card.
    expect(JSON.stringify(result)).not.toMatch(/cost|price|fee|free|\$/i)
    expect(argvs()).toEqual(['models ls --json'])
  })

  test('models: an offered default this person cannot run is still named, with default_runnable false', async () => {
    fakeKortix(`'models ls --json') echo '{"models":{"codex/gpt-x":{"name":"GPT X","provider":"codex","enabled":true,"available":false,"availability":"login"},"kimi-k3":{"name":"Kimi K3","provider":"kortix","enabled":true},"glm-6":{"name":"GLM 6","provider":"kortix","enabled":false}},"defaultModel":"codex/gpt-x"}' ;;`)
    const result = await run('kortix_agents', { action: 'models' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('1 model you can run')
    expect(result.data).toMatchObject({
      default: 'kortix/codex/gpt-x',
      default_runnable: false,
      offered: 2,
      runnable: 1,
      models: [{ id: 'kortix/kimi-k3', default: false }],
      not_runnable: [{ id: 'kortix/codex/gpt-x', needs: 'a ChatGPT login (kortix providers login openai)' }],
    })
    // A model the workspace turned off appears nowhere.
    expect(JSON.stringify(result)).not.toContain('glm-6')
    expect((result.data as { note: string }).note).toContain('The workspace default is not runnable for this person')
  })

  test('a refusal names who can grant it, read from the project members', async () => {
    fakeKortix(`'agents config writer --json') echo '{"block":{"description":"x"}}' ;;
  'agents config writer --file '*' --json') echo '{"kortix_error":{"kind":"denied","status":403,"code":"forbidden","action":"project.agent.update"}}' >&2; echo '{"kortix_error":{"kind":"failed","status":403,"message":"Forbidden"}}' >&2; exit 1 ;;
  ${ROSTER}`)
    const result = await run('kortix_agents', { action: 'update', name: 'writer', description: 'y' })
    expect(result.ok).toBe(false)
    expect(result.card.status).toBe('denied')
    expect(result.error?.kind).toBe('denied')
    expect(result.error?.message).toContain('project.agent.update')
    expect(result.error?.grantors).toEqual([
      { name: 'Sam', role: 'manager' },
      { name: 'ada@example.com', role: 'owner' },
    ])
    expect(result.card.subtitle).toBe('Sam, ada@example.com can grant it.')
  })
})

describe('kortix_connectors', () => {
  // QualiLoop on dev, 59 calls: `connectors ls --json` prints `connectors`, the tool read `profiles`,
  // so every card said "0 connectors" and My Kortix told the person nothing was connected.
  test('list: one row per connector the CLI prints, with its state in words', async () => {
    fakeKortix(`'connectors ls --json') echo '{"connectors":[{"state":"needs_account","state_reason":"no account connected","slug":"gmail","name":"Gmail","provider":"mcp","status":"needs_auth","accounts":[]},{"state":"connected","slug":"notion","name":"Notion","provider":"mcp","status":"active","accounts":[{"id":"acc_1"}]},{"state":"error","state_reason":"its tools could not be loaded","slug":"crm","name":"CRM","provider":"openapi","status":"active","accounts":[{"id":"acc_2"}]}]}' ;;`)
    const result = await run('kortix_connectors', { action: 'list' })
    expect(result.card.title).toBe('3 connectors')
    expect(result.card.rows).toEqual([
      { title: 'Gmail', detail: 'gmail', badge: 'not signed in' },
      { title: 'Notion', detail: 'notion', badge: 'connected' },
      { title: 'CRM', detail: 'crm', badge: 'error: its tools could not be loaded' },
    ])
  })

  // QualiLoop on dev: connect before add answered "not a supported connect connector" (17 calls).
  test('connect on a connector the workspace has not added says to add it first', async () => {
    fakeKortix(`'connectors connect gmail --owner me --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"not a supported connect connector"}}' >&2; exit 1 ;;`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'gmail' })
    expect(result.card.title).toBe('gmail is not added yet')
    expect(result.error?.message).toContain('Add it first')
  })

  // secret-request on three models (2026-11-28): the models ran `kortix secrets request` in the shell and
  // copied its ~600-character link by hand. Kimi cut it short (a dead link); GLM left it out of the reply.
  test('secret: the save link is the card action, from the CLI, never copied by the model', async () => {
    fakeKortix(`'secrets request ACME_API_KEY --json') echo '{"url":"https://kortix.example.test/secret-intake/ksl_abc","names":["ACME_API_KEY"],"scope":"runtime","expires_at":"2026-12-05T10:00:00.000Z","withheld":[]}' ;;`)
    const result = await run('kortix_connectors', { action: 'secret', names: ['acme_api_key'] })
    expect(result.card.status).toBe('needs_you')
    expect(result.card.title).toBe('Save ACME_API_KEY')
    expect(result.card.links).toEqual([{ label: 'Save the key', href: 'https://kortix.example.test/secret-intake/ksl_abc' }])
    expect(result.card.subtitle).toContain('never in chat')
    expect(argvs()).toEqual(['secrets ls --json', 'secrets request ACME_API_KEY --json'])
  })

  // Agent Evals on dev: a schedule could not see a key saved for the person alone, and a new link was minted to save it again.
  test('secret: a key already saved returns who it reaches instead of a new link, unless replace is set', async () => {
    const ls = '{"secrets":[{"identifier":"REPORTS_API_KEY","name":"REPORTS_API_KEY","configured":true,"shared_with":["owner@example.test"],"reaches_scheduled_runs":false},{"identifier":"MAPS_KEY","name":"MAPS_KEY","configured":true,"shared_with":[],"reaches_scheduled_runs":true}]}'
    fakeKortix(`'secrets ls --json') echo '${ls}' ;;
  'secrets request REPORTS_API_KEY --json') echo '{"url":"https://kortix.example.test/secret-intake/ksl_r","names":["REPORTS_API_KEY"],"expires_at":"2026-12-05T10:00:00.000Z","withheld":[]}' ;;`)
    const held = await run('kortix_connectors', { action: 'secret', names: ['REPORTS_API_KEY'] })
    expect(held.ok).toBe(true)
    expect(held.card.title).toBe('REPORTS_API_KEY is already saved')
    expect(held.card.subtitle).toContain('shared only with owner@example.test: a schedule or an automation never receives it')
    expect(held.card.subtitle).toContain('--user <each person it has> --agent <agent>')
    expect((held.data as { minted: boolean }).minted).toBe(false)
    const usable = await run('kortix_connectors', { action: 'secret', names: ['MAPS_KEY'] })
    expect(usable.card.subtitle).toBe('MAPS_KEY is saved: no link is needed. To replace the value, call secret again with replace: true.')
    expect(argvs().filter((a) => a.startsWith('secrets request'))).toEqual([])
    const replaced = await run('kortix_connectors', { action: 'secret', names: ['REPORTS_API_KEY'], replace: true })
    expect(replaced.card.title).toBe('Save REPORTS_API_KEY')
    expect(argvs()).toContain('secrets request REPORTS_API_KEY --json')
  })

  test('secret: a key only a connector spends is minted with --scope connector, and a withheld name is said', async () => {
    fakeKortix(`'secrets request STRIPE_KEY --scope connector --json') echo '{"url":"https://kortix.example.test/secret-intake/ksl_x","names":["STRIPE_KEY"],"scope":"connector","expires_at":"2026-12-05T10:00:00.000Z","withheld":[{"name":"STRIPE_KEY"}]}' ;;`)
    const result = await run('kortix_connectors', { action: 'secret', names: 'STRIPE_KEY', for_connector: true })
    expect(result.card.links?.[0]?.href).toBe('https://kortix.example.test/secret-intake/ksl_x')
    expect(result.card.subtitle).toContain('This session will not receive STRIPE_KEY')
  })

  test('secret without a name asks which key', async () => {
    fakeKortix('')
    const result = await run('kortix_connectors', { action: 'secret' })
    expect(result.error?.message).toContain('Pass names')
    expect(argvs().filter(Boolean)).toEqual([])
  })

  test('connect: the sign-in link is the card action and the person must act', async () => {
    fakeKortix(`'connectors connect gmail --owner me --json') echo '{"provider":"composio","slug":"gmail","url":"https://auth.example.com/connect?x=1","connected":false}' ;;`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'gmail' })
    expect(result.card.status).toBe('needs_you')
    expect(result.card.links).toEqual([{ label: 'Sign in', href: 'https://auth.example.com/connect?x=1' }])
  })

  // A connector declared `auth: api_key` minted an OAuth authorize URL its server refused (2026-11-25).
  test('connect on a key-based connector asks for the key with a secret link, never a sign-in', async () => {
    fakeKortix(`'connectors connect acme --owner me --json') echo '{"provider":"mcp","slug":"acme","url":null,"connected":false,"needs_credential":true,"auth_type":"api_key","next":["kortix secrets request ACME_API_KEY --scope connector","kortix connectors secret acme ACME_API_KEY"]}' ;;`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'acme' })
    expect(result.card.title).toBe('acme takes a key, not a sign-in')
    expect(result.card.status).toBe('needs_you')
    expect(result.card.subtitle).toContain('names: ["ACME_API_KEY"], for_connector: true')
    expect(result.card.subtitle).toContain('kortix connectors secret acme ACME_API_KEY')
    expect(result.card.links?.some((link) => link.label === 'Sign in')).toBe(false)
  })

  test('connect that answers with no link and no connection is not reported ready', async () => {
    fakeKortix(`'connectors connect acme --owner me --json') echo '{"provider":"mcp","slug":"acme","url":null,"connected":false,"is_no_auth":false}' ;;`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'acme' })
    expect(result.ok).toBe(false)
    expect(result.card.title).toBe('No sign-in link for acme')
  })

  // An e2e run on dev: "watch my Gmail" posted a private card, then a shared
  // one, because a trigger runs only on the workspace's shared sign-in.
  test('connect for a trigger mints ONE shared sign-in, never a private one first', async () => {
    fakeKortix(`'connectors connect gmail --owner project --json') echo '{"provider":"composio","slug":"gmail","url":"https://auth.example.com/connect?shared=1","connected":false}' ;;`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'gmail', for_trigger: true })
    expect(result.card.subtitle).toBe('Everyone in the workspace will use this sign-in, so triggers can run on it.')
    expect(result.card.links).toEqual([{ label: 'Sign in', href: 'https://auth.example.com/connect?shared=1' }])
    expect(argvs()).toEqual(['connectors connect gmail --owner project --json'])
  })

  test('connect for a trigger that the person may not share is refused, with no private card', async () => {
    fakeKortix(`'connectors connect gmail --owner project --json') echo '{"kortix_error":{"kind":"denied","message":"forbidden","status":403}}' >&2; exit 1 ;;
  ${ROSTER}`)
    const result = await run('kortix_connectors', { action: 'connect', slug: 'gmail', for_trigger: true })
    expect(result.card.status).toBe('denied')
    expect(argvs().filter((line) => line.startsWith('connectors connect'))).toEqual(['connectors connect gmail --owner project --json'])
  })
})

describe('kortix_schedules', () => {
  test('create without an agent is a reminder to this session; with one, each run starts its session', async () => {
    // Each schedule value is one --flag=value word, so it can never read as an option (CWE-88).
    fakeKortix(`'triggers add Check the report --runtime --in=2h --json') echo '{"id":"trigger.abc123abc123","origin":"runtime","state":"active"}' ;;
  'triggers add Send the summary --runtime --cron=0 9 * * 1 --timezone=Europe/Berlin --agent=researcher --json') echo '{"id":"trigger.def456def456","origin":"runtime","state":"active"}' ;;
  'triggers pause trigger.def456def456') echo 'Paused trigger.def456def456 (paused)' ;;`)
    const reminder = await run('kortix_schedules', { action: 'create', prompt: 'Check the report', in: '2h' })
    expect(reminder.card.title).toBe('Reminder set: in 2h')
    expect(reminder.data).toMatchObject({ id: 'trigger.abc123abc123', agent: null })
    const weekly = await run('kortix_schedules', { action: 'create', prompt: 'Send the summary', cron: '0 9 * * 1', timezone: 'Europe/Berlin', agent: 'researcher' })
    // An agent's schedule is saved paused until it is tested; a reminder to this session stays live.
    expect(weekly.data).toMatchObject({ id: 'trigger.def456def456', agent: 'researcher', state: 'paused' })
    expect(weekly.card.title).toBe('Saved paused: researcher, cron 0 9 * * 1')
    expect(weekly.card.rows).toEqual([{ title: 'Not running yet', detail: 'Test it with run_now, then resume it to put it live' }])
    expect(argvs()).toEqual([
      'triggers add Check the report --runtime --in=2h --json',
      'triggers add Send the summary --runtime --cron=0 9 * * 1 --timezone=Europe/Berlin --agent=researcher --json',
      'triggers pause trigger.def456def456',
    ])
  })

  test('a schedule set while triggers are paused: data names the row and the state; the card adds no notice (the client alert is the one)', async () => {
    const scheduling = '{"paused":true,"account_paused":true,"project_paused":false,"exempt":false,"can_resume_account":false,"can_resume_project":false,"can_exempt":false}'
    fakeKortix(`'loop Check the deploy --in=30m --json') echo '{"id":"reminder.aaaaaaaaaaaa","session_id":"ses_1","prompt":"Check the deploy","state":"active","next_fire_at":"2026-10-31T15:00:00.000Z","scheduling":${scheduling}}' ;;
  'triggers add Check the report --runtime --in=2h --json') echo '{"id":"trigger.abc123abc123","origin":"runtime","state":"active","target":{"kind":"session","session_id":"ses_1"},"scheduling":${scheduling}}' ;;
  'triggers add Ping --runtime --in=2h --json') echo '{"id":"trigger.bbbbbbbbbbbb","origin":"runtime","state":"active","scheduling":{"paused":false,"account_paused":true,"project_paused":false,"exempt":true,"can_resume_account":false,"can_resume_project":false,"can_exempt":false}}' ;;`)
    const loop = await run('kortix_schedules', { action: 'follow_up', text: 'Check the deploy', in: '30m' })
    expect(loop.card.status).toBe('done')
    expect(loop.card.rows?.map((row) => row.title)).toEqual(['Next check'])
    expect(loop.data).toMatchObject({
      id: 'reminder.aaaaaaaaaaaa',
      scheduling: { paused: true, account_paused: true },
      trigger_ref: { kind: 'reminder', id: 'reminder.aaaaaaaaaaaa', session_id: 'ses_1' },
    })
    expect((loop.data as { scheduling_note?: string }).scheduling_note).toContain('do not say it will fire')

    const reminder = await run('kortix_schedules', { action: 'create', prompt: 'Check the report', in: '2h' })
    expect(reminder.card.status).toBe('done')
    expect(reminder.data).toMatchObject({ trigger_ref: { kind: 'runtime', id: 'trigger.abc123abc123', session_id: 'ses_1' } })

    // An exempt row fires through the pause: no note, but the state is still reported (paused false).
    const exempt = await run('kortix_schedules', { action: 'create', prompt: 'Ping', in: '2h' })
    expect(exempt.card.status).toBe('done')
    expect(exempt.data).toMatchObject({ scheduling: { paused: false, exempt: true }, trigger_ref: { kind: 'runtime', id: 'trigger.bbbbbbbbbbbb' } })
    expect(exempt.data).not.toHaveProperty('scheduling_note')
  })

  test('scheduling is always reported for an armed row; an agent schedule saved paused reports paused false and asks nothing', async () => {
    const paused = '{"paused":true,"account_paused":false,"project_paused":true,"exempt":false,"can_resume_account":false,"can_resume_project":false,"can_exempt":false}'
    fakeKortix(`'loop Look again --every=1h --json') echo '{"id":"reminder.cccccccccccc","session_id":"ses_1","state":"active","scheduling":{"paused":false,"account_paused":false,"project_paused":false,"exempt":false,"can_resume_account":false,"can_resume_project":false,"can_exempt":false}}' ;;
  'triggers add Weekly digest --runtime --every=7d --agent=researcher --json') echo '{"id":"trigger.dddddddddddd","origin":"runtime","state":"active","scheduling":${paused}}' ;;
  'triggers pause trigger.dddddddddddd') echo 'Paused trigger.dddddddddddd (paused)' ;;
  'loop Old server --in=1h --json') echo '{"id":"reminder.eeeeeeeeeeee","session_id":"ses_1","state":"active"}' ;;`)
    const running = await run('kortix_schedules', { action: 'follow_up', text: 'Look again', every: '1h' })
    expect(running.card.status).toBe('done')
    expect(running.data).toMatchObject({ scheduling: { paused: false }, trigger_ref: { kind: 'reminder', id: 'reminder.cccccccccccc', session_id: 'ses_1' } })

    // Disabled until tested: "Run just this one" would not make it fire, so no card.
    const saved = await run('kortix_schedules', { action: 'create', prompt: 'Weekly digest', every: '7d', agent: 'researcher' })
    expect(saved.card.status).toBe('done')
    expect(saved.data).toMatchObject({ state: 'paused', scheduling: { paused: false, project_paused: true }, trigger_ref: { id: 'trigger.dddddddddddd' } })
    expect(saved.data).not.toHaveProperty('scheduling_note')

    // An API that reports no state: no scheduling; a client decides from the live state.
    const old = await run('kortix_schedules', { action: 'follow_up', text: 'Old server', in: '1h' })
    expect(old.data).not.toHaveProperty('scheduling')
    expect(old.data).not.toHaveProperty('trigger_ref')
  })

  test('resume of a runtime row while triggers are paused: data names the row and the state; the card adds no notice', async () => {
    const paused = '{"paused":true,"account_paused":false,"project_paused":true,"exempt":false,"can_resume_account":false,"can_resume_project":true,"can_exempt":true}'
    fakeKortix(`'loops resume reminder.aaaaaaaaaaaa --json') echo '{"id":"reminder.aaaaaaaaaaaa","session_id":"ses_1","state":"active","scheduling":${paused}}' ;;
  'triggers resume trigger.bbbbbbbbbbbb --json') echo '{"id":"trigger.bbbbbbbbbbbb","origin":"runtime","state":"active","scheduling":{"paused":false,"account_paused":false,"project_paused":false,"exempt":false,"can_resume_account":false,"can_resume_project":true,"can_exempt":false}}' ;;
  'triggers resume weekly-digest --apply') echo 'Enabled' ;;`)
    const loop = await run('kortix_schedules', { action: 'resume', id: 'reminder.aaaaaaaaaaaa' })
    expect(loop.card.status).toBe('done')
    expect(loop.card.rows ?? []).toEqual([])
    expect(loop.data).toMatchObject({
      id: 'reminder.aaaaaaaaaaaa',
      scheduling: { paused: true, project_paused: true },
      trigger_ref: { kind: 'reminder', id: 'reminder.aaaaaaaaaaaa', session_id: 'ses_1' },
    })
    expect((loop.data as { scheduling_note?: string }).scheduling_note).toContain('do not say it will fire')

    // Nothing paused: the state is reported, no card asks anything.
    const live = await run('kortix_schedules', { action: 'resume', id: 'trigger.bbbbbbbbbbbb', force: true })
    expect(live.card.status).toBe('done')
    expect(live.data).toMatchObject({ scheduling: { paused: false }, trigger_ref: { kind: 'runtime', id: 'trigger.bbbbbbbbbbbb' } })
    expect(live.data).not.toHaveProperty('scheduling_note')

    // A kortix.yaml trigger has no runtime row: no --json, no state.
    const declared = await run('kortix_schedules', { action: 'resume', id: 'weekly-digest', force: true })
    expect(declared.data).toEqual({ id: 'weekly-digest' })
  })

  test('an option-shaped id never reaches the CLI, so pause cannot fall through to the project-wide switch (CWE-88)', async () => {
    fakeKortix(`'triggers pause') echo 'paused every trigger' ;;`)
    for (const id of ['--project', '-h', 'a b']) {
      const result = await run('kortix_schedules', { action: 'pause', id })
      expect(result.error?.kind).toBe('invalid')
    }
    const prompt = await run('kortix_schedules', { action: 'create', prompt: '--help', in: '2h' })
    expect(prompt.error?.message).toContain('cannot start with "-"')
    expect((await run('kortix_sessions', { action: 'stop', session_id: '--all' })).error?.kind).toBe('invalid')
    expect((await run('kortix_agents', { action: 'get', name: '--file' })).error?.kind).toBe('invalid')
    expect((await run('kortix_connectors', { action: 'find', query: '--limit' })).error?.kind).toBe('invalid')
    expect((await run('kortix_people', { action: 'invite', email: '--role' })).error?.kind).toBe('invalid')
    expect(readFileSync(calls, 'utf8')).toBe('')
  })

  test('an id that is not exactly a runtime id or a schedule slug never reaches the CLI, so it cannot walk the request path to another endpoint (CWE-22)', async () => {
    fakeKortix(`'loops rm reminder.aaaaaaaaaaaa') echo 'Removed' ;;
  'triggers run automation.bbbbbbbbbbbb') echo 'Ran' ;;
  'triggers rm automation.bbbbbbbbbbbb') echo 'Removed' ;;`)
    const traversal = [
      'reminder./../../../../secrets/STRIPE_KEY',
      'reminder.aaaaaaaaaaaa/../../secrets/STRIPE_KEY',
      'reminder.aaaaaaaaaaaa/run',
      'reminder.aaaaaaaaaaaa?x=1',
      'reminder.aaaaaaaaaaaa%2F..',
      'reminder.AAAAAAAAAAAA',
      'reminder.aaaaaaaaaaa',
      'reminder.aaaaaaaaaaaaa',
      'trigger./../../other-project',
      'trigger.cccccccccccc/..',
      '..',
      '.',
      'weekly/../digest',
      'Weekly-Digest',
      'proj:secret',
      'a@b',
      '-x',
    ]
    for (const action of ['remove', 'pause', 'resume', 'run_now', 'delete']) {
      for (const id of traversal) {
        const result = await run('kortix_schedules', { action, id })
        expect(result.ok).toBe(false)
        expect(result.error?.kind).toBe('invalid')
        expect(result.error?.message).toContain('reminder.<12 hex>, trigger.<12 hex>, or a schedule slug')
      }
    }
    expect(readFileSync(calls, 'utf8')).toBe('')
    // The shapes the API issues still pass; a legacy runtime id is a runtime trigger, never a kortix.yaml slug (no --apply).
    expect((await run('kortix_schedules', { action: 'remove', id: 'reminder.aaaaaaaaaaaa' })).ok).toBe(true)
    expect((await run('kortix_schedules', { action: 'run_now', id: 'automation.bbbbbbbbbbbb' })).ok).toBe(true)
    expect((await run('kortix_schedules', { action: 'remove', id: 'automation.bbbbbbbbbbbb' })).ok).toBe(true)
    expect(argvs()).toEqual(['loops rm reminder.aaaaaaaaaaaa', 'triggers run automation.bbbbbbbbbbbb', 'triggers runs automation.bbbbbbbbbbbb --limit=5 --json', 'triggers rm automation.bbbbbbbbbbbb'])
  })

  test('read: the latest answer is the newest text block of the root thread (kortix.session/2)', async () => {
    const log = {
      schema: 'kortix.session/2',
      source: 'log',
      session_id: 'ses_2',
      threads: [
        {
          thread_id: 'root',
          messages: [
            { role: 'user', blocks: [{ type: 'text', text: 'how is intake doing?' }] },
            { role: 'assistant', blocks: [{ type: 'reasoning', text: 'thinking about it' }, { type: 'text', text: 'Intake ran 4 passes.' }] },
            { role: 'assistant', blocks: [{ type: 'reasoning', text: 'checking' }, { type: 'tool_call', name: 'bash', result: { content: [{ type: 'text', text: 'tool output' }] } }] },
            { role: 'assistant', blocks: [{ type: 'text', text: 'Intake is healthy.' }] },
            { role: 'assistant', blocks: [{ type: 'tool_call', name: 'bash', result: { content: [{ type: 'text', text: 'later tool output' }] } }] },
          ],
        },
        { thread_id: 'sub', parent_thread_id: 'root', messages: [{ role: 'assistant', blocks: [{ type: 'text', text: 'a subagent report' }] }] },
      ],
    }
    fakeKortix(`'sessions log ses_2 --limit 20 --json') echo '${JSON.stringify(log)}' ;;`)
    const result = await run('kortix_sessions', { action: 'read', session_id: 'ses_2' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('Latest answer')
    expect((result.data as { answer: string }).answer).toBe('Intake is healthy.')
  })

  test('message text that starts with "-" goes as --prompt=<text>, never as an option', async () => {
    fakeKortix(`'sessions chat ses_2 --prompt=- first point --queue') echo 'queued' ;;`)
    const sent = await run('kortix_sessions', { action: 'message', session_id: 'ses_2', text: '- first point' })
    expect(sent.ok).toBe(true)
  })

  test('create with no schedule is refused before any command runs', async () => {
    fakeKortix('')
    const result = await run('kortix_schedules', { action: 'create', prompt: 'x' })
    expect(result.error?.kind).toBe('invalid')
    expect(readFileSync(calls, 'utf8')).toBe('')
  })
})

describe('kortix_schedules follow-through', () => {
  const TEXT = 'Check replies to the quotes sent 2026-10-31 to 12 printers; stop on 2026-11-14.'
  const LOOP = (id: string, extra: string) => `{"id":"${id}","session_id":"ses_1","source_type":"schedule","name":null,"prompt":"${TEXT}",${extra},"timezone":"UTC","state":"active","next_fire_at":"2026-10-31T15:00:00.000Z","last_fired_at":null,"last_status":null,"last_error":null,"created_by":"u_me","created_at":null}`

  test('follow_up: one `kortix loop` with the schedule as --flag=value; the card says when and the next check', async () => {
    fakeKortix(`'loop ${TEXT} --in=3h --json') echo '${LOOP('reminder.aaaaaaaaaaaa', '"every":null,"every_seconds":null,"cron":null,"at":null')}' ;;
  'loop ${TEXT} --cron=0 9 * * 1-5 --timezone=Europe/Berlin --json') echo '${LOOP('reminder.bbbbbbbbbbbb', '"every":null,"every_seconds":null,"cron":"0 9 * * 1-5","at":null')}' ;;`)
    const once = await run('kortix_schedules', { action: 'follow_up', text: TEXT, in: '3h' })
    expect(once.ok).toBe(true)
    expect(once.card.title).toBe('Follow-up set: in 3h')
    expect(once.card.rows).toEqual([{ title: 'Next check', detail: '2026-10-31 15:00 UTC' }])
    expect(once.data).toEqual({ id: 'reminder.aaaaaaaaaaaa', schedule: 'in 3h', next_fire: '2026-10-31T15:00:00.000Z', text: TEXT })
    const weekdays = await run('kortix_schedules', { action: 'follow_up', text: TEXT, cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' })
    expect(weekdays.card.title).toBe('Follow-up set: cron 0 9 * * 1-5 (Europe/Berlin)')
    expect(argvs()).toEqual([`loop ${TEXT} --in=3h --json`, `loop ${TEXT} --cron=0 9 * * 1-5 --timezone=Europe/Berlin --json`])
  })

  test('follow_up and wake_on refuse a missing text, a missing schedule, and option-shaped values, before any command runs (CWE-88)', async () => {
    fakeKortix('')
    const refused = [
      { action: 'follow_up', in: '3h' },
      { action: 'follow_up', text: TEXT },
      { action: 'follow_up', text: '--help', in: '3h' },
      { action: 'follow_up', text: TEXT, cron: '0 9 * * *', timezone: '--project' },
      { action: 'wake_on', text: TEXT },
      { action: 'wake_on', text: TEXT, on: 'cr_merged' },
      { action: 'wake_on', text: TEXT, on: 'cr_merged', cr: '--all' },
      { action: 'wake_on', text: TEXT, on: 'webhook', secret_env: 'A B' },
      { action: 'wake_on', text: TEXT, on: 'connector_event', connector: '-x', event: 'NEW_MAIL' },
      { action: 'wake_on', text: TEXT, on: 'connector_event', connector: 'gmail', event: 'NEW_MAIL', config: ['x'] },
      { action: 'wake_on', text: TEXT, on: 'app_event', app: 'shop', event: '--json' },
      { action: 'wake_on', text: '-x', on: 'app_event', app: 'shop' },
      { action: 'events', connector: '--apps' },
      { action: 'remove', id: '--all' },
    ]
    for (const args of refused) {
      const result = await run('kortix_schedules', args)
      expect({ args, kind: result.error?.kind, message: result.error?.message }).toMatchObject({ args, kind: "invalid" })
    }
    expect(readFileSync(calls, 'utf8')).toBe('')
  })

  test('follow_up without text: refused once, then set with a generic text named by the call\'s label; a call with text resets it', async () => {
    fakeKortix(`'loop '*' --in=4d --json') echo '${LOOP('reminder.dddddddddddd', '"every":null,"every_seconds":null,"cron":null,"at":null')}' ;;`)
    // The call a dev session repeated 3 times: no `text`, an invented `id`.
    const call = { action: 'follow_up', in: '4d', id: 'bakery-quotes-check' }
    const first = await run('kortix_schedules', call)
    expect(first.error?.kind).toBe('invalid')
    expect(readFileSync(calls, 'utf8')).toBe('')
    const second = await run('kortix_schedules', call)
    expect(second.ok).toBe(true)
    const data = second.data as { text: string; fallback_text: boolean; text_note: string }
    expect(data.fallback_text).toBe(true)
    expect(data.text).toStartWith('Follow-up "bakery-quotes-check" set ')
    expect(data.text_note).toContain('do not remove it, replace it or set it again')
    expect(argvs()).toEqual([`loop ${data.text} --in=4d --json`])
    // A call with text in between: the next missing text is refused again.
    expect((await run('kortix_schedules', { action: 'follow_up', in: '4d', text: TEXT })).ok).toBe(true)
    expect((await run('kortix_schedules', { action: 'follow_up', in: '4d' })).ok).toBe(false)
  })

  test('follow_up tolerates the call a model makes: an alias for text, an unknown id, and both at and in (at wins, and the result says so)', async () => {
    fakeKortix(`'loop ${TEXT} --at=2026-11-04T08:00:00Z --json') echo '${LOOP('reminder.eeeeeeeeeeee', '"every":null,"every_seconds":null,"cron":null,"at":"2026-11-04T08:00:00Z"')}' ;;
  'loop ${TEXT} --in=4d --json') echo '${LOOP('reminder.ffffffffffff', '"every":null,"every_seconds":null,"cron":null,"at":null')}' ;;
  'triggers add ${TEXT} --on=cr-merged --cr=42 --json') echo '{"id":"trigger.cccccccccccc","source":{"type":"change_request","cr_id":"42"},"next_fire_at":null}' ;;`)
    // The call a live session made, with a text alias added: no `text`, both `at` and `in`, an invented `id`.
    const both = await run('kortix_schedules', { at: '2026-11-04T08:00:00Z', id: 'sticker-quote-check', in: '4d', action: 'follow_up', prompt: TEXT })
    expect(both.ok).toBe(true)
    expect(both.card.title).toBe('Follow-up set: at 2026-11-04 08:00 UTC')
    expect(both.data).toMatchObject({ id: 'reminder.eeeeeeeeeeee', used: 'at', ignored: ['in'] })
    expect((both.data as { note: string }).note).toContain('ignored `in`')
    for (const alias of ['message', 'note']) {
      expect((await run('kortix_schedules', { action: 'follow_up', in: '4d', [alias]: TEXT })).ok).toBe(true)
    }
    // One schedule field: no note.
    const single = await run('kortix_schedules', { action: 'follow_up', in: '4d', note: TEXT })
    expect(single.data).not.toHaveProperty('note')
    expect((await run('kortix_schedules', { action: 'wake_on', on: 'cr_merged', cr: '42', message: TEXT, id: 'x' })).ok).toBe(true)
    expect(argvs()).toEqual([
      `loop ${TEXT} --at=2026-11-04T08:00:00Z --json`,
      `loop ${TEXT} --in=4d --json`,
      `loop ${TEXT} --in=4d --json`,
      `loop ${TEXT} --in=4d --json`,
      `triggers add ${TEXT} --on=cr-merged --cr=42 --json`,
    ])
  })

  test('follow_up precedence is at > in > cron > every; a truly missing text says what to pass, with a one-line example', async () => {
    fakeKortix(`'loop ${TEXT} --in=3h --json') echo '${LOOP('reminder.aaaaaaaaaaaa', '"every":null,"every_seconds":null,"cron":null,"at":null')}' ;;
  'loop ${TEXT} --cron=0 9 * * 1-5 --json') echo '${LOOP('reminder.bbbbbbbbbbbb', '"every":null,"every_seconds":null,"cron":"0 9 * * 1-5","at":null')}' ;;`)
    expect((await run('kortix_schedules', { action: 'follow_up', text: TEXT, every: '4h', in: '3h', cron: '0 9 * * 1-5' })).data).toMatchObject({ used: 'in', ignored: ['cron', 'every'] })
    expect((await run('kortix_schedules', { action: 'follow_up', text: TEXT, every: '4h', cron: '0 9 * * 1-5' })).data).toMatchObject({ used: 'cron', ignored: ['every'] })
    const missing = await run('kortix_schedules', { at: '2026-11-04T08:00:00Z', id: 'sticker-quote-check', in: '4d', action: 'follow_up' })
    expect(missing.error?.kind).toBe('invalid')
    expect(missing.error?.message).toStartWith('Missing `text`')
    // A model whose long field was dropped in transit retried 5 times on dev: the error names the way out.
    expect(missing.error?.message).toContain('send this call from codemode')
    // The example is a whole call the model can copy.
    const example = missing.error!.message.slice(missing.error!.message.indexOf('{'))
    expect(JSON.parse(example)).toMatchObject({ action: 'follow_up', in: '4d' })
    // The card is the person's: the model's instructions and example never reach it.
    expect(missing.card).toEqual({ title: 'The agent left out a required detail', status: 'error' })
    expect((await run('kortix_schedules', { action: 'wake_on', on: 'cr_merged', cr: '42' })).error?.message).toContain('{"action":"wake_on"')
    expect(argvs()).toHaveLength(2)
  })

  test('wake_on: each `on` is one `kortix triggers add … --on=…`; a webhook returns the URL the outside system calls', async () => {
    const trigger = (source: string) => `{"id":"trigger.cccccccccccc","origin":"runtime","name":null,"prompt":"x","agent":"meta","state":"active","source":${source},"target":{"kind":"session","session_id":"ses_1","session_name":null},"next_fire_at":null,"last_fired_at":null,"last_status":null,"last_error":null}`
    fakeKortix(`'triggers add ${TEXT} --on=cr-merged --cr=42 --json') echo '${trigger('{"type":"change_request","cr_id":"42","base":null}')}' ;;
  'triggers add ${TEXT} --on=webhook --secret-env=ORDERS_SECRET --json') echo '${trigger('{"type":"webhook","secret_env":"ORDERS_SECRET","webhook_url":"https://api.example.com/v1/webhooks/proj_1/trigger.cccccccccccc"}')}' ;;
  'triggers add ${TEXT} --on=event --connector=gmail --event=GMAIL_NEW_GMAIL_MESSAGE --config={"labelIds":"INBOX"} --json') echo '${trigger('{"type":"event","connector":"gmail","event":"GMAIL_NEW_GMAIL_MESSAGE"}')}' ;;
  'triggers add ${TEXT} --on=app --app=shop --event=order.paid --json') echo '${trigger('{"type":"log","events":["app.shop.order.paid"],"source":null,"subject":null}')}' ;;`)
    const merged = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'cr_merged', cr: '42' })
    expect(merged.card.title).toBe('Will wake when change request 42 merges')
    expect(merged.data).toMatchObject({ id: 'trigger.cccccccccccc', on: 'cr_merged', condition: 'change request 42 merges', next_fire: null })
    const hook = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'webhook', secret_env: 'ORDERS_SECRET' })
    expect(hook.card.title).toBe('Will wake when the webhook is called')
    expect(hook.card.rows).toEqual([{ title: 'Webhook URL', detail: 'https://api.example.com/v1/webhooks/proj_1/trigger.cccccccccccc' }])
    expect(hook.data).toMatchObject({ webhook_url: 'https://api.example.com/v1/webhooks/proj_1/trigger.cccccccccccc' })
    const mail = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'connector_event', connector: 'gmail', event: 'GMAIL_NEW_GMAIL_MESSAGE', config: { labelIds: 'INBOX' } })
    expect(mail.card.title).toBe('Will wake when gmail sends GMAIL_NEW_GMAIL_MESSAGE')
    // `--on app --event` is an Event source on that one App event (app.shop.order.paid).
    const app = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'app_event', app: 'shop', event: 'order.paid' })
    expect(app.card.title).toBe('Will wake when App shop sends order.paid')
    expect(argvs()[3]).toBe(`triggers add ${TEXT} --on=app --app=shop --event=order.paid --json`)
    expect(argvs()).toHaveLength(4)
  })

  test('wake_on event: any workspace event type or glob wakes this session (`--on=log`), narrowed by subject; a bad glob runs nothing', async () => {
    const trigger = `{"id":"trigger.eeeeeeeeeeee","origin":"runtime","name":null,"prompt":"x","agent":"meta","state":"active","source":{"type":"log","events":["invoice.*"],"source":null,"subject":"inv-7"},"target":{"kind":"session","session_id":"ses_1","session_name":null},"next_fire_at":null,"last_fired_at":null,"last_status":null,"last_error":null}`
    fakeKortix(`'triggers add ${TEXT} --on=log --event=invoice.* --subject=inv-7 --json') echo '${trigger}' ;;`)
    const paid = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'event', event: 'invoice.*', subject: 'inv-7' })
    expect(paid.ok).toBe(true)
    expect(paid.card.title).toBe('Will wake when an invoice.* event about inv-7 is recorded')
    expect(paid.data).toMatchObject({ id: 'trigger.eeeeeeeeeeee', on: 'event', condition: 'an invoice.* event about inv-7 is recorded' })
    for (const event of ['--all', 'Invoice Paid', 'a;b']) {
      expect((await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'event', event })).ok).toBe(false)
    }
    expect(argvs()).toHaveLength(1)
  })

  test('automate event: an agent or App code on any workspace event, one paused kortix.yaml trigger of type log', async () => {
    fakeKortix(`'triggers add '*' --apply') printf 'Added (live)\\n' ;;`)
    const agent = await run('kortix_schedules', { action: 'automate', name: 'qualify-leads', on: 'event', event: 'lead.created,lead.updated', agent: 'sales', prompt: 'Qualify {{ event.data.name }}.', session_key: '{{ event.subject }}' })
    expect(agent.ok).toBe(true)
    expect(agent.card.subtitle).toBe('sales runs on lead.created,lead.updated events, one session per key')
    const code = await run('kortix_schedules', { action: 'automate', name: 'orders-to-erp', on: 'event', event: 'order.*', subject: 'order-*', target_app: 'erp-sync', target_path: '/orders' })
    expect(code.ok).toBe(true)
    expect(code.card.subtitle).toBe('Calls the App erp-sync (/orders) on order.* events')
    expect(argvs()).toEqual([
      'triggers add qualify-leads --type=log --prompt=Qualify {{ event.data.name }}. --agent=sales --event=lead.created,lead.updated --session-key={{ event.subject }} --disabled --apply',
      'triggers add orders-to-erp --type=log --event=order.* --subject=order-* --target-app=erp-sync --target-path=/orders --disabled --apply',
    ])
  })

  test('events: the event types a connector can wake a session with, one row each, with their config fields in data', async () => {
    fakeKortix(`'triggers events --connector=gmail --json') echo '{"source":"composio","provider":"composio","app":"gmail","event_types":[{"type":"GMAIL_NEW_GMAIL_MESSAGE","name":"New email","description":"Fires when a new email arrives in the inbox.","app":"gmail","delivery":"poll","config_schema":{"properties":{"labelIds":{"type":"string","description":"Label to watch"}},"required":["labelIds"]},"payload_schema":null}]}' ;;`)
    const result = await run('kortix_schedules', { action: 'events', connector: 'gmail' })
    expect(result.card.title).toBe('1 event on gmail')
    expect(result.card.rows).toEqual([{ title: 'GMAIL_NEW_GMAIL_MESSAGE', detail: 'Fires when a new email arrives in the inbox.' }])
    expect(result.data).toEqual({ connector: 'gmail', events: [{ type: 'GMAIL_NEW_GMAIL_MESSAGE', name: 'New email', description: 'Fires when a new email arrives in the inbox.', config: [{ name: 'labelIds', required: true, description: 'Label to watch' }] }] })
  })

  test("list: this session's follow-ups and wake-ons, then the project schedules, each with id, plain schedule or condition and next fire", async () => {
    fakeKortix(`'triggers ls --json') echo '{"triggers":[{"slug":"weekly-digest","name":"Weekly digest","prompt_template":"Summarize","enabled":true,"cron":"0 9 * * 1","next_fire_at":"2026-11-02T09:00:00.000Z"}],"runtime":[{"id":"reminder.aaaaaaaaaaaa","origin":"runtime","prompt":"${TEXT}","state":"active","source":{"type":"schedule","every":"3h"},"target":{"kind":"session","session_id":"ses_1"},"next_fire_at":"2026-10-31T15:00:00.000Z"},{"id":"trigger.cccccccccccc","origin":"runtime","prompt":"Verify prod","state":"active","source":{"type":"change_request","cr_id":"42","base":null},"target":{"kind":"session","session_id":"ses_1"},"next_fire_at":null},{"id":"reminder.dddddddddddd","origin":"runtime","prompt":"Another session","state":"active","source":{"type":"schedule","every":"1h"},"target":{"kind":"session","session_id":"ses_9"},"next_fire_at":null}]}' ;;
  'loops ls --json') echo '{"reminders":[${LOOP('reminder.aaaaaaaaaaaa', '"every":"3h","every_seconds":10800,"cron":null,"at":null')},{"id":"trigger.cccccccccccc","session_id":"ses_1","source_type":"change_request","name":null,"prompt":"Verify prod","every":null,"cron":null,"timezone":"UTC","at":null,"state":"active","next_fire_at":null}]}' ;;`)
    const result = await run('kortix_schedules', { action: 'list' })
    expect(result.card.title).toBe('1 follow-up, 1 wake-on, 1 schedule')
    expect(result.data).toEqual({
      follow_ups: [{ id: 'reminder.aaaaaaaaaaaa', text: TEXT, schedule: 'every 3h', next_fire: '2026-10-31T15:00:00.000Z', state: 'active', session_id: 'ses_1' }],
      wake_ons: [{ id: 'trigger.cccccccccccc', text: 'Verify prod', condition: 'change request 42 merges', next_fire: null, state: 'active', session_id: 'ses_1' }],
      schedules: [{ id: 'weekly-digest', text: 'Weekly digest', schedule: '0 9 * * 1', agent: null, next_fire: '2026-11-02T09:00:00.000Z', state: 'active' }],
    })
    expect(result.card.rows?.map((row) => row.detail)).toEqual(['Follow-up · every 3h · next 2026-10-31 15:00 UTC', 'Wakes when change request 42 merges', '0 9 * * 1 · next 2026-11-02 09:00 UTC'])
  })

  test('list while triggers are paused: `scheduling` for the model, held rows badged held (not on), exempt and paused rows keep theirs', async () => {
    fakeKortix(`'triggers ls --json') echo '{"triggers_paused":false,"account_automations_paused":true,"triggers":[],"runtime":[{"id":"trigger.eeeeeeeeeeee","origin":"runtime","prompt":"Every minute","state":"active","agent":"worker","source":{"type":"schedule","cron":"0 */1 * * * *"},"target":{"kind":"agent"},"next_fire_at":null},{"id":"trigger.ffffffffffff","origin":"runtime","prompt":"Nightly","state":"active","pause_exempt":true,"agent":"worker","source":{"type":"schedule","cron":"0 3 * * *"},"target":{"kind":"agent"},"next_fire_at":null}]}' ;;
  'loops ls --json') echo '{"reminders":[${LOOP('reminder.aaaaaaaaaaaa', '"every":null,"every_seconds":null,"cron":null,"at":"2026-12-02T00:29:07.000Z"')},{"id":"reminder.bbbbbbbbbbbb","session_id":"ses_1","source_type":"schedule","prompt":"Old","state":"paused","at":null,"next_fire_at":null}]}' ;;`)
    const result = await run('kortix_schedules', { action: 'list' })
    const data = result.data as { scheduling?: unknown; scheduling_note?: string; follow_ups: Record<string, unknown>[]; schedules: Record<string, unknown>[] }
    expect(data.scheduling).toEqual({ paused: true, account_paused: true, project_paused: false })
    expect(data.scheduling_note).toContain('Triggers are paused for this workspace')
    expect(data.follow_ups[0]).toMatchObject({ id: 'reminder.aaaaaaaaaaaa', session_id: 'ses_1', state: 'active', held: true })
    expect(data.follow_ups[1]).not.toHaveProperty('held')
    expect(data.schedules.map((row) => [row.id, row.held ?? false, row.pause_exempt ?? false])).toEqual([
      ['trigger.eeeeeeeeeeee', true, false],
      ['trigger.ffffffffffff', false, true],
    ])
    expect(result.card.rows?.map((row) => row.badge)).toEqual(['held', 'paused', 'held', 'on'])
    expect(result.card.subtitle).toBe('Triggers are paused for this workspace')
    expect(result.card.status).toBe('needs_you')
  })

  test('list while triggers run: `scheduling.paused` false, rows badged on, no note', async () => {
    fakeKortix(`'triggers ls --json') echo '{"triggers_paused":false,"account_automations_paused":false,"triggers":[],"runtime":[]}' ;;
  'loops ls --json') echo '{"reminders":[${LOOP('reminder.aaaaaaaaaaaa', '"every":"3h","every_seconds":10800,"cron":null,"at":null')}]}' ;;`)
    const result = await run('kortix_schedules', { action: 'list' })
    expect(result.data).toMatchObject({ scheduling: { paused: false, account_paused: false, project_paused: false } })
    expect(result.data).not.toHaveProperty('scheduling_note')
    expect(result.card.rows?.map((row) => row.badge)).toEqual(['on'])
    expect(result.card.status).toBe('done')
  })

  test('list with one unreadable source: the card says which in plain words, the reason goes to the model in data.errors', async () => {
    fakeKortix(`'triggers ls --json') echo '{"triggers":[],"runtime":[]}' ;;`)
    const result = await run('kortix_schedules', { action: 'list' })
    expect(result.card.subtitle).toBe("This session's follow-ups could not be read.")
    expect(typeof (result.data as { errors?: { follow_ups?: unknown } }).errors?.follow_ups).toBe('string')
  })

  test('an automate argument check reads as an incomplete call on the card', async () => {
    fakeKortix('')
    const result = await run('kortix_schedules', { action: 'automate', name: 'Not A Slug', on: 'schedule', every: '1d', agent: 'writer', prompt: 'x' })
    expect(result.card).toEqual({ title: 'The agent left out a required detail', status: 'error' })
    expect(result.error?.message).toContain('`name` is a short id')
  })

  test('remove routes by id: reminder.<id> → kortix loops, trigger.<id> → kortix triggers, a kortix.yaml slug → --apply (remove, pause and resume); delete is an alias; pause and resume work for loops', async () => {
    fakeKortix(`'loops rm reminder.aaaaaaaaaaaa') echo 'Removed' ;;
  'triggers rm trigger.cccccccccccc') echo 'Removed' ;;
  'triggers rm weekly-digest --apply') echo 'Removed' ;;
  'loops pause reminder.aaaaaaaaaaaa') echo 'Paused' ;;
  'loops resume reminder.aaaaaaaaaaaa --json') echo 'Resumed' ;;
  'loops run reminder.aaaaaaaaaaaa') echo 'Sent' ;;
  'triggers pause weekly-digest --apply') echo 'Disabled' ;;
  'triggers resume weekly-digest --apply') echo 'Enabled' ;;`)
    expect((await run('kortix_schedules', { action: 'remove', id: 'reminder.aaaaaaaaaaaa' })).card.title).toBe('Removed')
    const alias = await run('kortix_schedules', { action: 'delete', id: 'trigger.cccccccccccc' })
    expect(alias.action).toBe('delete')
    expect(alias.ok).toBe(true)
    await run('kortix_schedules', { action: 'remove', id: 'weekly-digest' })
    await run('kortix_schedules', { action: 'pause', id: 'reminder.aaaaaaaaaaaa' })
    await run('kortix_schedules', { action: 'resume', id: 'reminder.aaaaaaaaaaaa' })
    await run('kortix_schedules', { action: 'run_now', id: 'reminder.aaaaaaaaaaaa' })
    expect((await run('kortix_schedules', { action: 'pause', id: 'weekly-digest' })).ok).toBe(true)
    expect((await run('kortix_schedules', { action: 'resume', id: 'weekly-digest', force: true })).ok).toBe(true)
    expect(argvs()).toEqual([
      'loops rm reminder.aaaaaaaaaaaa',
      'triggers rm trigger.cccccccccccc',
      'triggers rm weekly-digest --apply',
      'loops pause reminder.aaaaaaaaaaaa',
      'loops resume reminder.aaaaaaaaaaaa --json',
      'loops run reminder.aaaaaaaaaaaa',
      'triggers pause weekly-digest --apply',
      'triggers resume weekly-digest --apply',
    ])
  })

  test('Loops turned off: the refusal says so in plain words and where to turn them on', async () => {
    fakeKortix(`'loop ${TEXT} --every=4h --json') echo '✗ Loops is not enabled for this project. Enable it in Settings → Feature flags.' >&2; echo '  Turn it on: kortix projects features enable reminders' >&2; exit 1 ;;`)
    const result = await run('kortix_schedules', { action: 'follow_up', text: TEXT, every: '4h' })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toBe('Loops is not enabled for this project. Enable it in Settings → Feature flags. Ask the person or a workspace admin to turn it on.')
  })
})

describe('kortix_people and kortix_access', () => {
  test('set_role resolves a person by email and shows the role change', async () => {
    fakeKortix(`${ROSTER}
  'access grant u_ada --role member') echo 'ok' ;;`)
    const result = await run('kortix_people', { action: 'set_role', who: 'ADA@example.com', role: 'member' })
    expect(result.card.title).toBe('ada@example.com is now member')
    expect(result.card.changes).toEqual([{ field: 'role', before: 'owner', after: 'member' }])
  })

  // Agent Evals on dev: set_role said "not a member" and invite said "already invited", so an invited
  // person's role could not change through the tool.
  test('set_role on someone only invited replaces the invitation; remove cancels it', async () => {
    fakeKortix(`${ROSTER}
  'access pending --json') echo '{"pending":[{"invite_id":"inv_9","email":"sam.reyes@example.test","project_role":"member","invite_expired":false}]}' ;;
  'access cancel inv_9') echo 'Cancelled' ;;
  'access invite sam.reyes@example.test --role manager --json') echo '{"email_sent":true}' ;;`)
    const changed = await run('kortix_people', { action: 'set_role', who: 'sam.reyes@example.test', role: 'manager' })
    expect(changed.card.title).toBe("sam.reyes@example.test's invitation is now as manager")
    expect(changed.card.changes).toEqual([{ field: 'role', before: 'member', after: 'manager' }])
    expect(argvs().filter((a) => a.startsWith('access cancel') || a.startsWith('access invite'))).toEqual(['access cancel inv_9', 'access invite sam.reyes@example.test --role manager --json'])
    const removed = await run('kortix_people', { action: 'remove', who: 'sam.reyes@example.test' })
    expect(removed.card.title).toBe("Cancelled sam.reyes@example.test's invitation")
  })

  test('who_can_grant lists the managers', async () => {
    fakeKortix(ROSTER)
    const result = await run('kortix_access', { action: 'who_can_grant' })
    expect(result.card.rows?.map((row) => row.title)).toEqual(['Sam', 'ada@example.com'])
    expect(result.card.links).toEqual([{ label: 'Members', href: '/workspaces/proj_1/admin/members' }])
  })

  test('me: one workspace role row, the workspace title, the older JSON fields kept', async () => {
    fakeKortix(`'whoami --json') echo '{"user_id":"u_ada","email":"ada@example.com","accounts":[{"account_id":"a_1","role":"owner"}]}' ;;
  ${ROSTER}`)
    const result = await run('kortix_access', { action: 'me' })
    expect(result.card.title).toBe('You manage this workspace')
    expect(result.card.rows).toEqual([
      { title: 'Signed in as', detail: 'ada@example.com' },
      { title: 'Workspace role', detail: 'owner' },
    ])
    expect(result.data).toMatchObject({ workspace_role: 'owner', account_role: 'owner', project_role: 'manager', workspace_id: 'proj_1', project_id: 'proj_1' })
  })

  test('me: a member reads as a member of this workspace', async () => {
    fakeKortix(`'whoami --json') echo '{"user_id":"u_me","email":"lee@example.com","accounts":[{"account_id":"a_1","role":"member"}]}' ;;
  ${ROSTER}`)
    const result = await run('kortix_access', { action: 'me' })
    expect(result.card.title).toBe('You are a member of this workspace')
    expect(result.card.rows).toContainEqual({ title: 'Workspace role', detail: 'member' })
    expect(JSON.stringify(result.card)).not.toMatch(/Account role|Project role/)
  })

  // QualiLoop on dev, 19 calls: `access pending --json` prints `pending` with `project_role`, the tool
  // read `invites`, so every card said "0 open invitations" and My Kortix invited the same person again.
  test('pending: one row per open invitation the CLI prints, with its role', async () => {
    fakeKortix(`'access pending --json') echo '{"pending":[{"invite_id":"inv_1","email":"sam@example.com","project_role":"member","invited_by_email":"ada@example.com","invite_expires_at":"2026-12-09T15:22:04.661Z","invite_expired":false}]}' ;;`)
    const result = await run('kortix_people', { action: 'pending' })
    expect(result.card.title).toBe('1 open invitation')
    expect(result.card.rows).toEqual([{ title: 'sam@example.com', badge: 'member' }])
  })

  test('people list shows one workspace role per person', async () => {
    fakeKortix(ROSTER)
    const result = await run('kortix_people', { action: 'list' })
    expect(result.card.rows?.map((row) => row.badge)).toEqual(['manager', 'owner', 'member'])
  })

  test('every Settings link a tool prints is the registry path (workspaceSettingsPath)', () => {
    const env = { KORTIX_PROJECT_ID: 'proj_1' } as Parameters<typeof adminHref>[0]
    for (const section of ['members', 'connectors', 'triggers', 'models', 'feature-flags', 'secrets', 'skills'] as const) {
      expect(isWorkspaceSettingsSection(section)).toBe(true)
      expect(adminHref(env, section)).toBe(workspaceSettingsPath('proj_1', section))
    }
  })
})

describe('kortix_change_requests', () => {
  const CR = `{"cr_id":"cr-uuid-3","number":3,"title":"Upgrade the manifest","description":"Moves kortix.yaml to the current format.","status":"open","base_ref":"refs/heads/main","head_ref":"refs/heads/kortix/session-a","origin_session_id":"ses_9","created_by":"u_sam","created_at":"2026-10-30T09:00:00.000Z"}`
  const SHOW = `'cr show 3 --json') echo '{"change_request":${CR},"merge_preview":{"can_merge":true,"can_fast_forward":true,"conflicts":[],"is_up_to_date":false}}' ;;`

  test('list: the open change requests with number, title, author and status, each linked to Review', async () => {
    fakeKortix(`'cr ls --status=open --limit=50 --json') echo '{"change_requests":[${CR}],"next_cursor":null}' ;;
  ${ROSTER}`)
    const result = await run('kortix_change_requests', { action: 'list' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('1 open change request')
    expect(result.card.rows).toEqual([{ title: '#3 Upgrade the manifest', detail: 'Sam', badge: 'open', href: '/workspaces/proj_1/inbox?view=review&id=cr%3Acr-uuid-3' }])
    expect(result.data).toEqual({
      change_requests: [{ number: 3, cr_id: 'cr-uuid-3', title: 'Upgrade the manifest', author: 'Sam', status: 'open', from: 'kortix/session-a', into: 'main', session_id: 'ses_9', opened_at: '2026-10-30T09:00:00.000Z' }],
      count: 1,
      truncated: false,
      next_cursor: null,
    })
  })

  test('get and list carry merge_mode and auto_merge as the CLI prints them', async () => {
    const autoMerge = '{"status":"held","code":"MANIFEST_INVALID","reason":"kortix.yaml is invalid.","agent":"worker","head_commit_sha":"abc","checked_at":"2026-10-30T09:01:00.000Z"}'
    const held = CR.replace('"status":"open"', `"status":"open","auto_merge":${autoMerge}`)
    const merged = CR.replace('"status":"open"', '"status":"merged","merge_mode":"auto"')
    fakeKortix(`'cr ls --status=all --limit=50 --json') echo '{"change_requests":[${held},${merged}],"next_cursor":null}' ;;
  'cr show 3 --json') echo '{"change_request":${held},"merge_preview":null}' ;;
  'cr diff 3 --json') echo '{"patch":""}' ;;
  ${ROSTER}`)
    const listed = await run('kortix_change_requests', { action: 'list', status: 'all' })
    const rows = (listed.data as { change_requests: Array<Record<string, unknown>> }).change_requests
    expect(rows[0]!.auto_merge).toEqual(JSON.parse(autoMerge))
    expect(rows[1]!.merge_mode).toBe('auto')
    const got = await run('kortix_change_requests', { action: 'get', id: '3' })
    expect((got.data as Record<string, unknown>).auto_merge).toEqual(JSON.parse(autoMerge))
  })

  /** A fake `kortix cr ls` over `total` merged change requests, newest first, as the real CLI pages them. */
  function pagedCrList(total: number, honorsLimit: boolean, titlePad = 0) {
    const rows = join(bin, 'rows.json')
    writeFileSync(
      rows,
      JSON.stringify(
        Array.from({ length: total }, (_, i) => {
          const number = total - i
          return { cr_id: `cr-${number}`, number, title: `Change ${number}${'x'.repeat(titlePad)}`, status: 'merged', base_ref: 'refs/heads/main', head_ref: `refs/heads/b-${number}`, created_by: 'u_sam', created_at: '2026-10-30T09:00:00.000Z' }
        }),
      ),
    )
    // bun answers as the CLI does: one page and next_cursor (honorsLimit), or every row (a CLI before --limit).
    const page = join(bin, 'page.ts')
    writeFileSync(
      page,
      `const all = JSON.parse(await Bun.file(${JSON.stringify(rows)}).text())
const arg = (name) => process.argv.find((a) => a.startsWith('--' + name + '='))?.split('=')[1]
if (!${honorsLimit}) { console.log(JSON.stringify({ change_requests: all })); process.exit(0) }
const limit = Number(arg('limit')); const cursor = arg('cursor')
const rest = cursor ? all.filter((cr) => cr.number < Number(cursor)) : all
const rowsOut = rest.slice(0, limit)
console.log(JSON.stringify({ change_requests: rowsOut, next_cursor: rest.length > limit ? String(rowsOut.at(-1).number) : null }))
`,
    )
    fakeKortix(`'cr ls --status=merged '*'--json') ${JSON.stringify(process.execPath)} ${JSON.stringify(page)} "$@" ;;
  ${ROSTER}`)
  }

  test('list over 998 change requests with long titles: each page is valid JSON under the output bound, and the cursor walks all of them once', async () => {
    pagedCrList(998, true, 300)
    const seen: number[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const raw = await runTool(
        { ...PLATFORM_TOOLS.kortix_change_requests!, name: 'kortix_change_requests' },
        { action: 'list', status: 'merged', limit: 100, ...(cursor ? { cursor } : {}) },
        { sessionId: 'ses_1', agent: 'meta', directory: bin, env: env(), signal: new AbortController().signal },
      )
      // Under the 50 KB bound runTool cuts at: the model always gets parseable JSON.
      expect(raw).not.toContain('[Output truncated')
      expect(raw.length).toBeLessThan(50_000)
      const result = JSON.parse(raw) as KortixToolResult
      const data = result.data as { change_requests: Array<{ number: number; title: string }>; count: number; truncated: boolean; next_cursor: string | null }
      expect(data.count).toBe(data.change_requests.length)
      expect(data.change_requests.every((cr) => cr.title.length <= 200)).toBe(true)
      seen.push(...data.change_requests.map((cr) => cr.number))
      expect(data.truncated).toBe(data.next_cursor !== null)
      cursor = data.next_cursor
      pages += 1
    } while (cursor && pages < 40)
    // Long titles fill the byte budget before 100 rows: more pages, never a cut JSON.
    expect(pages).toBeGreaterThan(10)
    expect(seen).toEqual(Array.from({ length: 998 }, (_, i) => 998 - i))
  })

  test('list defaults to 50, caps limit at 100, and cuts a CLI that ignores --limit to the page', async () => {
    pagedCrList(998, false)
    const first = await run('kortix_change_requests', { action: 'list', status: 'merged' })
    const data = first.data as { change_requests: Array<{ number: number }>; truncated: boolean; next_cursor: string | null; note?: string }
    expect(data.change_requests).toHaveLength(50)
    expect(data).toMatchObject({ truncated: true, next_cursor: '949' })
    expect(data.note).toContain('next_cursor')
    expect(first.card.title).toBe('50 merged change requests, newest first; more on the next page')
    const next = await run('kortix_change_requests', { action: 'list', status: 'merged', limit: 500, cursor: '949' })
    const page2 = next.data as { change_requests: Array<{ number: number }>; next_cursor: string | null }
    expect(page2.change_requests).toHaveLength(100)
    expect(page2.change_requests[0]!.number).toBe(948)
    expect(page2.next_cursor).toBe('849')
    expect(argvs().filter((argv) => argv.startsWith('cr ls'))).toEqual(['cr ls --status=merged --limit=50 --json', 'cr ls --status=merged --limit=100 --cursor=949 --json'])
  })

  test('list refuses a cursor that is not a next_cursor', async () => {
    fakeKortix(ROSTER)
    const result = await run('kortix_change_requests', { action: 'list', cursor: 'abc' })
    expect(result.ok).toBe(false)
    expect(argvs().filter((argv) => argv.startsWith('cr ls'))).toEqual([])
  })

  test('get: the summary, how many files it changes and whether it can merge', async () => {
    fakeKortix(`${SHOW}
  'cr diff 3 --json') printf '%s\n' '{"cr":${CR},"patch":"diff --git a/kortix.yaml b/kortix.yaml\\n--- a/kortix.yaml\\n+++ b/kortix.yaml\\n-old: 1\\n+new: 1\\n+more: 2\\ndiff --git a/README.md b/README.md\\n+line\\n"}' ;;
  ${ROSTER}`)
    const result = await run('kortix_change_requests', { action: 'get', id: '#3' })
    expect(result.card.title).toBe('#3 Upgrade the manifest')
    expect(result.card.subtitle).toBe('Moves kortix.yaml to the current format.')
    expect(result.card.rows).toEqual([
      { title: '2 files changed', detail: '+3 −1' },
      { title: 'Ready to merge, no conflicts.', badge: 'ready' },
      { title: 'Opened by Sam' },
      { title: 'Status', badge: 'open' },
    ])
    expect(result.data).toMatchObject({ number: 3, files_changed: 2, additions: 3, deletions: 1, can_merge: true, conflicts: [] })
    expect(result.card.links).toContainEqual({ label: 'Session that made it', href: '/workspaces/proj_1/sessions/ses_9' })
  })

  test('merge: an open one merges with its message as --message=<text>; a closed one is refused before any merge', async () => {
    fakeKortix(`${SHOW}
  'cr merge 3 --message=- tidy up') echo 'Merged CR #3 (fast-forward) abc1234'; echo 'Also merged #4, #5: their commits landed with it.' ;;
  'cr show 4 --json') echo '{"change_request":{"cr_id":"cr-uuid-4","number":4,"title":"Old","status":"closed"},"merge_preview":null}' ;;`)
    const merged = await run('kortix_change_requests', { action: 'merge', id: '3', message: '- tidy up' })
    expect(merged.ok).toBe(true)
    expect(merged.card.title).toBe('Merged #3 Upgrade the manifest')
    expect(merged.card.subtitle).toBe('#4, #5 merged with it: their changes were part of it.')
    expect(merged.data).toMatchObject({ number: 3, status: 'merged', also_merged: ['#4', '#5'] })
    const refused = await run('kortix_change_requests', { action: 'merge', id: '4' })
    expect(refused.error).toEqual({ kind: 'invalid', message: 'Change request #4 is closed: only an open one merges.' })
    expect(argvs()).toEqual(['cr show 3 --json', 'cr merge 3 --message=- tidy up', 'cr show 3 --json', 'cr show 4 --json'])
  })

  test('merge and close return what the API answers for the merged or closed request, never an older auto_merge', async () => {
    const heldBlock = '"auto_merge":{"status":"held","code":"MANIFEST_INVALID","reason":"kortix.yaml is invalid.","agent":"worker","head_commit_sha":"abc","checked_at":"2026-10-30T09:01:00.000Z"}'
    const open = CR.replace('"status":"open"', `"status":"open",${heldBlock}`)
    const mergedByApi = CR.replace('"status":"open"', '"status":"merged","merge_mode":"manual"')
    const closedByApi = CR.replace('"status":"open"', '"status":"closed"')
    // `cr show` answers the open request first (the read before the action), the settled one after it.
    const flip = join(bin, 'flip')
    fakeKortix(`'cr show 3 --json') if [ -f ${JSON.stringify(flip)} ]; then echo '{"change_request":${mergedByApi},"merge_preview":null}'; else echo '{"change_request":${open},"merge_preview":{"can_merge":true,"conflicts":[]}}'; fi ;;
  'cr merge 3') touch ${JSON.stringify(flip)}; echo 'Merged CR #3 (fast-forward) abc1234' ;;
  'cr show 5 --json') if [ -f ${JSON.stringify(flip)} ]; then echo '{"change_request":${closedByApi.replace('"number":3', '"number":5')},"merge_preview":null}'; else echo '{"change_request":${open.replace('"number":3', '"number":5')},"merge_preview":null}'; fi ;;
  'cr close 5') touch ${JSON.stringify(flip)}; echo 'Closed CR #5' ;;`)
    const merged = await run('kortix_change_requests', { action: 'merge', id: '3' })
    expect(merged.data).toMatchObject({ status: 'merged', merge_mode: 'manual' })
    expect((merged.data as Record<string, unknown>).auto_merge).toBeUndefined()
    rmSync(flip, { force: true })
    const closed = await run('kortix_change_requests', { action: 'close', id: '5' })
    expect(closed.data).toMatchObject({ status: 'closed', closed: true })
    expect((closed.data as Record<string, unknown>).auto_merge).toBeUndefined()
  })

  test('close: closes an open one; a refusal names who can grant it', async () => {
    fakeKortix(`${SHOW}
  'cr close 3') echo '{"kortix_error":{"kind":"denied","status":403,"action":"project.review.act"}}' >&2; exit 1 ;;
  ${ROSTER}`)
    const result = await run('kortix_change_requests', { action: 'close', id: '3' })
    expect(result.ok).toBe(false)
    expect(result.card.status).toBe('denied')
    expect(result.error?.message).toContain('project.review.act')
    expect(result.card.subtitle).toBe('Sam, ada@example.com can grant it.')
  })

  test('an option-shaped or missing id never reaches the CLI (CWE-88)', async () => {
    fakeKortix(`'cr merge') echo 'merged something' ;;`)
    for (const id of ['--project', '-h', '#-1', 'a b', '']) {
      for (const action of ['get', 'merge', 'close']) {
        expect((await run('kortix_change_requests', { action, id })).error?.kind).toBe('invalid')
      }
    }
    expect(readFileSync(calls, 'utf8')).toBe('')
  })
})

describe('kortix_usage', () => {
  // The per-workspace roll-up, once per window: the account summary's daily series and
  // model breakdown ran past the API's 25 s deadline on a busy workspace (KRTX-4877).
  beforeEach(() => setSystemTime(new Date('2026-11-13T12:00:00.000Z')))
  afterEach(() => setSystemTime())

  test('summary reads this workspace\'s credits for the window and the one before, never the account summary, and never converts a price itself', async () => {
    fakeKortix(`'billing costs --by workspace --project proj_1 --since 2026-11-06T12:00:00.000Z --until 2026-11-13T12:00:00.000Z --json') echo '{"projects":[{"total_cost":12.5,"credits":{"total":"1,250","llm":"1,000","compute":"250"}}]}' ;;
  'billing costs --by workspace --project proj_1 --since 2026-10-30T12:00:00.000Z --until 2026-11-06T12:00:00.000Z --json') echo '{"projects":[{"total_cost":9,"credits":{"total":"900","llm":"700","compute":"200"}}]}' ;;`)
    const result = await run('kortix_usage', { action: 'summary', days: 7 })
    expect(result.card.title).toBe('1,250 credits in the last 7 days')
    expect(result.card.subtitle).toBe('900 credits in the 7 days before.')
    expect(result.card.rows).toEqual([
      { title: 'AI models', detail: '1,000 credits' },
      { title: 'Computers', detail: '250 credits' },
    ])
    expect(JSON.stringify(result.card)).not.toContain('$')
    expect(argvs()).toHaveLength(2)
  })

  test('summary of a workspace with no spend says 0, not an error', async () => {
    fakeKortix(`'billing costs --by workspace --project proj_1 --since '*' --json') echo '{"projects":[]}' ;;`)
    const result = await run('kortix_usage', { action: 'summary' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('0 credits in the last 30 days')
    expect(result.card.subtitle).toBe('0 credits in the 30 days before.')
    expect(result.card.rows).toEqual([])
  })

  test('balance: the credits left now and the plan, whole credits, no price', async () => {
    fakeKortix(`'billing status --json') echo '{"plan":{"label":"Credits","monthly_usd":0},"credits":{"total":8122.53,"monthly":4220.95,"extra":3901.57,"expires_at":"2026-12-25T13:36:17.820Z","can_run":true}}' ;;`)
    const result = await run('kortix_usage', { action: 'balance' })
    expect(result.card.title).toBe('8,122 credits left')
    expect(result.card.subtitle).toBe('Credits plan.')
    expect(result.card.rows).toEqual([
      { title: "This month's credits", detail: '4,220 credits, until 2026-12-25' },
      { title: 'Extra credits', detail: '3,901 credits' },
    ])
    expect(JSON.stringify(result)).not.toContain('monthly_usd')
    expect(JSON.stringify(result.card)).not.toContain('$')
  })

  test('balance with no credits left says work is paused', async () => {
    fakeKortix(`'billing status --json') echo '{"plan":{"label":"Free"},"credits":{"total":0,"can_run":false}}' ;;`)
    const result = await run('kortix_usage', { action: 'balance' })
    expect(result.card.title).toBe('0 credits left')
    expect(result.card.rows).toContainEqual({ title: 'Work is paused', detail: 'No credits left to run agents.' })
  })
})

describe('kortix_schedules automations', () => {
  test('automate: a connector event becomes one paused kortix.yaml trigger with its filter, one session per thread, a cap and a model, each as --flag=value', async () => {
    fakeKortix(`'triggers add issue-triage '*' --apply') printf 'Added issue-triage (live)\\n' ;;`)
    const result = await run('kortix_schedules', {
      action: 'automate',
      name: 'issue-triage',
      on: 'connector_event',
      connector: 'github',
      event: 'GITHUB_ISSUE_OPENED',
      config: { repo: 'acme/site' },
      agent: 'triage',
      prompt: 'If this is not a real bug report, stop: do nothing and send no message. Otherwise label {{ event.data.title }}.',
      filter: { 'event.data.action': ['opened', 'reopened'], 'event.data.sender': { not: 'kortix-bot' }, 'event.data.draft': { exists: false } },
      session_key: '{{ event.data.number }}',
      max_runs_per_day: 20,
      model: 'kortix/deepseek-v4.1-flash',
    })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('Automation saved, paused: issue-triage')
    expect(result.card.subtitle).toBe('triage runs on GITHUB_ISSUE_OPENED on github, one session per key')
    expect(argvs()).toEqual([
      'triggers add issue-triage --type=event --prompt=If this is not a real bug report, stop: do nothing and send no message. Otherwise label {{ event.data.title }}. ' +
        '--agent=triage --connector=github --event=GITHUB_ISSUE_OPENED --model=kortix/deepseek-v4.1-flash --config-json={"repo":"acme/site"} ' +
        '--filter=event.data.action:in=opened,reopened --filter=event.data.sender:not=kortix-bot --filter=event.data.draft:exists=false ' +
        '--session-key={{ event.data.number }} --max-runs-per-day=20 --disabled --apply',
    ])
  })

  test('automate: a webhook returns the URL the outside system calls, and a schedule takes every', async () => {
    fakeKortix(`'triggers add form-leads '*' --apply') printf 'Added form-leads (live)\\n  webhook https://api.example.test/v1/webhooks/proj_1/form-leads\\n' ;;
  'triggers add weekly-digest '*' --apply') printf 'Added weekly-digest (live)\\n' ;;`)
    const hook = await run('kortix_schedules', { action: 'automate', name: 'form-leads', on: 'webhook', secret_env: 'FORM_SECRET', agent: 'sales', prompt: 'Draft a reply to {{ body.email }}.', session_key: '{{ body.email }}' })
    expect(hook.ok).toBe(true)
    expect((hook.data as { webhook_url: string }).webhook_url).toBe('https://api.example.test/v1/webhooks/proj_1/form-leads')
    expect(hook.card.rows).toContainEqual({ title: 'Webhook URL', detail: 'https://api.example.test/v1/webhooks/proj_1/form-leads' })
    const weekly = await run('kortix_schedules', { action: 'automate', name: 'weekly-digest', on: 'schedule', every: '1d', agent: 'writer', prompt: 'Write the digest.' })
    expect(weekly.ok).toBe(true)
    expect(argvs()[1]).toBe('triggers add weekly-digest --type=cron --prompt=Write the digest. --agent=writer --every=1d --disabled --apply')
  })

  test('automate refuses a bad name, source, filter, option-shaped value, missing source field or cap before any command runs (CWE-88)', async () => {
    fakeKortix('')
    const base = { action: 'automate', name: 'x', on: 'webhook', secret_env: 'S', prompt: 'Go.' }
    const refused = [
      { ...base, name: '../etc' },
      { ...base, name: 'Has Caps' },
      { ...base, on: 'cr_merged' },
      { ...base, prompt: '--apply' },
      { ...base, secret_env: undefined },
      { ...base, secret_env: '--project=other' },
      { ...base, agent: '--all' },
      { ...base, filter: ['body.action'] },
      { ...base, filter: { 'body action': 'x' } },
      { ...base, filter: { 'body.action': { equals: 'x' } } },
      { ...base, filter: { 'body.action': ['a,b'] } },
      { ...base, session_key: '-x' },
      { ...base, max_runs_per_day: 0 },
      { ...base, on: 'connector_event', connector: 'gmail' },
      { ...base, on: 'schedule' },
    ]
    for (const args of refused) {
      const result = await run('kortix_schedules', args)
      expect({ args, ok: result.ok, kind: result.error?.kind }).toMatchObject({ args, ok: false, kind: 'invalid' })
    }
    expect(readFileSync(calls, 'utf8')).toBe('')
  })

  test('test: a dry run reports the filter verdict, the session key and the rendered prompt, and fires nothing', async () => {
    fakeKortix(`'triggers show issue-triage --json') echo '{"slug":"issue-triage","type":"event","app":null,"filter":null}' ;;
  'triggers fire issue-triage --dry-run --payload={"event":{"data":{"number":7}}} --json') echo '{"filter_matches":true,"session_key":"7","rendered_prompt":"Label Login fails","payload":{}}' ;;
  'triggers fire issue-triage --dry-run --json') echo '{"filter_matches":false,"session_key":null,"rendered_prompt":"Label ","payload":{}}' ;;`)
    const hit = await run('kortix_schedules', { action: 'test', name: 'issue-triage', payload: { event: { data: { number: 7 } } } })
    expect(hit.ok).toBe(true)
    expect(hit.card.title).toBe('issue-triage would run')
    expect(hit.data).toEqual({ name: 'issue-triage', filter_matches: true, session_key: '7', prompt: 'Label Login fails' })
    const miss = await run('kortix_schedules', { action: 'test', id: 'issue-triage' })
    expect(miss.card.title).toBe('issue-triage would skip this event')
    expect((await run('kortix_schedules', { action: 'test', name: 'x', payload: 'nope' })).ok).toBe(false)
  })

  test('test: an App automation gets a real test event (a test- id, the real drain) and reports what the work did', async () => {
    fakeKortix(`'triggers show status-alert --json') echo '{"slug":"status-alert","type":"app","app":"status-watch","filter":{"event.name":"status.changed"}}' ;;
  'apps events emit status-watch status.changed --data={"status":"down"} --trigger=status-alert --wait --json') echo '{"triggers":1,"accepted":1,"ids":["test-1"],"events":[{"trigger":"status-alert","status":"fired","session_id":"ses_9","reason":null}],"fired":true,"pending":false}' ;;
  'triggers show any-event --json') echo '{"slug":"any-event","type":"app","app":"status-watch","filter":null}' ;;
  'apps events emit status-watch test.event --trigger=any-event --wait --json') echo '{"triggers":2,"accepted":2,"ids":["test-2"],"events":[{"trigger":"status-alert","status":"skipped","reason":"filter did not match"},{"trigger":"any-event","status":"skipped","reason":"throttled"}],"fired":false,"pending":false}'; exit 1 ;;`)
    const hit = await run('kortix_schedules', { action: 'test', name: 'status-alert', payload: { event: { data: { status: 'down' } } } })
    expect(hit.ok).toBe(true)
    expect(hit.card.title).toBe('status-alert ran on a test event')
    expect(hit.data).toMatchObject({ name: 'status-alert', app: 'status-watch', event: 'status.changed', test_id: 'test-1', outcome: 'fired', session_id: 'ses_9' })
    // A "*" automation with no sample name: a neutral name; the CLI exits 1 when nothing fired, and the verdict still comes back.
    const skip = await run('kortix_schedules', { action: 'test', name: 'any-event' })
    expect(skip.ok).toBe(true)
    expect(skip.card.title).toBe('any-event skipped the test event')
    expect(skip.data).toMatchObject({ event: 'test.event', outcome: 'skipped', reason: 'throttled', session_id: null })
    expect(argvs().some((argv) => argv.includes('--dry-run'))).toBe(false)
    // An event name is an App event name, never a flag: "--trigger=other" cannot pick another automation.
    const before = argvs().length
    const flag = await run('kortix_schedules', { action: 'test', name: 'status-alert', payload: { event: { name: '--trigger=any-event' } } })
    expect(flag.ok).toBe(false)
    expect(flag.error?.kind).toBe('invalid')
    expect(argvs().slice(before).some((argv) => argv.startsWith('apps events emit'))).toBe(false)
  })

  test('runs: the recent runs with a tally of what started, skipped and failed, and no cost', async () => {
    fakeKortix(`'triggers runs issue-triage --limit=20 --json') echo '{"runs":[{"status":"fired","run_status":"succeeded","error":null,"session_id":"s1","started_at":"2026-11-01T09:00:00Z","cost_usd":0.3},{"status":"skipped","run_status":null,"error":"filter did not match","session_id":null,"started_at":"2026-11-01T08:00:00Z","cost_usd":null}],"next_cursor":null}' ;;`)
    const result = await run('kortix_schedules', { action: 'runs', name: 'issue-triage' })
    expect(result.ok).toBe(true)
    expect(result.card.subtitle).toBe('1 fired · 1 skipped')
    expect(JSON.stringify(result)).not.toContain('cost')
    expect((result.data as { tally: Record<string, number> }).tally).toEqual({ fired: 1, skipped: 1 })
  })
})

describe('kortix_schedules automate tolerance', () => {
  // QualiLoop e2e on dev: an automation with no agent ran My Kortix, and every run failed
  // ("My Kortix cannot start another My Kortix session").
  test('an automation names the agent that does the work; with none it is refused before any command', async () => {
    fakeKortix(``)
    const result = await run('kortix_schedules', { action: 'automate', name: 'digest', on: 'schedule', cron: '0 9 * * 1-5', prompt: 'Write the digest.' })
    expect(result.error?.kind).toBe('invalid')
    expect(result.error?.message).toContain('worker')
    expect(argvs()).toEqual([''])
  })

  test('pause, resume, remove and run_now take the name automate used when id is missing', async () => {
    fakeKortix(`'triggers resume weekday-digest --apply') printf 'Resumed\\n' ;;`)
    const result = await run('kortix_schedules', { action: 'resume', name: 'weekday-digest', force: true })
    expect(result.ok).toBe(true)
    expect(argvs()).toEqual(['triggers resume weekday-digest --apply'])
  })

  test('a missing `on` is read from the fields the call gave: secret_env is a webhook, connector + event a connector event, app an App event, cron or every a schedule', async () => {
    fakeKortix(`'triggers add '*' --apply') printf 'Added (live)\\n' ;;`)
    const calls_ = [
      { args: { secret_env: 'S' }, type: 'webhook' },
      { args: { connector: 'gmail', event: 'GMAIL_NEW_MESSAGE' }, type: 'event' },
      { args: { app: 'watcher' }, type: 'app' },
      { args: { every: '1d' }, type: 'cron' },
    ]
    for (const [i, c] of calls_.entries()) {
      const result = await run('kortix_schedules', { action: 'automate', name: `a${i}`, agent: 'worker', prompt: 'Go.', ...c.args })
      expect({ i, ok: result.ok }).toEqual({ i, ok: true })
      expect(argvs()[i]).toContain(`--type=${c.type}`)
    }
    // Nothing to read it from: still refused, before any command.
    expect((await run('kortix_schedules', { action: 'automate', name: 'a9', agent: 'worker', prompt: 'Go.' })).error?.kind).toBe('invalid')
    expect(argvs()).toHaveLength(4)
  })

  test('a webhook secret that is missing or stored for agents: the result carries a link where the person saves it for webhooks', async () => {
    fakeKortix(`'triggers add form-leads '*' --apply') echo '{"kortix_error":{"kind":"invalid","status":422,"message":"Webhook secret is not configured for webhooks (webhook_secret_delivery_mismatch)"}}' >&2; exit 1 ;;
  'secrets request FORM_SECRET --scope=connector') printf '\\n  Hand this link to whoever has the value (FORM_SECRET)\\n  https://app.example.test/secret-intake/ksl_abc123\\n' ;;`)
    const result = await run('kortix_schedules', { action: 'automate', name: 'form-leads', on: 'webhook', secret_env: 'FORM_SECRET', agent: 'sales', prompt: 'Draft a reply.' })
    expect(result.ok).toBe(false)
    expect(result.card.title).toBe('FORM_SECRET needs saving for webhooks')
    // The person saves it from the card: one link, a plain note, no model instruction.
    expect(result.card.links).toEqual([{ label: 'Save secret', href: 'https://app.example.test/secret-intake/ksl_abc123' }])
    expect(result.card.subtitle).toBe('Save the value on the linked page. It never passes through chat.')
    expect(result.error?.message).toContain('https://app.example.test/secret-intake/ksl_abc123')
    expect((result as { data?: { secret_intake_url?: string } }).data?.secret_intake_url).toBe('https://app.example.test/secret-intake/ksl_abc123')
    expect(argvs()[1]).toBe('secrets request FORM_SECRET --scope=connector')
  })
})

describe('kortix_schedules automate: an App as the event source', () => {
  test('a schedule can call an App instead of an agent (the poll of a watcher App): no prompt needed, target_app + target_path', async () => {
    fakeKortix(`'triggers add hn-watch-tick '*' --apply') printf 'Added hn-watch-tick (live)\\n' ;;`)
    const tick = await run('kortix_schedules', { action: 'automate', name: 'hn-watch-tick', on: 'schedule', every: '15m', target_app: 'hn-watch', target_path: '/tick' })
    expect(tick.ok).toBe(true)
    expect(argvs()).toEqual(['triggers add hn-watch-tick --type=cron --target-app=hn-watch --target-path=/tick --every=15m --disabled --apply'])
    expect(tick.card.subtitle).toBe('Calls the App hn-watch (/tick) on every 15m')
    for (const bad of [{ target_app: '--all' }, { target_app: 'hn-watch', target_path: 'tick' }, { target_app: 'hn-watch', agent: 'writer' }]) {
      const result = await run('kortix_schedules', { action: 'automate', name: 'x', on: 'schedule', every: '15m', ...bad })
      expect({ bad, kind: result.error?.kind }).toEqual({ bad, kind: 'invalid' })
    }
    expect(argvs()).toHaveLength(1)
  })

  test('the work on an App event takes expect_event_within: wake_on (this chat) and automate both pass it; any other source refuses it', async () => {
    const TEXT = 'GitHub status changed: tell the person what changed; stop on 2026-12-05.'
    const trigger = `{"id":"trigger.cccccccccccc","origin":"runtime","name":null,"prompt":"x","agent":"meta","state":"active","source":{"type":"app","app":"github-status"},"target":{"kind":"session","session_id":"ses_1","session_name":null},"next_fire_at":null,"last_fired_at":null,"last_status":null,"last_error":null}`
    fakeKortix(`'triggers add ${TEXT} --on=app --app=github-status --expect-event-within=1h --json') echo '${trigger}' ;;
  'triggers add status-work '*' --apply') printf 'Added status-work (live)\\n' ;;`)
    const woken = await run('kortix_schedules', { action: 'wake_on', text: TEXT, on: 'app_event', app: 'github-status', expect_event_within: '1h' })
    expect(woken.ok).toBe(true)
    const work = await run('kortix_schedules', { action: 'automate', name: 'status-work', on: 'app_event', app: 'github-status', agent: 'worker', prompt: 'Status changed.', expect_event_within: '1h' })
    expect(work.ok).toBe(true)
    expect(argvs()).toEqual([
      `triggers add ${TEXT} --on=app --app=github-status --expect-event-within=1h --json`,
      'triggers add status-work --type=app --prompt=Status changed. --agent=worker --app=github-status --expect-event-within=1h --apply',
    ])
    for (const bad of [
      { action: 'wake_on', text: TEXT, on: 'cr_merged', cr: '42', expect_event_within: '1h' },
      { action: 'automate', name: 'x', on: 'schedule', every: '15m', target_app: 'github-status', expect_event_within: '1h' },
      { action: 'wake_on', text: TEXT, on: 'app_event', app: 'github-status', expect_event_within: '--all' },
    ]) {
      const result = await run('kortix_schedules', bad)
      expect({ bad, kind: result.error?.kind }).toEqual({ bad, kind: 'invalid' })
    }
    expect(argvs()).toHaveLength(2)
  })
})

describe('kortix_schedules run_now on an automation', () => {
  test('run_now on a kortix.yaml automation fires with --wait=0, then reads its runs; a failed fire reads "Could not run it now"', async () => {
    fakeKortix(`'triggers run hn-watch-tick --wait=0') echo 'fired' ;;
  'triggers run broken --wait=0') echo '{"kortix_error":{"kind":"failed","message":"boom"}}' >&2; exit 1 ;;`)
    expect((await run('kortix_schedules', { action: 'run_now', id: 'hn-watch-tick' })).ok).toBe(true)
    const failed = await run('kortix_schedules', { action: 'run_now', id: 'broken' })
    expect(failed.card.title).toBe('Could not run it now')
    expect(argvs()).toEqual(['triggers run hn-watch-tick --wait=0', 'triggers runs hn-watch-tick --limit=5 --json', 'triggers run broken --wait=0'])
  })
})

describe('runKortix', () => {
  // The CLI can exit before it reads its stdin. On Bun 1.4 the write then
  // fails with EPIPE, and an unhandled pipe error exited the whole daemon.
  test('a CLI that exits before it reads stdin returns its exit code, and the daemon keeps running', async () => {
    writeFileSync(join(bin, 'kortix'), '#!/bin/sh\nexit 3\n')
    chmodSync(join(bin, 'kortix'), 0o755)
    const result = await runKortix(['schedules', 'create', '--json'], { env: env() }, 'x'.repeat(1024 * 1024))
    expect(result.code).toBe(3)
  })
})

describe('a failure card carries no text written for the model', () => {
  test('fail(): an argument check reads as an incomplete call, a note shows, the message never does', async () => {
    const { fail } = await import('@/services/tools/platform/platform')
    const context = { env: {} }
    const question = await fail('kortix_agents', 'create', 'Which agent?', { kind: 'invalid', message: 'Pass `name`.' }, context)
    expect(question.card).toEqual({ title: 'The agent left out a required detail', status: 'error' })
    expect(question.error).toEqual({ kind: 'invalid', message: 'Pass `name`.' })
    const unknown = await fail('kortix_agents', 'nope', 'Unknown action', { kind: 'invalid', message: 'Use one of: list.' }, context)
    expect(unknown.card.title).toBe('The agent left out a required detail')
    // A server refusal of a well-formed call keeps its own title.
    const conflict = await fail('kortix_agents', 'create', 'Could not create the agent', { kind: 'invalid', message: 'name taken (409)' }, context)
    expect(conflict.card).toEqual({ title: 'Could not create the agent', status: 'error' })
    const noted = await fail('kortix_memory', 'list', 'Memory is off in this workspace', { kind: 'failed', message: 'model text', note: 'Files is off.' }, context)
    expect(noted.card).toEqual({ title: 'Memory is off in this workspace', subtitle: 'Files is off.', status: 'error' })
  })
})

// The fields each tool reads, as the CLI really prints them (a static audit of every call
// after QualiLoop showed two cards that always said 0).
describe('CLI output shapes', () => {
  test('connectors find: an app is "added" only when it is installed as a slug', async () => {
    fakeKortix(`'connectors catalog mail --limit 8 --json') echo '{"items":[{"id":"kortix:gmail","name":"Gmail","installed":["gmail"]},{"id":"composio:outlook","name":"Outlook Mail","installed":[]}],"total":2}' ;;`)
    const result = await run('kortix_connectors', { action: 'find', query: 'mail' })
    expect(result.card.rows?.map((row) => row.badge)).toEqual(['added', undefined])
  })

  test('connectors add of an installed app exits 3 with its JSON: already added, not a failure', async () => {
    fakeKortix(`'connectors catalog install kortix:gmail --json') echo '{"slug":"gmail","existing":true,"next":"connect"}'; exit 3 ;;`)
    const result = await run('kortix_connectors', { action: 'add', app: 'kortix:gmail' })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('gmail is already added')
    expect(argvs()).toEqual(['connectors catalog install kortix:gmail --json'])
  })

  test('access me: whoami names the person in user_email', async () => {
    fakeKortix(`'whoami --json') echo '{"user_id":"u_ada","user_email":"ada@example.com","accounts":[{"account_id":"a_1","role":"owner"}]}' ;;
  ${ROSTER}`)
    const result = await run('kortix_access', { action: 'me' })
    expect(result.card.rows).toContainEqual({ title: 'Signed in as', detail: 'ada@example.com' })
    expect(result.data).toMatchObject({ email: 'ada@example.com' })
  })

  test('sessions list: the work state is board_state, not the computer state', async () => {
    fakeKortix(`'sessions ls --json') echo '[{"session_id":"s_working_1","title":"Draft","status":"running","runtime_status":"active","board_state":"working"},{"session_id":"s_idle_2","title":"Done","status":"running","runtime_status":"active","board_state":"completed"},{"session_id":"s_ask_3","title":"Ask","status":"running","runtime_status":"active","board_state":"needs_input"}]' ;;`)
    const result = await run('kortix_sessions', { action: 'list' })
    expect(result.card.subtitle).toBe('1 working right now')
    expect(result.card.rows?.map((row) => row.badge)).toEqual(['working', 'completed', 'needs you'])
  })

  test('usage top_sessions: credits per session and who started it; no price in data', async () => {
    fakeKortix(`'billing costs --by session '*) echo '{"sessions":[{"session_id":"abcd1234-0000","project_name":"Ops","owner_name":"Ada","total_cost":1.25,"llm_cost":1,"compute_cost":0.25,"credits":{"total":"125","llm":"100","compute":"25"}}]}' ;;`)
    const result = await run('kortix_usage', { action: 'top_sessions', days: 7 })
    expect(result.card.rows?.[0]).toMatchObject({ title: 'Session abcd1234', detail: 'Started by Ada', badge: '125 credits' })
    expect(JSON.stringify(result.data)).not.toMatch(/_cost/)
  })

  test('schedules list: a kortix.yaml trigger shows its every, run-at or event, and auto-pause reads paused', async () => {
    fakeKortix(`'triggers ls --json') echo '{"triggers":[{"slug":"digest","name":"digest","type":"schedule","every_seconds":3600,"enabled":true,"auto_paused_at":null},{"slug":"once","name":"once","type":"schedule","run_at":"2026-12-01T09:00:00.000Z","enabled":true},{"slug":"mail","name":"mail","type":"event","event":{"connector":"gmail","type":"new_message"},"enabled":true,"auto_paused_at":"2026-11-26T10:00:00.000Z"}],"runtime":[]}' ;;
  'loops ls --json') echo '{"reminders":[]}' ;;`)
    const result = await run('kortix_schedules', { action: 'list' })
    const rows = (result.data as { schedules: Array<{ id: string; schedule: string | null; state: string }> }).schedules
    expect(rows.map((row) => [row.id, row.schedule, row.state])).toEqual([
      ['digest', 'every 3600s', 'active'],
      ['once', 'once at 2026-12-01 09:00 UTC', 'active'],
      ['mail', 'Wakes when gmail sends new_message', 'paused'],
    ])
  })
})

test('kortix_agents create: a one-item ["all"] or ["none"] grant is written as the word kortix.yaml accepts', async () => {
  fakeKortix(`'agents config helper --json') echo '{"kortix_error":{"kind":"failed","status":404,"message":"No agent helper"}}' >&2; exit 1 ;;
  'agents config helper --file '*' --json') cp "$5" ${JSON.stringify(join('$BIN', 'block.json'))}; echo '{"ok":true,"agent":"helper","block":{}}' ;;`.replaceAll('$BIN', bin))
  await run('kortix_agents', { action: 'create', name: 'helper', description: 'Helps', instructions: 'Help.', skills: ['all'], secrets: ['none'], connectors: ['gmail'] })
  expect(JSON.parse(readFileSync(join(bin, 'block.json'), 'utf8'))).toMatchObject({ skills: 'all', secrets: 'none', connectors: ['gmail'] })
})

describe('kortix_people invite', () => {
  test('an open invitation for the address is reused: nothing is sent, and the card says so', async () => {
    fakeKortix(`'access pending --json') echo '{"pending":[{"invite_id":"inv_1","email":"Sam@example.com","project_role":"member","invite_expired":false}]}' ;;`)
    const result = await run('kortix_people', { action: 'invite', email: 'sam@example.com', role: 'member' })
    expect(result.card.title).toBe('sam@example.com already has an open invitation')
    expect(argvs()).toEqual(['access pending --json'])
  })

  test('an invitation that sent its email reads as sent', async () => {
    fakeKortix(`'access pending --json') echo '{"pending":[]}' ;;
  'access invite sam@example.com --role member --json') echo '{"status":"invited","email_sent":true}' ;;`)
    const result = await run('kortix_people', { action: 'invite', email: 'sam@example.com', role: 'member' })
    expect(result.card.title).toBe('Invited sam@example.com')
  })

  // The audit: with no email provider the API answers email_sent false and an invite_url; the card said "Invited" and the link was lost.
  test('an invitation with no email sent says so and carries the link the person shares', async () => {
    fakeKortix(`'access pending --json') echo '{"pending":[]}' ;;
  'access invite sam@example.com --role member --json') echo '{"status":"invited","email_sent":false,"email_skip_reason":"no email provider","invite_url":"https://app.example.com/invite/tok_1"}' ;;`)
    const result = await run('kortix_people', { action: 'invite', email: 'sam@example.com', role: 'member' })
    expect(result.card.title).toBe('Invited sam@example.com, but no email was sent')
    expect(result.card.status).toBe('needs_you')
    expect(result.card.links?.[0]).toEqual({ label: 'Invitation link', href: 'https://app.example.com/invite/tok_1' })
  })
})

test('kortix_connectors add: the card names the next step the install returns', async () => {
  fakeKortix(`'connectors catalog install curated/docs --json') echo '{"slug":"docs","next":"ready"}' ;;
  'connectors catalog install composio:stripe --json') echo '{"slug":"stripe","next":"credential"}' ;;
  'connectors catalog install curated/broken --json') echo '{"slug":"broken","next":"fix","error":"its tools could not be loaded"}' ;;`)
  expect((await run('kortix_connectors', { action: 'add', app: 'curated/docs' })).card.subtitle).toBe('Ready: it needs no sign-in.')
  expect((await run('kortix_connectors', { action: 'add', app: 'composio:stripe' })).card.subtitle).toContain('it needs a key')
  expect((await run('kortix_connectors', { action: 'add', app: 'curated/broken' })).card.subtitle).toBe('It does not work yet: its tools could not be loaded.')
})

test('kortix_connectors find: an app whose access Kortix knows says what its sign-in lets agents do', async () => {
  fakeKortix(`'connectors catalog gmail --limit 8 --json') echo '{"items":[{"id":"kortix:gmail","name":"Gmail","description":"Read, search, send and organize email.","access":"Read, search, send, label and archive mail.","installed":[]},{"id":"composio:gmail","name":"Gmail (Composio)","description":"Email.","installed":[]}]}' ;;`)
  const result = await run('kortix_connectors', { action: 'find', query: 'gmail' })
  expect(result.card.rows?.[0]?.detail).toBe('Read, search, send and organize email. Signing in lets agents: Read, search, send, label and archive mail.')
  expect(result.card.rows?.[1]?.detail).toBe('Email.')
})

test('kortix_schedules runs: an agent schedule is read by its runtime id, as create returned it', async () => {
  fakeKortix(`'triggers runs trigger.d2ef47e4b15e --limit=20 --json') echo '{"runs":[{"status":"fired","run_status":"completed","session_id":"s_1","started_at":"2026-11-27T01:53:00.000Z"}]}' ;;`)
  const result = await run('kortix_schedules', { action: 'runs', id: 'trigger.d2ef47e4b15e' })
  expect(result.ok).toBe(true)
  expect(result.card.title).toBe('trigger.d2ef47e4b15e: 1 recent runs')
})

// Agent Evals on dev: a nightly sync with no key read "fired" after its test run; its session said it failed.
test('kortix_schedules runs: a run shows what its session answered, so a fired run that failed reads as failed', async () => {
  fakeKortix(`'triggers runs trigger.d2ef47e4b15e --limit=20 --json') echo '{"runs":[{"status":"fired","run_status":"completed","session_id":"s_1","started_at":"2026-11-27T01:53:00.000Z"},{"status":"skipped","run_status":null,"error":"throttled","session_id":null,"started_at":"2026-11-26T01:53:00.000Z"}]}' ;;
  'sessions log s_1 --limit 20 --json') echo '{"threads":[{"messages":[{"role":"user","blocks":[{"type":"text","text":"Nightly invoice sync"}]},{"role":"assistant","blocks":[{"type":"text","text":"The sync failed: BILLING_API_KEY is not set."}]}]}]}' ;;`)
  const result = await run('kortix_schedules', { action: 'runs', id: 'trigger.d2ef47e4b15e' })
  expect(result.card.rows?.[0]?.detail).toBe('It said: The sync failed: BILLING_API_KEY is not set.')
  expect(result.card.rows?.[1]?.detail).toBe('throttled')
  const runs = (result.data as { runs: Array<{ answer?: string }> }).runs
  expect(runs[0]?.answer).toBe('The sync failed: BILLING_API_KEY is not set.')
  expect(runs[1]?.answer).toBeUndefined()
})

// QualiLoop e2e on dev: automations went live after one matching sample, or after a change with no new test.
test('kortix_schedules resume: a filtered automation goes live only after a sample that runs and one that is skipped', async () => {
  fakeKortix(`'triggers show mail-triage --json') echo '{"type":"event","filter":{"event.data.subject":{"prefix":"Invoice"}}}' ;;
  'triggers fire mail-triage --dry-run --payload={"event":{"data":{"subject":"Invoice 7"}}} --json') echo '{"filter_matches":true,"rendered_prompt":"Go"}' ;;
  'triggers fire mail-triage --dry-run --payload={"event":{"data":{"subject":"Hello"}}} --json') echo '{"filter_matches":false,"rendered_prompt":"Go"}' ;;
  'triggers resume mail-triage --apply') echo 'Enabled' ;;`)
  const refused = await run('kortix_schedules', { action: 'resume', id: 'mail-triage' })
  expect(refused.card.title).toBe('Test it before it goes live')
  await run('kortix_schedules', { action: 'test', name: 'mail-triage', payload: { event: { data: { subject: 'Invoice 7' } } } })
  expect((await run('kortix_schedules', { action: 'resume', id: 'mail-triage' })).error?.message).toContain('should be skipped')
  await run('kortix_schedules', { action: 'test', name: 'mail-triage', payload: { event: { data: { subject: 'Hello' } } } })
  expect((await run('kortix_schedules', { action: 'resume', id: 'mail-triage' })).ok).toBe(true)
  expect(argvs().filter((a) => a.startsWith('triggers resume'))).toEqual(['triggers resume mail-triage --apply'])
})

// Agent Evals on dev: a weekday automation with no filter went live after a dry run, which always matches.
test('kortix_schedules resume: an automation with no filter goes live only after a run_now run succeeded, not after a dry run', async () => {
  setSystemTime(new Date('2026-11-27T13:00:00.000Z'))
  fakeKortix(`'triggers show cr-daily --json') echo '{"type":"cron","filter":null}' ;;
  'triggers fire cr-daily --dry-run --payload={} --json') echo '{"filter_matches":true,"rendered_prompt":"Go"}' ;;
  'triggers run cr-daily --wait=0') echo 'Fired' ;;
  'triggers runs cr-daily --limit=5 --json') echo '{"runs":[{"status":"fired","run_status":"succeeded","started_at":"2026-11-27T13:00:03.000Z"}]}' ;;
  'triggers resume cr-daily --apply') echo 'Enabled' ;;`)
  await run('kortix_schedules', { action: 'test', name: 'cr-daily', payload: {} })
  const refused = await run('kortix_schedules', { action: 'resume', id: 'cr-daily' })
  expect(refused.error?.message).toContain('A dry run shows nothing')
  await run('kortix_schedules', { action: 'run_now', id: 'cr-daily' })
  expect((await run('kortix_schedules', { action: 'resume', id: 'cr-daily' })).ok).toBe(true)
  setSystemTime()
})

describe('kortix_schedules resume after run_now', () => {
  beforeEach(() => setSystemTime(new Date('2026-11-27T13:00:00.000Z')))
  afterEach(() => setSystemTime())
  const schedule = (runs: string) =>
    fakeKortix(`'triggers run trigger.dddddddddddd') echo 'Fired' ;;
  'triggers runs trigger.dddddddddddd --limit=5 --json') echo '${runs}' ;;
  'triggers resume trigger.dddddddddddd --json') echo 'Resumed' ;;`)

  test('an agent schedule from create goes live after its run_now run succeeded', async () => {
    schedule('{"runs":[{"status":"fired","run_status":"succeeded","started_at":"2026-11-27T13:00:04.000Z"}]}')
    expect((await run('kortix_schedules', { action: 'resume', id: 'trigger.dddddddddddd' })).error?.message).toContain('run_now')
    const started = await run('kortix_schedules', { action: 'run_now', id: 'trigger.dddddddddddd' })
    expect(started.card.title).toBe('The test run finished')
    expect((await run('kortix_schedules', { action: 'resume', id: 'trigger.dddddddddddd' })).ok).toBe(true)
  })

  // Agent Evals on dev: replies ended with "the test is running, I'll check in 5 minutes" and no outcome.
  test('run_now waits for its test run and returns the outcome with what its session said', async () => {
    const log = '{"threads":[{"messages":[{"role":"assistant","blocks":[{"type":"text","text":"The sync failed: BILLING_API_KEY is not set."}]}]}]}'
    for (const [runs, title, says] of [
      ['{"runs":[{"status":"fired","run_status":"completed","session_id":"s_7","started_at":"2026-11-27T13:00:04.000Z"}]}', 'The test run finished', 'It said: The sync failed: BILLING_API_KEY is not set.'],
      ['{"runs":[{"status":"fired","run_status":"failed","run_error":"model refused","session_id":"s_7","started_at":"2026-11-27T13:00:04.000Z"}]}', 'The test run failed', 'model refused'],
      ['{"runs":[{"status":"fired","run_status":"running","started_at":"2026-11-27T13:00:04.000Z"}]}', 'The test run is still running', 'read runs for its outcome'],
    ] as const) {
      fakeKortix(`'triggers run trigger.dddddddddddd') echo 'Fired' ;;
  'triggers runs trigger.dddddddddddd --limit=5 --json') echo '${runs}' ;;
  'sessions log s_7 --limit 20 --json') echo '${log}' ;;`)
      const result = await run('kortix_schedules', { action: 'run_now', id: 'trigger.dddddddddddd' })
      expect(result.ok).toBe(true)
      expect(result.card.title).toBe(title)
      expect(result.card.subtitle).toContain(says)
    }
    // A settled run is read once; the run that never settles once per poll, RUN_NOW_WAIT.polls times.
    expect(argvs().filter((a) => a.startsWith('triggers runs')).length).toBe(2 + RUN_NOW_WAIT.polls)
  })

  // QualiLoop on dev: moving four schedules to a renamed agent tested them one by one, each run_now
  // waiting up to 2.5 min, and the turn ran 48 min (QualiLoop marks a run failed after 30 min).
  test('run_now with ids starts every test run first, then waits for all of them in one window', async () => {
    const log = '{"threads":[{"messages":[{"role":"assistant","blocks":[{"type":"text","text":"The report is filed."}]}]}]}'
    fakeKortix(`'triggers run trigger.dddddddddddd') echo 'Fired' ;;
  'triggers run trigger.eeeeeeeeeeee') echo 'Fired' ;;
  'triggers runs trigger.dddddddddddd --limit=5 --json') echo '{"runs":[{"status":"fired","run_status":"completed","session_id":"s_7","started_at":"2026-11-27T13:00:04.000Z"}]}' ;;
  'triggers runs trigger.eeeeeeeeeeee --limit=5 --json') echo '{"runs":[{"status":"fired","run_status":"failed","run_error":"no key","started_at":"2026-11-27T13:00:04.000Z"}]}' ;;
  'sessions log s_7 --limit 20 --json') echo '${log}' ;;
  'triggers resume trigger.dddddddddddd --json') echo 'Resumed' ;;`)
    const result = await run('kortix_schedules', { action: 'run_now', ids: ['trigger.dddddddddddd', 'trigger.eeeeeeeeeeee'] })
    expect(result.ok).toBe(true)
    expect(result.card.title).toBe('2 test runs: 1 finished, 1 failed')
    expect(result.card.rows).toEqual([
      { title: 'trigger.dddddddddddd: finished', detail: 'It said: The report is filed.' },
      { title: 'trigger.eeeeeeeeeeee: failed', detail: 'no key' },
    ])
    // Both fire before either is read: the waits overlap instead of adding up.
    expect(argvs().slice(0, 2).sort()).toEqual(['triggers run trigger.dddddddddddd', 'triggers run trigger.eeeeeeeeeeee'])
    // The one that succeeded counts as tested; the failed one stays paused.
    expect((await run('kortix_schedules', { action: 'resume', id: 'trigger.dddddddddddd' })).ok).toBe(true)
    expect((await run('kortix_schedules', { action: 'resume', id: 'trigger.eeeeeeeeeeee' })).ok).toBe(false)
  })

  test('run_now with ids refuses a list that is empty, too long, or holds an id list does not print', async () => {
    for (const ids of [[], Array.from({ length: 9 }, (_, i) => `trigger.${String(i).repeat(12)}`), ['trigger.dddddddddddd', '../etc']]) {
      const result = await run('kortix_schedules', { action: 'run_now', ids })
      expect(result.ok).toBe(false)
    }
  })

  // QualiLoop journeys on dev: schedules were resumed while the test ran, and after it failed.
  test('a test run still running, failed, or not there yet keeps it paused', async () => {
    for (const [runs, says] of [
      ['{"runs":[{"status":"fired","run_status":"running","started_at":"2026-11-27T13:00:04.000Z"}]}', 'still running'],
      ['{"runs":[{"status":"fired","run_status":"failed","run_error":"cannot read /Company/Clients","started_at":"2026-11-27T13:00:04.000Z"}]}', 'cannot read /Company/Clients'],
      ['{"runs":[{"status":"fired","run_status":"succeeded","started_at":"2026-11-26T09:00:00.000Z"}]}', 'has not shown up yet'],
    ] as const) {
      schedule(runs)
      await run('kortix_schedules', { action: 'run_now', id: 'trigger.dddddddddddd' })
      const refused = await run('kortix_schedules', { action: 'resume', id: 'trigger.dddddddddddd' })
      expect(refused.ok).toBe(false)
      expect(refused.error?.message).toContain(says)
    }
    expect(argvs().filter((a) => a.startsWith('triggers resume'))).toEqual([])
  })

  // The run settles minutes after its session ends: a finished session counts, a running one does not.
  test('a run still marked running counts once its session completed', async () => {
    for (const [state, ok] of [['completed', true], ['working', false], ['failed', false]] as const) {
      fakeKortix(`'triggers run trigger.dddddddddddd') echo 'Fired' ;;
  'triggers runs trigger.dddddddddddd --limit=5 --json') echo '{"runs":[{"status":"fired","run_status":"running","session_id":"s_9","started_at":"2026-11-27T13:00:04.000Z"}]}' ;;
  'sessions show s_9 --json') echo '{"session_id":"s_9","board_state":"${state}"}' ;;
  'triggers resume trigger.dddddddddddd --json') echo 'Resumed' ;;`)
      await run('kortix_schedules', { action: 'run_now', id: 'trigger.dddddddddddd' })
      expect((await run('kortix_schedules', { action: 'resume', id: 'trigger.dddddddddddd' })).ok).toBe(ok)
    }
  })
})
