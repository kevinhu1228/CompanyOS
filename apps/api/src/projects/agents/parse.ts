import { createHash } from 'node:crypto';
import type { ParsedManifest } from '../triggers';
import { logger } from '../../lib/logger';
import { VALID_ACTIONS, toLegacyAction } from '../../iam/actions';
import { isHumanOnlyAction } from '@kortix/shared/workspace-actions';
import { DEFAULT_SANDBOX_SLUG, type EnvironmentNetwork, environmentBuildsImage } from '@kortix/shared/sandbox';
import type { MirrorRefresh } from '../git';
import type { ConfigStoreProject } from '../config-source';
import {
  GRANTABLE_KORTIX_PERMISSIONS as SCHEMA_GRANTABLE_KORTIX_PERMISSIONS,
  DEPRECATED_KORTIX_PERMISSION_ALIASES,
  RETIRED_KORTIX_PERMISSIONS,
  isManifestSyntaxError,
  resolveGrantSet,
  isKortixPermissionGroup,
  SLUG_RE,
  type GrantSetV2,
} from '@kortix/manifest-schema';
import { readAgentBlockV2 } from '../lib/agent-config-v2';
import { agentRunCommand } from './program';
import { projectBuiltinAgents } from '../lib/my-kortix-agent';
import {
  MANIFEST_FILENAME,
  type AgentParseError,
  type AgentSpec,
  type GrantSet,
  type LoadedAgents,
} from './types';

/**
 * The actions an agent's `kortix_permissions` grant may name: every workspace
 * action except HUMAN_ONLY (design.md §3.2 C8), the one set
 * `@kortix/manifest-schema` publishes. The enforcement is `iam/authorize.ts`:
 * grant ∩ ceiling − HUMAN_ONLY for a governed agent, the person's role minus
 * HUMAN_ONLY for an inherited one.
 */
export const GRANTABLE_KORTIX_PERMISSIONS: ReadonlySet<string> = new Set(SCHEMA_GRANTABLE_KORTIX_PERMISSIONS);

/**
 * Pull the manifest's agent declarations (the `agents:` name → block map) out
 * of a parsed manifest. Never throws: a bad entry lands in `errors`.
 */
export function extractAgents(manifest: ParsedManifest): LoadedAgents {
  const filename = manifest.path || MANIFEST_FILENAME;
  const raw = manifest.raw.agents;
  if (raw === undefined || raw === null) {
    return { specs: [], errors: [], defaultAgent: null };
  }
  if (Array.isArray(raw) || typeof raw !== 'object') {
    return {
      specs: [],
      errors: [{ name: '(top-level)', path: filename, error: '`agents` must be a map of agent name → agent block' }],
      defaultAgent: null,
    };
  }

  const specs: AgentSpec[] = [];
  const errors: AgentParseError[] = [];
  const environments = manifest.raw.environments as Record<string, unknown> | undefined;
  const defaultEnvironment = typeof manifest.raw.default_environment === 'string' ? manifest.raw.default_environment.trim() : '';
  for (const [name, block] of Object.entries(raw as Record<string, unknown>)) {
    // With `imports:`, attribute the agent to the file that declares it.
    const result = parseAgentEntry(name, block, manifest.imports?.origins.agents[name] ?? filename, environments, defaultEnvironment);
    if (!result.ok) {
      errors.push(result.error);
      continue;
    }
    specs.push(result.spec);
  }
  specs.sort((a, b) => a.name.localeCompare(b.name));
  errors.sort((a, b) => a.name.localeCompare(b.name));

  const defaultAgentRaw = manifest.raw.default_agent;
  const defaultAgent =
    typeof defaultAgentRaw === 'string' && defaultAgentRaw.trim() ? defaultAgentRaw.trim() : null;
  return { specs, errors, defaultAgent };
}

/**
 * Does the manifest declare this agent at all — the roster every agent-name
 * gate shares (KRTX-2071/KRTX-2535): the `agents:` map, where
 * `readAgentBlockV2`'s ok-but-null block means the name is absent.
 */
function manifestDeclaresAgent(manifest: ParsedManifest, agentName: string): boolean {
  const read = readAgentBlockV2(manifest, agentName);
  return read.ok && read.block !== null;
}

