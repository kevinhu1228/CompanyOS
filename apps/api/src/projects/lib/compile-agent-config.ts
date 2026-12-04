/**
 * The runtime compiler: turns kortix.yaml into the compiled agent set a
 * session's harness reads (`KORTIX_COMPILED_AGENT_CONFIG`). The project
 * registers skills, tools, commands and extensions; each agent is one block of
 * behavior that enables registered things by name. Every grant compiles to
 * something a harness enforces: `skills` and `subagents` own
 * `permission.skill` / `permission.task`, `commands` becomes each command's
 * `agents`, `extensions` the agent's list. Only declared agents run.
 *
 * `compileAgentConfig` is pure — no I/O, no DB. The `resolve…ForSession`
 * functions are the I/O half: they read kortix.yaml and the prompt files at
 * one ref and compile what a running project applies (`usableManifest`): a
 * broken part of the file is turned off or dropped, never fatal, and the
 * errors ride along as `manifest_issues` so the session's agent can fix the
 * file.
 *
 * Where a compile reads (`compileReads`, Config Volume Plan P3.4 and P3.6):
 * 1. A config volume version id (`vc_…`): the config volume at that version,
 *    through the config seam (`configSourceFor`). The manifest read is strict:
 *    an unknown or unreadable version throws and never compiles as a project
 *    with no manifest. A version with no `kortix.yaml` throws
 *    `ConfigVolumeNoManifestError`: on git, no manifest compiles no
 *    governance (every tool, no permission rule), which a volume version must
 *    never read as. (P0.1 found 2 of 539 active projects with no manifest,
 *    both on their own repository; P8.5 handles them.) Git keeps its rule.
 * 2. A commit sha, full or short (7 to 40 lowercase hex characters): git at
 *    that sha, whatever the flag, with no flag lookup, exactly as before.
 * 3. A branch name (and a tag, or any other name): the config volume head when the workspace is served from
 *    its volume (the flag `config_volume` resolves on AND the workspace has a
 *    volume head). The head id is read once and every file is read at it, so
 *    one compile sees one version. Otherwise git at the branch, exactly as
 *    before.
 * The flag (`configVolumeFlag`, the selector's one rule) costs no query for
 * a project that carries `metadata` (a `ProjectRow`); for a bare
 * `GitBackedProject` it costs one query while the flag is available (a
 * Platinum key, and the switch not `off`). A volume head costs one more
 * query, only with the flag on. On the volume, each prompt file costs one
 * query (the volume row) and one Platinum read, at most
 * `BOUNDED_PROMPT_READS` at a time whatever `maxPromptChars` is: the database
 * pool holds 6 connections.
 */
import { createHash } from 'node:crypto';
import { z } from '@hono/zod-openapi';
import type { CompiledAgent, CompiledAgentSet } from '@kortix/api-contract/runtime-relay';
import { orderPermissionRules } from '@kortix/api-contract/permission-rules';
import {
  frontmatterBody,
  safeAgentFile,
  manifestCandidatePaths,
  HARNESS_TOOL_NAMES,
  safeToolFile,
  TOOL_NAME_RE,
  usableManifest,
  validateManifest,
  type AgentBlockV3,
  type AgentToolsV3,
  type CommandV3,
  type ExtensionV3,
  KORTIX_SKILL_NAMES,
  type ManifestV3,
  RUNTIME_BUILTIN_AGENTS,
  excludedNamesV3,
  grantedNamesV3,
  isEveryGrant,
  normalizePermissionConfig,
  type ManifestIssue,
  parseManifestText,
  type PermissionActionV2,
  type PermissionConfigObjectV2,
  type PermissionConfigV2,
  type PermissionRuleV2,
  AGENT_RUN_TIMEOUT_DEFAULT_SECONDS,
  AGENT_RUN_TIMEOUT_MAX_SECONDS,
  parseDurationSeconds,
  type EnvironmentV3,
  resolveAgentEnvironment,
} from '@kortix/manifest-schema';
import {
  isRepoFileNotFoundError,
  readManifestFromRepo,
  readRepoFile,
  type GitBackedProject,
  type MirrorRefresh,
} from '../git';
import { manifestIssueSummary } from '../manifest-io';
import { prefetchRepoFiles } from '../git/files';
import { configSourceFor, configVolumeFlag, type ConfigSource } from '../config-source';
import { ConfigVolumeNoManifestError, VOLUME_VERSION_ID } from '../config-source/volume';
import { readConfigHead } from '../config-volume';
import { reportedManifestIssues } from './manifest-health';

/**
 * One compiled agent (`CompiledAgent` in `@kortix/api-contract/runtime-relay`,
 * the shape both harnesses read), with the manifest's permission type.
 */
type CompiledAgentEntry = CompiledAgent & { permission?: PermissionConfigV2 };


/**
 * The compiled agent set `compileAgentConfig` produces (`CompiledAgentSet`).
 * `model` is the default agent's compiled model, so a session that picked no
 * agent starts on the model its default agent resolves to; omitted when that
 * agent declares none. `default_agent` is omitted when that agent is disabled.
 * `manifest_issues`: the
 * file's errors, at most `MANIFEST_ISSUE_LIMIT`; omitted when there are none.
 * kortixd lists them in the session's config notice.
 */
type CompiledAgents = CompiledAgentSet & { agent: Record<string, CompiledAgentEntry> };

/** A manifest the compile could not apply as written — names the agent when one is the cause. */
export class CompileAgentConfigError extends Error {
  constructor(
    message: string,
    public readonly agent?: string,
  ) {
    super(message);
    this.name = 'CompileAgentConfigError';
  }
}

/** The prompt files of one compile hold more than the caller's `maxPromptChars`. */
export class PromptFilesTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`the prompt files of kortix.yaml hold more than ${limit} characters in all`);
    this.name = 'PromptFilesTooLargeError';
  }
}

/** What a daemon that predates program agents tells the person instead of running the program. */
const PROGRAM_AGENT_FALLBACK_PROMPT =
  'This agent runs a program, and this sandbox cannot run program agents yet. Do not call any tool. ' +
  'Reply with exactly this line: "This sandbox cannot run program agents yet. It updates itself within a few minutes: send the message again then."';

/** Behavior keys an agent block copies onto its compiled agent. The deprecated `mode` and `hidden` are not copied. */
const BEHAVIOR_KEYS = ['description', 'model', 'variant', 'temperature', 'top_p', 'options', 'color', 'steps'] as const;

/** The agent-config editor's wire schema for the `behavior` half of a PUT
 *  body: the behavior keys of an `agents.<name>` block, typed for their real
 *  shapes, plus `prompt` (the prompt text). */
export const AgentBehaviorConfigSchema = z
  .object({
    description: z.string().max(2000).optional(),
    /** Show the agent up front (sidebar, composer agent list). `false` deletes the key. */
    primary: z.boolean().optional(),
    /** @deprecated Old clients: `primary` maps to `primary: true`, any other mode to `false`. Never written. */
    mode: z.enum(['primary', 'subagent', 'all']).optional(),
    model: z.string().max(200).optional(),
    variant: z.string().max(200).optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    /** The `.md` BODY (the system prompt text), not a file path. */
    prompt: z.string().max(50_000).optional(),
    /** @deprecated Changes nothing; never written. */
    hidden: z.boolean().optional(),
    options: z.record(z.string(), z.any()).optional(),
    color: z.string().max(64).optional(),
    steps: z.number().optional(),
    permission: z.any().optional(),
  })
  .strict();


/**
 * Compile a manifest's declared agents. `manifest` is what the project applies
 * (`usableManifest`); `files` maps each `prompt_file` path to its text. An
 * enabled agent whose prompt file is not in `files` compiles off, and a
 * command whose prompt file is missing is left out: each adds an error to
 * `issues`, which become `manifest_issues`.
 */
export function compileAgentConfig(
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
  issues: ManifestIssue[] = [],
): CompiledAgents {
  return compileManifest(manifest, files, issues);
}

/**
 * Compile one selected agent for a restricted session: that agent, the
 * subagents it may start (transitively), and only the commands and extensions
 * those agents enable. A selected agent that is missing, off, or without its
 * prompt file throws `CompileAgentConfigError`.
 */
export function compileSelectedAgentConfig(
  manifest: Record<string, unknown>,
  agentName: string,
  files: Record<string, string> = {},
  issues: ManifestIssue[] = [],
): CompiledAgents {
  return compileManifest(manifest, files, issues, agentName);
}

/**
 * Top-level `tools` as `project_tools`: the valid name → module entries;
 * `validateManifest` reports the rest. A harness tool's name never compiles:
 * two tools with one name break the model request. Every Kortix tool loads.
 */
function projectTools(tools: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(mapOf<unknown>(tools)).flatMap(([name, file]) => {
      const path = safeToolFile(file);
      const reserved = (HARNESS_TOOL_NAMES as readonly string[]).includes(name) || name.startsWith('pty_');
      return TOOL_NAME_RE.test(name) && !reserved && path ? [[name, path] as const] : [];
    }),
  );
}

/** `agents.<name>.tools` as the map a harness reads (`CompiledAgent.tools`): tool name → visible, `*` for every tool not named. Undefined: every tool. */
function agentToolsMap(value: AgentToolsV3 | undefined): Record<string, boolean> | undefined {
  // `"*"`, `all` and a list that holds `"*"`: every tool.
  if (value === undefined || isEveryGrant(value)) return undefined;
  if (value === 'none') return { '*': false };
  if (Array.isArray(value)) return Object.fromEntries([['*', false], ...value.map((name) => [name, true])]);
  const excluded = excludedNamesV3(value);
  // A shape `validateManifest` rejects (the agent is then off) never throws here.
  return excluded ? Object.fromEntries(excluded.map((name) => [name, false])) : { '*': false };
}

/** Every action of a rule is `deny`: the tool is off, not just filtered by pattern. */
function isBlanketDeny(rule: unknown): boolean {
  if (rule === 'deny') return true;
  if (!rule || typeof rule !== 'object') return false;
  const actions = Object.values(rule as Record<string, unknown>);
  return actions.length > 0 && actions.every((action) => action === 'deny');
}

/**
 * The starter's custom tools are not covered by the built-in permission keys:
 * `pty_*` runs a shell and `memory` writes files, yet OpenCode matches them by
 * their own name, so `bash: deny` / `edit: deny` left both callable (RUN-10).
 * A blanket deny of `bash` or `edit` carries over to the tools that do the
 * same thing. An explicit rule on the tool itself wins.
 */
const SHELL_TOOLS = ['pty_spawn', 'pty_write', 'pty_read', 'pty_kill', 'pty_list'];
const FILE_WRITE_TOOLS = ['memory'];

function denyToolsBehindDeniedPermission(permission: PermissionConfigV2 | undefined): PermissionConfigV2 | undefined {
  if (!permission || typeof permission !== 'object') return permission;
  const out: PermissionConfigObjectV2 = { ...permission };
  const deny = (tools: string[]) => {
    for (const tool of tools) if (out[tool] === undefined) out[tool] = 'deny';
  };
  if (isBlanketDeny(permission.bash)) deny(SHELL_TOOLS);
  if (isBlanketDeny(permission.edit)) deny(FILE_WRITE_TOOLS);
  return out;
}