/**
 * The not-declared verdict + message the agent-name gates share: the config
 * GET (404) and the agent model-pin PUT (409). Names the declared agents so a
 * caller can self-correct. `null` = the agent is declared; the caller
 * proceeds. An agent `hidden` from the caller (outside their agent scope)
 * answers as not declared and is not named.
 */
export function agentNotDeclaredError(
  manifest: ParsedManifest,
  agentName: string,
  /** The caller's agent scope: required, so no gate forgets it. `() => false` when nothing is hidden. */
  hidden: (name: string) => boolean,
): { error: string; code: 'agent_not_found' } | null {
  if (!hidden(agentName) && manifestDeclaresAgent(manifest, agentName)) return null;
  const declared = extractAgents(manifest).specs.map((spec) => spec.name).filter((name) => !hidden(name));
  const listed = declared.length > 0 ? declared.join(', ') : 'none';
  return {
    error: `No agent "${agentName}" declared in ${manifest.path || MANIFEST_FILENAME}. Declared agents: ${listed}.`,
    code: 'agent_not_found',
  };
}

/**
 * Read + parse a project's manifest, then extract its agents. Never throws.
 * The roster is the one a running project applies (`runtimeManifest`): an
 * agent with a validation error is `enabled: false`, and `issues` names why.
 *
 * A project with NO manifest committed yet (a blank managed-git project
 * provisioned without `seed_starter:true`) is treated as if
 * `synthesizeBlankManifest` (./triggers.ts) already existed on disk — the
 * SAME synthesized shape `loadManifestForEdit` (lib/triggers.ts) uses on the
 * agent-config WRITE path, so a blank project's first session-create resolves
 * the same declared default the write path already promises.
 *
 * The manifest comes from the project's config store (`configSourceFor`): the
 * config volume for a workspace served from it, git otherwise. Pass a project
 * that carries `metadata` (a `ProjectRow`, or a git project with the row's
 * `metadata`): the store then decides the `config_volume` flag with no query.
 * `forceRefresh` reaches only the git store. A config volume version without a
 * manifest is never the blank manifest (`ConfigVolumeNoManifestError`): it reads
 * as an unreadable manifest, so no agent is declared and every grant is deny-all,
 * and `rethrowReadErrors` rethrows it.
 */