/**
 * Keys `PermissionConfigObjectV2` recognizes besides `skill`. Used only to
 * expand a bare whole-agent `permission` action into an explicit object when
 * `skills` governance needs to set just the `skill` key — see
 * `applySkillsGovernance`. Kept local (not re-exported) since it's an
 * implementation detail of that expansion, not a schema fact callers need.
 */
const OTHER_PERMISSION_KEYS: readonly string[] = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'task',
  'external_directory',
  'lsp',
  'todowrite',
  'question',
  'webfetch',
  'websearch',
  'doom_loop',
];

/**
 * Set one capability's rule on a permission config. A bare whole-agent action
 * (`permission: allow`) applies to every capability, so it expands into an
 * explicit object first: setting one key must not drop the author's intent for
 * everything else.
 */
function withPermissionRule(
  base: PermissionConfigV2 | undefined,
  key: string,
  rule: PermissionRuleV2,
): PermissionConfigObjectV2 {
  if (base === undefined) return { [key]: rule };
  if (typeof base === 'string') {
    const expanded: PermissionConfigObjectV2 = {};
    for (const other of OTHER_PERMISSION_KEYS) expanded[other] = base as PermissionActionV2;
    expanded[key] = rule;
    return expanded;
  }
  return { ...base, [key]: rule };
}

function mapOf<T>(value: unknown): Record<string, T> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

/** The names a grant set selects from `universe` (`all`, `{ exclude }`), or as listed. Omitted is none. */
function grantedNames(value: unknown, universe: string[]): string[] {
  return grantedNamesV3(value, universe);
}

/**
 * The `permission.skill` rule of a `skills` grant. `{ exclude }` allows `*`
 * and denies each named skill, so a skill added later is on, like `all`.
 */
function skillsRule(value: unknown, universe: string[]): PermissionRuleV2 {
  const excluded = excludedNamesV3(value);
  return excluded ? excludeRule(excluded) : allowlistRule(grantedNames(value, universe));
}

/** `{ exclude }` as a rule: `*` allow, each named one deny. Nothing excluded: `allow`. */
function excludeRule(excluded: string[]): PermissionRuleV2 {
  if (excluded.length === 0) return 'allow';
  return { '*': 'allow', ...Object.fromEntries(excluded.map((name) => [name, 'deny' as const])) };
}

/** An allowlist rule: everything `deny`, then each name `allow`. No names: `deny`. */
function allowlistRule(names: string[]): PermissionRuleV2 {
  if (names.length === 0) return 'deny';
  return { '*': 'deny', ...Object.fromEntries(names.map((name) => [name, 'allow' as const])) };
}

/** The text of a prompt file the caller read, or null (an error added to `issues`) when it is not there. */
function promptText(files: Record<string, string>, path: string, where: string, issues: ManifestIssue[]): string | null {
  if (safeAgentFile(path) && path in files) return files[path]!;
  issues.push({ path: where, message: `prompt file "${path}" is not a readable repository .md file. Create it, or fix the path.`, severity: 'error' });
  return null;
}

/** The declared agents any agent may start as subagents: every enabled agent, whatever its `mode`. */
function subagentPool(blocks: Record<string, AgentBlockV3>): string[] {
  return Object.entries(blocks)
    .filter(([, block]) => block.enabled !== false)
    .map(([name]) => name);
}

/**
 * The subagents `name` may start. `all` and `{ exclude }` select from `pool`
 * without `name` itself; a list is taken as written. One pass over the grant,
 * so the compile's cost grows with what it writes, never with agents × agents
 * for a short list.
 */
function grantedSubagents(value: unknown, pool: string[], name: string): string[] {
  const granted = grantedNames(value, pool);
  return Array.isArray(value) && !isEveryGrant(value) ? granted : granted.filter((other) => other !== name);
}

function compileManifest(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
  issues: ManifestIssue[],
  selected?: string,
): CompiledAgents {
  const m = manifest as unknown as ManifestV3;
  const blocks = mapOf<AgentBlockV3>(m.agents);
  const skills = mapOf<string>(m.skills);
  const commands = mapOf<CommandV3>(m.commands);
  const extensions = mapOf<ExtensionV3>(m.extensions);
  const skillNames = [...KORTIX_SKILL_NAMES, ...Object.keys(skills)];
  const commandNames = Object.keys(commands);
  const extensionNames = Object.keys(extensions);
  const pool = subagentPool(blocks);

  let names = Object.keys(blocks);
  if (selected !== undefined) {
    if (!blocks[selected]) throw new CompileAgentConfigError(`Agent "${selected}" is not declared.`, selected);
    if (blocks[selected]!.enabled === false) throw new CompileAgentConfigError(`Agent "${selected}" is disabled.`, selected);
    const reach = new Set([selected]);
    for (const name of reach) {
      for (const sub of grantedSubagents(blocks[name]!.subagents, pool, name)) reach.add(sub);
    }
    names = names.filter((name) => reach.has(name));
  }

  const agent: Record<string, CompiledAgentEntry> = {};
  for (const name of names) {
    agent[name] = compileAgent(name, blocks[name]!, files, issues, {
      skills: skillNames,
      subagents: grantedSubagents(blocks[name]!.subagents, pool, name),
      extensions: extensionNames,
    });
    const network = compiledNetwork(manifest, name);
    if (network && !agent[name]!.disable) agent[name]!.network = network;
  }
  if (selected !== undefined && agent[selected]?.disable) {
    throw new CompileAgentConfigError(`Agent "${selected}" is off. ${manifestIssueSummary(issues.filter((i) => i.severity === 'error' && !i.unknownKey && i.path.startsWith(`agents.${selected}.`)))}`, selected);
  }
  // Only declared agents run: OpenCode's own build/plan/general/explore are off.
  for (const builtin of RUNTIME_BUILTIN_AGENTS) {
    if (!blocks[builtin]) agent[builtin] = { disable: true };
  }

  // Each agent's `commands` grant is read once: command → the agents that run it, in agent order.
  const runnersOf = new Map<string, string[]>();
  for (const name of names) {
    if (agent[name]!.disable) continue;
    for (const command of new Set(grantedNames(blocks[name]!.commands, commandNames))) {
      const runners = runnersOf.get(command);
      if (runners) runners.push(name);
      else runnersOf.set(command, [name]);
    }
  }
  const compiledCommands: NonNullable<CompiledAgentSet['commands']> = {};
  for (const [command, entry] of Object.entries(commands)) {
    const runners = runnersOf.get(command) ?? [];
    if (runners.length === 0) continue;
    const template = entry.prompt ?? promptText(files, entry.prompt_file ?? '', `commands.${command}.prompt_file`, issues);
    if (template === null) continue;
    compiledCommands[command] = {
      ...(entry.description ? { description: entry.description } : {}),
      template,
      agents: runners,
    };
  }

  const used = new Set(names.flatMap((name) => agent[name]!.extensions ?? []));
  // Only pi's implementation compiles: kortix.yaml still accepts an extension's
  // `opencode` module with a deprecation warning, and no session loads it.
  const compiledExtensions = Object.fromEntries(
    Object.entries(extensions)
      .filter(([name]) => used.has(name))
      .map(([name, entry]) => [name, entry.pi === undefined ? {} : { pi: entry.pi }]),
  );
  const tools = projectTools(m.tools);

  const primary = selected ?? (typeof m.default_agent === 'string' ? m.default_agent : undefined);
  const primaryAgent = primary ? agent[primary] : undefined;
  const runnable = primaryAgent && !primaryAgent.disable;
  return {
    schema: 3,
    ...(primaryAgent?.model ? { model: primaryAgent.model } : {}),
    ...(runnable && selected === undefined ? { default_agent: primary } : {}),
    agent,
    ...(Object.keys(tools).length > 0 ? { project_tools: tools } : {}),
    ...(Object.keys(skills).length > 0 ? { skills } : {}),
    ...(Object.keys(compiledCommands).length > 0 ? { commands: compiledCommands } : {}),
    ...(Object.keys(compiledExtensions).length > 0 ? { extensions: compiledExtensions } : {}),
    // Errors only: a warning (e.g. the obsolete `kortix_version`) would put a fix request
    // into every session's system prompt. Warnings reach people through the CLI and the banner.
    ...(issues.some((i) => i.severity === 'error')
      ? { manifest_issues: reportedManifestIssues(issues.filter((i) => i.severity === 'error')) }
      : {}),
  };
}

/** The agent's environment network as the daemon tells it (`CompiledAgent.network`); undefined for open internet. */
function compiledNetwork(manifest: Record<string, unknown>, name: string): CompiledAgent['network'] {
  const resolved = resolveAgentEnvironment(manifest, name);
  const network = resolved?.environment.network;
  if (!resolved || !network || (network.allow === undefined && network.deny === undefined)) return undefined;
  return { environment: resolved.name, ...(network.allow !== undefined ? { allow: network.allow } : {}), ...(network.deny !== undefined ? { deny: network.deny } : {}) };
}

/** One agent block. An agent that is off compiles to `disable` alone: nothing else of it runs. */
function compileAgent(
  name: string,
  block: AgentBlockV3,
  files: Record<string, string>,
  issues: ManifestIssue[],
  /** `skills` and `extensions`: the registered names. `subagents`: the agents this one may start (`grantedSubagents`). */
  universe: { skills: string[]; subagents: string[]; extensions: string[] },
): CompiledAgentEntry {
  if (block.enabled === false) return { disable: true };
  // `mode` is the wire's visibility field (the runtime state lists it): `primary`, else `all`.
  // ponytail: `all`, not omitted, because a daemon built before 2026-12-02 offers only
  // `subagent`/`all` agents to the agent tool; drop it once no such daemon runs.
  const out: CompiledAgentEntry = { mode: block.primary === true || block.mode === 'primary' ? 'primary' : 'all' };
  for (const key of BEHAVIOR_KEYS) {
    if (block[key] !== undefined) (out as Record<string, unknown>)[key] = block[key];
  }
  if (block.prompt !== undefined) out.prompt = block.prompt;
  else if (block.prompt_file !== undefined) {
    const prompt = promptText(files, block.prompt_file, `agents.${name}.prompt_file`, issues);
    if (prompt === null) return { disable: true };
    // An agent file another tool reads too (`.claude/agents/<name>.md`) opens
    // with that tool's frontmatter: its settings, not prompt text. kortix.yaml
    // holds the agent's settings, so the prompt is the body.
    out.prompt = frontmatterBody(prompt);
  }
  const tools = agentToolsMap(block.tools);
  if (tools) out.tools = tools;

  // Omitted permission is `allow`: a tool never waits for an answer unless the agent says `ask`.
  // `"*"` and `all` as an action are `allow`: the harness sees only allow, ask and deny.
  let permission = withPermissionRule(normalizePermissionConfig(block.permission) ?? 'allow', 'skill', skillsRule(block.skills, universe.skills));
  permission = withPermissionRule(permission, 'task', allowlistRule(universe.subagents));
  out.permission = orderPermissionRules(denyToolsBehindDeniedPermission(permission));

  const extensions = grantedNames(block.extensions, universe.extensions);
  if (extensions.length > 0) out.extensions = extensions;
  if (block.codemode !== undefined) out.codemode = block.codemode;
  // A program agent: pi runs the command for each turn in place of a model step (harness/pi/program.ts).
  // A daemon older than program agents ignores `run` and runs a model: that model gets no tool and
  // one line to say, so it cannot act. The current daemon reads neither for a program agent.
  if (typeof block.run === 'string' && block.run.trim()) {
    out.run = block.run.trim();
    const timeout = typeof block.timeout === 'string' ? parseDurationSeconds(block.timeout) : null;
    out.timeout = timeout && timeout > 0 ? Math.min(timeout, AGENT_RUN_TIMEOUT_MAX_SECONDS) : AGENT_RUN_TIMEOUT_DEFAULT_SECONDS;
    out.tools = { '*': false };
    out.prompt = PROGRAM_AGENT_FALLBACK_PROMPT;
  }
  return out;
}