export async function loadProjectAgents(
  project: ConfigStoreProject,
  opts?: { forceRefresh?: MirrorRefresh; rethrowReadErrors?: boolean },
): Promise<LoadedAgents> {
  const { runtimeManifest, synthesizeBlankManifest } = await import('../triggers');
  const { readAccessManifest } = await import('../lib/config-volume-head');
  let manifest: ParsedManifest | null;
  try {
    // A config volume version without a manifest throws here: it fails closed below.
    manifest = await readAccessManifest(project, opts);
  } catch (err) {
    // FAIL CLOSED for callers that asked to. Both failure modes reaching here —
    // an unreadable manifest (rethrown by readManifest) and an unparseable one
    // (parseManifestString throwing) — mean the same thing: we cannot determine
    // this agent's grant. Neither may be laundered into a permissive answer.
    //
    // Swallowing them is a fail-OPEN for the two most common session shapes: an
    // unreadable manifest becomes a synthesized `secrets: 'all'` manifest below,
    // and an unparseable one produces the error-carrying result below, which
    // `grantFromLoadedAgents` resolves to null — i.e. UNRESTRICTED — for the
    // `default` sentinel. See projects/lib/secret-grant.ts.
    //
    // One exception, for every caller: a file that was READ but is not YAML
    // (a duplicate key, a bad indent). Rethrowing it made every session create
    // a 500, including the My Kortix session that fixes the file. It is repair
    // mode instead: no project agent is declared and the error is listed, so
    // every project agent and the `default` sentinel resolve to deny-all
    // (`grantFromLoadedAgents`), and only My Kortix runs, on its platform-owned
    // grant. A file that could not be READ still rethrows.
    const syntaxError = isManifestSyntaxError(err);
    if (opts?.rethrowReadErrors && !syntaxError) throw err;
    return {
      specs: [],
      errors: [{
        name: '(manifest)',
        path: project.manifestPath || MANIFEST_FILENAME,
        error: (err as Error).message || 'Failed to read manifest',
      }],
      defaultAgent: null,
      // A manifest that cannot be read turns nothing on. One that is not YAML
      // runs My Kortix, so it can be fixed.
      builtinAgents: { my_kortix: syntaxError },
      manifest: null,
      ...(syntaxError ? { manifestSyntaxError: (err as Error).message } : {}),
    };
  }
  const applied = runtimeManifest(manifest ?? synthesizeBlankManifest({ manifestPath: project.manifestPath }));
  return {
    ...extractAgents(applied),
    issues: applied.issues,
    // The file's own switch: no manifest committed yet turns nothing on.
    builtinAgents: projectBuiltinAgents(manifest?.raw ?? null),
    // An imported agent can change while the root blob stays identical. Grant
    // provenance must identify the merged policy, not only kortix.yaml.
    manifest: {
      revision: applied.imports
        ? createHash('sha256').update(JSON.stringify(applied.raw)).digest('hex')
        : applied.revision ?? null,
      commit: applied.commit ?? null,
    },
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

interface ParseOk { ok: true; spec: AgentSpec }
interface ParseErr { ok: false; error: AgentParseError }

/**
 * Parse one `agents.<name>` block into an `AgentSpec`. Grants are
 * deny-by-default (`resolveGrantSet(…, 'none')`). `kortix_permissions` actions
 * are still checked against the grantable project-action set here (not just
 * at `kortix validate` time), so a manifest that reached this reader without
 * the CR-merge gate (a raw git push) can't smuggle an ungrantable action into
 * a grant.
 */
function parseAgentEntry(name: string, block: unknown, filename: string, environments?: Record<string, unknown>, defaultEnvironment = ''): ParseOk | ParseErr {
  const err = (message: string): ParseErr => makeAgentError(name, message, filename);

  if (!SLUG_RE.test(name)) {
    return err(`Invalid agent name "${name}" — lowercase letters, digits, dashes, underscores only`);
  }
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return err(`agents.${name} must be a table/object`);
  }
  const row = block as Record<string, unknown>;
  // Only a literal `false` disables (the validator rejects any other value).
  const enabled = row.enabled !== false;
  const model = typeof row.model === 'string' ? row.model : null;
  const run = agentRunCommand(row);
  // The template slug of the agent's `environment`: the environment's name when it builds an
  // image, else the platform image (`default`), which an environment of only network/repos/setup
  // runs on. No `environment`: null, so `default_environment`'s image (the project default) applies.
  const environment = typeof row.environment === 'string' && row.environment.trim() ? row.environment.trim() : null;
  // A name `environments` does not declare is a template made in the dashboard (the validator warns).
  const declared = environment !== null && environments !== undefined && environment in environments;
  const sandbox = environment === null ? null : !declared || environmentBuildsImage(environments?.[environment]) ? environment : DEFAULT_SANDBOX_SLUG;
  // The outbound network of the environment the agent runs in: its own, else `default_environment`'s.
  // Null: open internet. The validator turned off an agent whose environment it dropped.
  const runsIn = environment ?? (defaultEnvironment || null);
  const environmentBlock = runsIn && runsIn !== DEFAULT_SANDBOX_SLUG ? environments?.[runsIn] : undefined;
  const networkValue = environmentBlock && typeof environmentBlock === 'object' ? (environmentBlock as { network?: unknown }).network : undefined;
  const network = networkValue && typeof networkValue === 'object' && !Array.isArray(networkValue) ? (networkValue as EnvironmentNetwork) : null;

  const connectorsResolved = resolveGrantSet(row.connectors, 'none');
  const connectorsRequired = Array.isArray(row.connectors_required)
    ? row.connectors_required.filter((slug): slug is string => typeof slug === 'string')
    : [];
  if (connectorsRequired.length > 0 && connectorsResolved !== 'all') {
    const granted = new Set<string>(connectorsResolved === 'none' ? [] : connectorsResolved);
    const notGranted = connectorsRequired.filter((slug) => !granted.has(slug));
    if (notGranted.length > 0) {
      return err(`agents.${name}.connectors_required must be a subset of connectors — not granted: ${notGranted.join(', ')}`);
    }
  }

  // An action that is not grantable drops out of the list on its own. Failing
  // the entry instead gave the agent an EMPTY grant on every dimension (a
  // prod `kortix` agent lost connectors and secrets over one bad string). The
  // validator still rejects it, so a CR or `kortix validate` names it.
  const kortixRaw = resolveGrantSet(row.kortix_permissions, 'none');
  const kortixResolved = Array.isArray(kortixRaw)
    ? kortixRaw.filter((action) => {
        const problem = validateKortixAction(action);
        if (problem) logger.warn('[agents] ignoring an ungrantable kortix_permissions entry', { agent: name, filename, problem });
        return !problem;
      })
    : kortixRaw;

  const policySets = readAgentPolicySets(row.policy_sets);
  // Only a list names agents: `all` and `{ exclude }` (no array) never let an
  // unattended run start another agent (KRTX-5366).
  const subagents = resolveGrantSet(row.subagents, 'none');
  return {
    ok: true,
    spec: {
      name,
      path: `${filename}#agents.${name}`,
      enabled,
      ...(row.primary === true || row.mode === 'primary' ? { primary: true as const } : {}),
      connectors: toGrantSet(connectorsResolved),
      connectorsRequired,
      ...(policySets ? { policySets } : {}),
      permissions: toGrantSet(kortixResolved),
      // `secrets` maps onto AgentSpec's `env`, which secret scoping
      // (sessions.ts, `agentMayUseEnv`) consumes.
      env: toGrantSet(resolveGrantSet(row.secrets, 'none')),
      apps: toGrantSet(resolveGrantSet(row.apps, 'none')),
      ...(Array.isArray(subagents) && subagents.length > 0 ? { subagents } : {}),
      model,
      ...(run ? { run } : {}),
      sandbox,
      environment: runsIn && runsIn !== DEFAULT_SANDBOX_SLUG ? runsIn : null,
      network,
    },
  };
}

/** The `*` key of a policy-set map: every connector, used when the whole
 *  `policy_sets` value is malformed. Not a valid slug, so it never collides. */
export const ALL_CONNECTORS_POLICY_SET_KEY = '*';

/**
 * `agents.<name>.policy_sets` → connector slug → set name, on a null
 * prototype (a slug such as `constructor` must not read `Object.prototype`).
 *
 * Never invalidates the agent (an invalid agent loses every connector,
 * channel included) and never drops an entry (no entry = base rules = looser).
 * A malformed value becomes the set name `''`, which no connector defines, so
 * the gateway blocks that connector for the agent. A malformed map blocks
 * every connector (`*`). `kortix validate` and the CR gate name the problem.
 */
export function readAgentPolicySets(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const out: Record<string, string> = Object.create(null);
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    logger.warn('[agents] malformed policy_sets: every connector is blocked for this agent');
    out[ALL_CONNECTORS_POLICY_SET_KEY] = '';
    return out;
  }
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    out[slug.trim()] = typeof value === 'string' ? value.trim() : '';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `resolveGrantSet` returns `'none'` as its own sentinel; `AgentSpec`'s grant
 *  fields use `[]` for "deny" (matching `AgentGrant`'s wire shape). */
function toGrantSet(value: GrantSetV2): GrantSet {
  return value === 'none' ? [] : value;
}

/** Returns an error message if the action is not grantable to an agent, else null. */
function validateKortixAction(raw: string): string | null {
  // Either name: `workspace.session.start` is `project.session.start`.
  const action = toLegacyAction(raw);
  if (isKortixPermissionGroup(raw) || GRANTABLE_KORTIX_PERMISSIONS.has(action)) return null;
  // A RENAMED action still resolves — `canonicalizeGrantActions` rewrites it to
  // the live leaf. Accept it here: rejecting it would push the spec into
  // `loaded.errors`, and an agent whose manifest failed to parse is given an
  // EMPTY grant (see grantFromLoadedAgents), which strips every capability it
  // holds over one outdated string.
  if (action in DEPRECATED_KORTIX_PERMISSION_ALIASES) return null;
  // A RETIRED action (its feature is gone) grants nothing; accepted for the same reason.
  if (RETIRED_KORTIX_PERMISSIONS.includes(action)) return null;
  // HUMAN_ONLY grants nothing (authorize refuses it for every agent session);
  // accepted for the same reason, so one entry never empties the grant.
  if (isHumanOnlyAction(action)) return null;
  if (VALID_ACTIONS.has(action)) return null;
  return `\`kortix_permissions\` has unknown action "${raw}" — see kortix validate --scopes (workspace.* or the legacy name)`;
}

function makeAgentError(name: string, message: string, filename: string = MANIFEST_FILENAME): ParseErr {
  return {
    ok: false,
    error: { name, path: `${filename}#agents.${name}`, error: message },
  };
}