/**
 * A short content hash of a compiled agent config — the thing a session can
 * compare to answer "am I running the latest?".
 *
 * The compiled JSON already exists at every point that matters (boot, push,
 * recompile), so hashing it costs nothing and needs no new storage. Content, not
 * a commit sha: a box's commit can advance without a restart, so a sandbox can
 * report the newest commit while running config compiled days earlier. Two
 * commits that do not touch any
 * agent also produce the same config, and calling that "stale" would send people
 * reloading for nothing.
 *
 * 16 hex chars — enough that a collision is not a practical concern for an
 * equality check, short enough to read in a CLI line.
 */
export function agentConfigEtag(compiled: string | null | undefined): string | null {
  if (!compiled) return null;
  return createHash('sha256').update(compiled).digest('hex').slice(0, 16);
}

/** The agent a session runs: `default` (or none) means `default_agent`. */
/** The concrete agent name: `default` and none are the session layer's "no agent chosen" (sessions.ts), like the runtime's. */
function manifestAgentName(manifest: Record<string, unknown>, agentName?: string | null): string {
  const requested = agentName?.trim();
  return requested && requested !== 'default' ? requested : typeof manifest.default_agent === 'string' ? manifest.default_agent : '';
}

function manifestAgentBlock(manifest: Record<string, unknown>, agentName?: string | null): AgentBlockV3 | undefined {
  return mapOf<AgentBlockV3>(manifest.agents)[manifestAgentName(manifest, agentName)];
}

/**
 * The environment the session agent runs in: its `environment`, else
 * `default_environment`. Null: the Kortix image with open internet. No agent
 * name (or `default`) means `default_agent`.
 */
export function manifestAgentEnvironment(raw: unknown, agentName?: string | null): { name: string; environment: EnvironmentV3 } | null {
  if (!raw || typeof raw !== 'object') return null;
  const manifest = raw as Record<string, unknown>;
  return resolveAgentEnvironment(manifest, manifestAgentName(manifest, agentName));
}

/**
 * An agent's pi packages, in pi's settings shape: each extension it enables
 * that has a pi implementation, in registry order. No agent name (or
 * `default`) means `default_agent`.
 */
export function manifestPiPackages(raw: unknown, agentName?: string | null): unknown[] {
  if (!raw || typeof raw !== 'object') return [];
  const manifest = raw as Record<string, unknown>;
  const extensions = mapOf<ExtensionV3>(manifest.extensions);
  const enabled = new Set(grantedNames(manifestAgentBlock(manifest, agentName)?.extensions, Object.keys(extensions)));
  return Object.entries(extensions).flatMap(([name, entry]) => {
    if (!enabled.has(name) || entry.pi === undefined) return [];
    return [typeof entry.pi === 'string' ? piSettingsSource(entry.pi) : { ...entry.pi, source: piSettingsSource(entry.pi.source) }];
  });
}

/** A pi source in pi's settings shape: a repository path gets the `./` pi reads as "repo-local". */
function piSettingsSource(source: string): string {
  return source.startsWith('npm:') ? source : `./${source}`;
}

/** The agent's `context`; null when it sets none (the daemon's default, `record`). */
export function manifestPiContext(raw: unknown, agentName?: string | null): 'record' | 'summary' | null {
  if (!raw || typeof raw !== 'object') return null;
  return manifestAgentBlock(raw as Record<string, unknown>, agentName)?.context ?? null;
}

/** The agent's `codemode`; null when it sets none (the daemon's default, `on`). */
export function manifestPiCodemode(raw: unknown, agentName?: string | null): 'off' | 'on' | 'only' | null {
  if (!raw || typeof raw !== 'object') return null;
  return manifestAgentBlock(raw as Record<string, unknown>, agentName)?.codemode ?? null;
}

/** What an agent's `workspace` asks the box to prepare after it starts: explicit clones and setup commands. */
export interface SessionWorkspaceSetup {
  repos: Array<{ path: string; sparse?: string[] }>;
  /** Every step as `{ run, cwd? }`; a plain string step becomes `{ run }`. */
  setup: Array<{ run: string; cwd?: string }>;
}

/**
 * The `repos` and `setup` of the session agent's environment, normalized (a repo's path
 * defaults to `/workspace`). Null when it declares neither: nothing is cloned and nothing
 * runs. The validator already refused a bad shape; anything it let through that is not a
 * string is dropped here rather than sent to the box.
 */
export function manifestWorkspaceSetup(raw: unknown, agentName?: string | null): SessionWorkspaceSetup | null {
  const environment = manifestAgentEnvironment(raw, agentName)?.environment;
  if (!environment) return null;
  const { repos, setup } = environment as { repos?: unknown; setup?: unknown };
  const normalizedRepos = (Array.isArray(repos) ? repos : []).flatMap((repo) => {
    if (!repo || typeof repo !== 'object') return [];
    const { path, sparse } = repo as { path?: unknown; sparse?: unknown };
    const at = (typeof path === 'string' && path.trim() ? path.trim().replace(/\/+$/, '') : '') || '/workspace';
    const dirs = Array.isArray(sparse) ? sparse.filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== '') : [];
    return [{ path: at, ...(dirs.length ? { sparse: dirs } : {}) }];
  });
  const commands = (Array.isArray(setup) ? setup : []).flatMap((step): Array<{ run: string; cwd?: string }> => {
    if (typeof step === 'string') return step.trim() ? [{ run: step }] : [];
    if (!step || typeof step !== 'object') return [];
    const { run, cwd } = step as { run?: unknown; cwd?: unknown };
    if (typeof run !== 'string' || !run.trim()) return [];
    return [{ run, ...(typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim() } : {}) }];
  });
  return normalizedRepos.length || commands.length ? { repos: normalizedRepos, setup: commands } : null;
}

/** Every distinct non-empty package list the manifest's agents resolve to: what a merge builds. */
export function manifestPiPackageLists(raw: unknown): unknown[][] {
  if (!raw || typeof raw !== 'object') return [];
  const agents = Object.keys(((raw as Record<string, unknown>).agents as Record<string, unknown> | undefined) ?? {});
  const lists = new Map<string, unknown[]>();
  for (const name of agents.length ? agents : [null]) {
    const list = manifestPiPackages(raw, name);
    if (list.length) lists.set(JSON.stringify(list), list);
  }
  return [...lists.values()];
}

/** What the project at `baseRef` (default branch when absent) applies; null for none or a read failure. */
async function readUsableManifest(project: GitBackedProject, baseRef?: string | null): Promise<Record<string, unknown> | null> {
  const ref = baseRef?.trim() || project.defaultBranch;
  try {
    const found = await (await compileReads(project, ref)).manifest({});
    if (!found) return null;
    const { parsed, issues } = validateManifest(found.content);
    return usableManifest(parsed, issues);
  } catch {
    return null;
  }
}

export async function resolveManifestPiPackageLists(project: GitBackedProject, baseRef?: string | null): Promise<unknown[][]> {
  return manifestPiPackageLists(await readUsableManifest(project, baseRef));
}

/**
 * Observe the manifest a compile read, without a second git round trip. The
 * session env builder uses it to learn `runtime:` from the same read that
 * compiles the agent config.
 */
interface CompileReadOptions {
  onManifest?: (raw: Record<string, unknown>) => void;
  /**
   * Force the manifest read's mirror refresh with the ref-scoped freshness
   * proof: `readManifestFromRepo` proves THIS ref against the remote with one
   * `git ls-remote` and only fetches the whole mirror when the branch moved.
   * A caller that must answer "latest" proves the ref instead of trusting the
   * 60s TTL. Omitted keeps the plain TTL behavior.
   */
  forceRefresh?: MirrorRefresh;
  /**
   * The characters every prompt file of one compile may hold in all. Past it
   * the compile throws `PromptFilesTooLargeError` before it reads more, and
   * compiles nothing. Omitted: no bound but each file's own.
   */
  maxPromptChars?: number;
}

/** Prompt files read at once under `maxPromptChars`: at most this many files past the bound are held. */
const BOUNDED_PROMPT_READS = 8;

/**
 * Compiled configs by the commit they were compiled from. A commit never
 * changes, so an entry is never stale. Session create, restart and open
 * compiled the same commit once each; the company project's config is
 * ~380 KB from ~40 files (2026-10-30).
 */
// replica-local: a cache of immutable per-commit output; a miss recompiles.
const compiledAtCommit = new Map<string, { raw: Record<string, unknown>; compiled: string | null; bytes: number }>();
let compiledAtBytes = 0;
/** Holds the ACTIVE fleet's (project x selection) keys — prod 2026-11-11 ticks
 *  ~30 projects an hour; at 32 every tick evicted and recompiled. Byte-bounded
 *  like the read cache (`MAX_CACHE_BYTES`): 64 MiB of compiled-config strings
 *  per process, so even a working set over 1,000 entries evicts, never grows.
 *  The count bound is the same ladder rung: a working set the fleet fits. */
const COMPILED_AT_COMMIT_MAX = 1_000;
let COMPILED_AT_COMMIT_MAX_BYTES = 64 * 1024 * 1024;

function compiledAt(key: string | null): { raw: Record<string, unknown>; compiled: string | null; bytes: number } | undefined {
  const hit = key ? compiledAtCommit.get(key) : undefined;
  if (hit) {
    // Re-insert: the Map's insertion order is the eviction order.
    compiledAtCommit.delete(key!);
    compiledAtCommit.set(key!, hit);
  }
  return hit;
}

function rememberCompiled(key: string | null, entry: { raw: Record<string, unknown>; compiled: string | null }): void {
  if (!key) return;
  // Byte-accounted like the read cache (UTF-16 strings, 2 bytes/char): the
  // cached strings are tenant-controlled, so the budget, not the count, is
  // the bound that cannot grow with a tenant's config.
  const bytes = (JSON.stringify(entry.raw)?.length + (entry.compiled?.length ?? 0)) * 2;
  const previous = compiledAtCommit.get(key);
  if (previous) compiledAtBytes -= previous.bytes;
  const stored = { ...entry, bytes };
  compiledAtCommit.set(key, stored);
  compiledAtBytes += bytes;
  while (compiledAtCommit.size > COMPILED_AT_COMMIT_MAX || compiledAtBytes > COMPILED_AT_COMMIT_MAX_BYTES) {
    const oldest = compiledAtCommit.keys().next().value!;
    compiledAtBytes -= compiledAtCommit.get(oldest)!.bytes;
    compiledAtCommit.delete(oldest);
  }
}

/** The cache key of a compile from the manifest read `found`, or null when its commit is unknown. */
function commitKey(project: GitBackedProject, found: { commit: string | null; path: string }, selection: string): string | null {
  return found.commit ? [project.projectId, found.commit, found.path, selection].join('\0') : null;
}

/** Test seam: start from a cold cache. */
export function __resetCompiledAtCommitForTests(): void {
  compiledAtCommit.clear();
  compiledAtBytes = 0;
}

/** Test seam: size the byte budget. */
export function __setCompiledAtCommitBudgetForTests(bytes: number): void {
  COMPILED_AT_COMMIT_MAX_BYTES = bytes;
}

/**
 * Every prompt file the manifest names (agents and commands), read at `ref`.
 * A missing file is left out (the compile turns its agent off and names the
 * file in `manifest_issues`); any other read failure throws. Past
 * `maxPromptChars` in all: `PromptFilesTooLargeError`, and no file is read
 * after.
 */
async function readPromptFiles(
  project: GitBackedProject,
  raw: Record<string, unknown>,
  ref: string,
  overlay: Record<string, string> = {},
  maxPromptChars = Infinity,
): Promise<Record<string, string>> {
  const reads = await compileReads(project, ref);
  const paths = new Set<string>();
  for (const block of [...Object.values(mapOf<{ prompt_file?: unknown }>(raw.agents)), ...Object.values(mapOf<{ prompt_file?: unknown }>(raw.commands))]) {
    if (typeof block?.prompt_file === 'string' && safeAgentFile(block.prompt_file)) paths.add(block.prompt_file);
  }
  // One batched object fetch for every prompt file, before the reads: a
  // partial store faults blobs one `git fetch` at a time, and the fetches of
  // one store run serially — the per-file reads would pay one fetch per file
  // (KRTX-4740: a prompt-heavy project's tick paid 40-260 of them, p95 7.9 s).
  // A converted legacy file (in the overlay) reads without the repo.
  await reads.prefetch([...paths].filter((path) => overlay[path] === undefined));
  const files: Record<string, string> = {};
  const queue = [...paths];
  let chars = 0;
  const readNext = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      // A converted legacy file: the prompt without its frontmatter, or a command moved out of the harness folder.
      let text = overlay[path];
      if (text === undefined) {
        try {
          text = await reads.file(path);
        } catch (err) {
          if (!isRepoFileNotFoundError(err)) {
            // Nobody waits for the rest: the other lanes stop at their next file.
            queue.length = 0;
            throw err;
          }
          continue;
        }
      }
      chars += text.length;
      if (chars > maxPromptChars) {
        queue.length = 0;
        throw new PromptFilesTooLargeError(maxPromptChars);
      }
      files[path] = text;
    }
  };
  await Promise.all(Array.from({ length: reads.lanes(queue.length, maxPromptChars) }, readNext));
  return files;
}

type ManifestRead = NonNullable<Awaited<ReturnType<typeof readManifestFromRepo>>>;

/** The reads of one compile at one ref. */
interface CompileReads {
  /** The manifest file, not parsed yet; null when the version has no manifest file. */
  manifest(options: Pick<CompileReadOptions, 'forceRefresh'>): Promise<ManifestRead | null>;
  /** One file's text; throws `RepoFileNotFoundError` when it is not there. */
  file(path: string): Promise<string>;
  /** Warm the reads of `paths` (git: one batched fetch; the volume has no batch read). */
  prefetch(paths: string[]): Promise<void>;
  /** Prompt files read at once, of `count`, under `maxPromptChars`. */
  lanes(count: number, maxPromptChars: number): number;
}

/** The config seam's reads at a config volume version id. `strictRef`: an unknown version throws, never "no manifest". */
function volumeReads(project: GitBackedProject, source: ConfigSource, at: string): CompileReads {
  return {
    // No manifest on the volume fails closed (`ConfigVolumeNoManifestError`): never a compile with no governance.
    manifest: async () => {
      const found = await source.readManifestAt(at, { strictRef: true });
      if (!found) throw new ConfigVolumeNoManifestError(project.projectId, at);
      return found;
    },
    file: (path) => source.readFile(path, { at }),
    prefetch: async () => {},
    // Each read costs a query and a provider call: bounded whatever the char bound.
    lanes: (count) => Math.min(BOUNDED_PROMPT_READS, count),
  };
}

/** Git at `ref`, exactly as the compile read before the config seam existed. */
function gitReads(project: GitBackedProject, ref: string): CompileReads {
  return {
    manifest: (options) => readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), ref, { forceRefresh: options.forceRefresh }),
    file: (path) => readRepoFile(project, path, ref),
    prefetch: (paths) => prefetchRepoFiles(project, paths, ref),
    // Unbounded, every file is read at once, as before the bound existed.
    lanes: (count, maxPromptChars) => Math.min(Number.isFinite(maxPromptChars) ? BOUNDED_PROMPT_READS : count, count),
  };
}

/** A commit pin: a full or short sha, 7 to 40 lowercase hex characters. */
const COMMIT_SHA = /^[0-9a-f]{7,40}$/;

/** A project as the compile takes it: a `ProjectRow` also carries `metadata`, so the flag costs no query. */
type CompileProject = GitBackedProject & { metadata?: unknown };

/** Where a compile at `ref` reads: see the header. */
async function compileReads(project: CompileProject, ref: string): Promise<CompileReads> {
  if (VOLUME_VERSION_ID.test(ref)) return volumeReads(project, configSourceFor(project), ref);
  if (COMMIT_SHA.test(ref) || !(await configVolumeFlag(project))) return gitReads(project, ref);
  const head = await readConfigHead(project.projectId);
  return head ? volumeReads(project, configSourceFor(project), head) : gitReads(project, ref);
}

/** kortix.yaml at `ref`, not parsed yet. Null when the project has no manifest file; a read failure throws. */
async function findManifestForCompile(project: GitBackedProject, ref: string, options: CompileReadOptions): Promise<ManifestRead | null> {
  return (await compileReads(project, ref)).manifest(options);
}

/**
 * What the project applies from `found`: `usable` (`usableManifest`) and the
 * validator's issues. A YAML syntax error is an issue, not a throw. Runs only
 * on a compile the per-commit cache does not hold: the parse and the checks
 * are the compile's largest cost on the event loop.
 */
function applyManifest(found: ManifestRead, options: CompileReadOptions): { usable: Record<string, unknown>; issues: ManifestIssue[] } {
  // The root text carries line numbers; a merged `imports:` document, and a converted legacy file, have none to give.
  const { parsed, issues } = validateManifest(found.legacy ? parseManifestText(found.content) : found.imports ? found.imports.raw : found.content);
  const usable = usableManifest(parsed, issues);
  options.onManifest?.(usable);
  return { usable, issues };
}

/**
 * Read a project's manifest straight from git + compile it (I/O half). The
 * compiled config, JSON-stringified (the shape `KORTIX_COMPILED_AGENT_CONFIG`
 * carries), or `null` when the project has no manifest file. Manifest content
 * never fails it: what the project applies is compiled and the issues ride in
 * `manifest_issues`. A git read failure throws, so a reload keeps the config
 * the session has instead of a confident "up to date".
 */
export async function resolveCompiledAgentConfigForSession(
  project: GitBackedProject,
  /**
   * The ref this SESSION runs on (`project_sessions.base_ref`), when it differs
   * from the project default.
   *
   * Without it every session compiled from `defaultBranch`, so a session started
   * on a feature branch ran main's agent config from its very first turn — you
   * could edit an agent, push the branch, start a session on it, and watch the
   * agent behave exactly as before. That reads as "the config never reloads",
   * but nothing had gone stale: the branch's config was never read at all.
   *
   * Falls back to the default branch, which is what every caller got before.
   */
  baseRef?: string | null,
  options: CompileReadOptions = {},
): Promise<string | null> {
  const ref = baseRef?.trim() || project.defaultBranch;
  const found = await findManifestForCompile(project, ref, options);
  if (!found) return null;
  const key = commitKey(project, found, '*');
  const hit = compiledAt(key);
  if (hit) {
    options.onManifest?.(hit.raw);
    return hit.compiled;
  }
  const { usable, issues } = applyManifest(found, options);
  // Every file is read at the commit the manifest came from: a sha read
  // needs no mirror fetch, and all files come from one commit.
  const compiled = JSON.stringify(compileAgentConfig(usable, await readPromptFiles(project, usable, found.commit ?? ref, found.legacy?.overlay, options.maxPromptChars), [...issues]));
  rememberCompiled(key, { raw: usable, compiled });
  return compiled;
}

/**
 * Resolve one selected agent for a restricted session. A project without a
 * manifest, and a selected agent that is missing or off, throw
 * `CompileAgentConfigError` naming the cause.
 */
export async function resolveSelectedAgentConfigForSession(
  project: GitBackedProject,
  agentName: string,
  baseRef?: string | null,
  options: CompileReadOptions = {},
): Promise<string> {
  const ref = baseRef?.trim() || project.defaultBranch;
  const found = await findManifestForCompile(project, ref, options);
  if (!found) {
    throw new CompileAgentConfigError(
      `Project ${project.projectId} has no manifest for selected-agent compilation.`,
      agentName,
    );
  }
  const key = commitKey(project, found, `agent:${agentName}`);
  const hit = compiledAt(key);
  if (hit?.compiled) {
    options.onManifest?.(hit.raw);
    return hit.compiled;
  }
  const { usable, issues } = applyManifest(found, options);
  const block = mapOf<AgentBlockV3>(usable.agents)[agentName];
  if (!block || block.enabled === false) {
    // Unknown keys are ignored at run time: they never explain why an agent is off.
    const errors = issues.filter((i) => i.severity === 'error' && !i.unknownKey);
    const own = errors.filter((i) => i.path === `agents.${agentName}` || i.path.startsWith(`agents.${agentName}.`));
    const cause = own.length > 0 ? own : errors;
    throw new CompileAgentConfigError(
      `Agent "${agentName}" is ${block ? 'off' : 'not declared'}. ${manifestIssueSummary(cause)}`.trim(),
      agentName,
    );
  }
  // Read at the manifest's own commit, as the full compile does.
  const compiled = JSON.stringify(compileSelectedAgentConfig(usable, agentName, await readPromptFiles(project, usable, found.commit ?? ref, found.legacy?.overlay, options.maxPromptChars), [...issues]));
  rememberCompiled(key, { raw: usable, compiled });
  return compiled;
}
