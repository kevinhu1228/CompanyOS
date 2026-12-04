import type { EnvironmentNetwork } from '@kortix/shared/sandbox';
import type { AgentGrant } from '@kortix/db';
import { AgentGrantMap } from '../../iam/agent-grant-map';
import { MY_KORTIX_AGENT_NAME, isMyKortixAgentName } from '@kortix/shared';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { agentMayPerform, canonicalizeGrantActions, canonicalizeGrantConnectors } from '../../iam/agent-scope';
import type { GitBackedProject } from '../git';
import { disabledMyKortixAgentGrant, myKortixAgentGrant, projectBuiltinAgents } from '../lib/my-kortix-agent';
import { RUNTIME_BUILTIN_AGENTS } from '@kortix/manifest-schema';
import { manifestIssueSummary, parseManifestString } from '../manifest-io';
import { extractAgents, loadProjectAgents } from './parse';
import type { AgentSpec, LoadedAgents } from './types';

/**
 * The non-binding agent sentinel. `project_sessions.agent_name` defaults to this
 * literal and NO agent is ever named `default` — the runtime resolves it to
 * the configured `default_agent` (a general-purpose agent). Kept in sync
 * with the proxy's copy (sandbox-proxy/pre-prompt-env-sync.ts).
 */
export const DEFAULT_AGENT_SENTINEL = 'default';

/**
 * Resolve the per-agent grant to stamp onto a session token at birth.
 *
 * Backward-compatible + secure-on-adoption:
 *   - Manifest declares NO `agents` at all → returns `null` (no restriction;
 *     full access, capped at the launching user by the route's own role check).
 *   - Agent IS listed → its declared overlay (connectors + kortix_permissions).
 *   - Project declares `agents` but the agent is NOT listed (or is off) →
 *     default-DENY (no connectors, no secrets, no Kortix permissions).
 *
 * The `∩ launching-user role` is NOT applied here — it's enforced for free at
 * the route layer (the account token resolves to the user, whose role is
 * already checked), so the grant carries the *declared* set. Net effect at a
 * route = userRole ∩ agentGrant.
 */
export async function resolveAgentGrant(
  agentName: string,
  project: GitBackedProject,
): Promise<AgentGrant | null> {
  // `'tip-proof'`, as the per-prompt grant read: the plain TTL read fetched all
  // of a large repo's branches on a process that had not fetched for 60 s, on
  // the session's credential path (`row+tokens` p50 1.1 s on prod, 2026-10-30).
  return grantFromLoadedAgents(agentName, await loadProjectAgents(project, { forceRefresh: 'tip-proof' }));
}

/**
 * Agents every OpenCode runtime reports as `native` (verified against a live
 * sandbox roster, 2026-09-15: build, compaction, explore, general, plan,
 * summary, title).
 */
export const RUNTIME_BUILTIN_AGENT_NAMES: ReadonlySet<string> = new Set([
  'build',
  'compaction',
  'explore',
  'general',
  'plan',
  'summary',
  'title',
]);

/**
 * May `agentName` be the RUNNING agent of a session in this project?
 *
 * A session token's grant follows the agent a prompt names (see
 * `remintGrantForAgentSwitch`). Nothing may put a name on that token that the
 * project does not declare: INC-2026-09-15 wrote `chief-of-staff`, an agent of a
 * DIFFERENT project, onto ~50 session tokens of unrelated projects, and every
 * one of those sessions lost its CLI and connector access.
 *
 *   - `default`, My Kortix (`mykortix`, when the project runs it: `builtinAgents`)
 *     and OpenCode's built-in agents are launchable: none of them is ever
 *     another project's agent. `build`/`plan`/`general`/`explore` are
 *     launchable only when declared.
 *   - A project with no per-agent governance (no specs, no parse errors) keeps
 *     the runtime roster as the authority, unchanged.
 *   - Otherwise the name must be a declared, enabled spec. A manifest that
 *     failed to parse proves nothing and answers `false`.
 *
 * Pure. Exported for tests and for the sandbox proxy.
 */
export function isLaunchableAgentName(agentName: string, loaded: LoadedAgents): boolean {
  const name = agentName.trim();
  if (!name) return false;
  if (name === DEFAULT_AGENT_SENTINEL) return true;
  // My Kortix is launchable only when kortix.yaml sets `builtin_agents.my_kortix: true`.
  if (isMyKortixAgentName(name)) return loaded.builtinAgents?.my_kortix === true;
  // OpenCode shipped these in every runtime and a governed project's picker can
  // still send one. They are the runtime's own, not another project's, so they
  // keep running exactly as before: an undeclared built-in resolves to the
  // deny-all grant in `grantFromLoadedAgents`, never a widening. Only declared
  // agents run: the compiled config disables build/plan/general/explore unless
  // the manifest declares the name.
  const compiledOff = (RUNTIME_BUILTIN_AGENTS as readonly string[]).includes(name);
  if (RUNTIME_BUILTIN_AGENT_NAMES.has(name) && !compiledOff) return true;
  if (loaded.specs.length === 0 && loaded.errors.length === 0) return true;
  return loaded.specs.some((s) => s.name === name && s.enabled);
}

/**
 * The `apps` part of a grant built from a spec: present only when the agent
 * declares at least one App (or `all`). An agent that declares none gets a
 * grant WITHOUT the key, identical to every grant minted before the field
 * existed — `agentMayOpenApp` reads absent as none.
 */
function appsGrantOf(spec: AgentSpec): Pick<AgentGrant, 'apps'> {
  const apps = spec.apps;
  if (apps === 'all') return { apps: 'all' };
  return apps && apps.length > 0 ? { apps: [...apps] } : {};
}

/**
 * The one grant construction from a declared spec: governed
 * (`resolveGovernedAgentGrant`) and ungoverned (`grantFromLoadedAgents`)
 * resolution both build here, so they cannot drift apart again.
 */
function grantFromSpec(agentName: string, spec: AgentSpec): AgentGrant | null {
  // Canonicalize the manifest's spellings here, ONCE, so every gate compares
  // canonical to canonical:
  //   * connectors — a manifest may say `email` or `kortix_email` and both
  //     must mean the same connector (catalog / call / session-create);
  //   * kortix_permissions actions — `project.cr.open` / `project.cr.merge` were
  //     collapsed into the gitops leaves (spec §2.4) and are no longer in the
  //     catalog, so a manifest written before that must be rewritten, not
  //     aliased at every check.
  return canonicalizeGrantActions(
    canonicalizeGrantConnectors({
      agent: agentName,
      permissions: spec.permissions,
      connectors: spec.connectors,
      env: spec.env,
      ...appsGrantOf(spec),
      ...(spec.policySets ? { policySets: spec.policySets } : {}),
      ...(spec.subagents ? { subagents: [...spec.subagents] } : {}),
    }),
  );
}

/**
 * Every declared, enabled agent's grant, by name: what each agent's sessions
 * would receive, with whether the manifest governs its agents and the grant
 * of a `default`-booted session (`AgentGrantMap`). The non-escalation check
 * (iam/agent-grant-ceiling.ts) diffs this before and after a manifest write.
 */
export function grantsByAgent(loaded: LoadedAgents): AgentGrantMap {
  const out: Array<[string, AgentGrant]> = [];
  for (const spec of loaded.specs) {
    // My Kortix's names are reserved: the resolver keys them before any spec, and the validator refuses such a declaration.
    if (isMyKortixAgentName(spec.name)) continue;
    const grant = spec.enabled ? grantFromSpec(spec.name, spec) : null;
    if (grant) out.push([spec.name, grant]);
  }
  // My Kortix runs with the platform's grant when `builtin_agents.my_kortix` is on: one more agent the
  // ceiling compares. `loadProjectAgents` and `grantsOfManifestText` read that switch; `extractAgents` alone does not.
  if (loaded.builtinAgents?.my_kortix === true) {
    const reserved = grantFromLoadedAgents(MY_KORTIX_AGENT_NAME, loaded);
    if (reserved) out.push([MY_KORTIX_AGENT_NAME, reserved]);
  }
  return new AgentGrantMap(out, {
    governed: loaded.specs.length > 0 || loaded.errors.length > 0,
    defaultAgent: loaded.defaultAgent ?? null,
    defaultGrant: grantFromLoadedAgents(DEFAULT_AGENT_SENTINEL, loaded),
  });
}

/**
 * `grantsByAgent` of a manifest's text (the file at some ref). An absent or
 * empty manifest governs nothing. One that does not parse declares no grants
 * and is governed with the default session denied: the runtime default-denies
 * every agent of an unparseable manifest, so this reading never widens.
 */
export function grantsOfManifestText(text: string | null): AgentGrantMap {
  if (!text?.trim()) return new AgentGrantMap([], { governed: false, defaultAgent: null, defaultGrant: null });
  try {
    const manifest = parseManifestString(text);
    // `extractAgents` reads no `builtin_agents`: the switch is read here, as `loadProjectAgents` reads it.
    return grantsByAgent({ ...extractAgents(manifest), builtinAgents: projectBuiltinAgents(manifest.raw) });
  } catch {
    return unreadManifestGrants(new AgentGrantMap([], { governed: false, defaultAgent: null, defaultGrant: null }));
  }
}

/**
 * The grants of a manifest that does not read or does not compile (an
 * import that does not resolve): the per-agent grants its text declares,
 * governed, and the default session denied. The runtime never serves such a
 * version with no restriction, so neither does the ceiling's reading of it.
 */
export function unreadManifestGrants(declared: AgentGrantMap): AgentGrantMap {
  return new AgentGrantMap(declared, {
    governed: true,
    defaultAgent: declared.governance.defaultAgent,
    defaultGrant: { agent: DEFAULT_AGENT_SENTINEL, permissions: [], connectors: [], env: [] },
  });
}

/** Pure resolution rule (no I/O) — see `resolveAgentGrant`. Exported for tests. */
export function grantFromLoadedAgents(agentName: string, loaded: LoadedAgents): AgentGrant | null {
  // The reserved platform coordinator is injected by the platform and is NEVER
  // declared in a project manifest, so manifest resolution cannot answer for it:
  // a governed project falls through to the unlisted default-DENY below, and an
  // ungoverned one returns the UNRESTRICTED null. Both are wrong, and the wrong
  // answers were load-bearing — `remintGrantForAgentSwitch` re-resolves the
  // running agent's grant on EVERY prompt and writes it onto the session's
  // token, so the deny-all overwrote the coordinator's real grant on its first
  // turn (every later `kortix` call then 403'd) and the null made the re-mint
  // refuse the prompt outright. Its grant is platform-owned, at mint and here.
  // A project that does not run My Kortix (no `builtin_agents.my_kortix: true`)
  // strips an existing `mykortix` session of every project action on its next prompt.
  if (isMyKortixAgentName(agentName)) {
    const platform = loaded.builtinAgents?.my_kortix === true ? myKortixAgentGrant() : disabledMyKortixAgentGrant();
    // Repair mode (an unparseable manifest): My Kortix still runs so the file
    // can be fixed, but the project cannot prove what any agent may use — so
    // it receives no project secret, the same fail-closed rule every other
    // agent answers on an error (secret-grant.ts). Permissions and connectors
    // stay person-capped; fixing kortix.yaml needs a write, never a secret.
    return loaded.manifestSyntaxError ? { ...platform, env: [] } : platform;
  }

  // No `agents` parsed and no errors → project hasn't adopted
  // per-agent governance → no restriction (today's behavior).
  if (loaded.specs.length === 0 && loaded.errors.length === 0) return null;

  const spec = loaded.specs.find((s) => s.name === agentName && s.enabled);
  if (spec) {
    return grantFromSpec(agentName, spec);
  }

  // No agent is ever named `default`: a `default`-booted session runs the
  // manifest's `default_agent` (spec §2.1 — "closes trigger seam 7(a)
  // structurally") and gets that agent's grant. With no declared default it is
  // non-binding → null (no restriction, still capped at the launching user's
  // role). Default-denying it stripped EVERY connector from such sessions (the
  // `kortix connectors ls` → [] bug).
  if (agentName === DEFAULT_AGENT_SENTINEL) {
    if (loaded.defaultAgent) {
      const declared = loaded.specs.find((s) => s.name === loaded.defaultAgent && s.enabled);
      if (declared) {
        return grantFromSpec(loaded.defaultAgent, declared);
      }
    }
    // A project locks down its default by setting `default_agent` to a
    // CONCRETE declared agent, which reaches us by that name and gets its
    // (possibly narrow) grant — so this never weakens an intentionally-
    // restricted default. Falling through here means no `default_agent`, or
    // one that doesn't resolve to an enabled spec (a validation-time error the
    // CR-merge gate should already have caught).
    //
    // EXCEPT when the manifest could not be read or parsed. `null` here means
    // NO RESTRICTION (agent-scope.ts), and the mint resolves this grant with
    // `.catch(() => null)` — so an unreadable manifest on a GOVERNED project
    // would hand the session a fully unrestricted token for the life of the
    // sandbox. Never widen on an error: a session that cannot prove what it is
    // allowed to use gets nothing, which is the same rule the secrets path
    // already follows (secret-grant.ts passes rethrowReadErrors for this).
    if (loaded.errors.length > 0) {
      return { agent: agentName, permissions: [], connectors: [], env: [] };
    }
    return null;
  }

  // Governance adopted but this concrete agent is unlisted → default-deny
  // everything, including secrets/env (an unlisted agent receives no project
  // secrets).
  return { agent: agentName, permissions: [], connectors: [], env: [] };
}

/**
 * Does the agent's own grant (the one its session token is minted with) allow
 * repository reads? A session never checks out the repository at boot
 * (2026-11-08); this decides whether its box may receive repository bytes at
 * all: the full config release, every agent's compiled config, the project's
 * template image, and the repository routes. Session create ANDs it with the
 * launching person's `project.file.read`.
 */
export function agentGrantAllowsRepository(agentName: string, loaded: LoadedAgents): boolean {
  return agentMayPerform(canonicalizeGrantActions(grantFromLoadedAgents(agentName, loaded)), PROJECT_ACTIONS.PROJECT_GITOPS_READ);
}

/**
 * The selected agent's environment network without repository I/O. Null: open
 * internet. An agent that is off keeps its network: turning an agent off is an
 * agent edit and must never open its running sandboxes to the internet.
 */
export function networkFromLoadedAgents(agentName: string, loaded: LoadedAgents): EnvironmentNetwork | null {
  return agentSpecFromLoadedAgents(agentName, loaded)?.network ?? null;
}

/** The selected agent's spec, on or off; undefined when the manifest does not declare it. */
export function agentSpecFromLoadedAgents(agentName: string, loaded: LoadedAgents): AgentSpec | undefined {
  const concreteName = agentName === DEFAULT_AGENT_SENTINEL && loaded.defaultAgent ? loaded.defaultAgent : agentName;
  return loaded.specs.find((spec) => spec.name === concreteName);
}

/** Resolve the selected agent's sandbox template without repository I/O. */
export function sandboxFromLoadedAgents(agentName: string, loaded: LoadedAgents): string | null {
  const concreteName =
    agentName === DEFAULT_AGENT_SENTINEL && loaded.defaultAgent
      ? loaded.defaultAgent
      : agentName;
  return loaded.specs.find((spec) => spec.name === concreteName && spec.enabled)?.sandbox ?? null;
}

/**
 * Is this project subject to MANDATORY DECLARED AGENTS enforcement?
 *
 * There is no per-project flag store yet, so subjectness is:
 *   the platform-wide flag OR `project.metadata.require_declared_agents === true`.
 * New projects stamp the metadata flag at creation (see POST /projects/provision);
 * pre-existing projects stay non-subject (and therefore behave exactly as before)
 * until the platform flag flips or they're explicitly migrated.
 */
export function projectRequiresDeclaredAgents(
  projectMetadata: unknown,
  platformFlag: boolean,
): boolean {
  if (platformFlag) return true;
  if (!projectMetadata || typeof projectMetadata !== 'object') return false;
  return (projectMetadata as Record<string, unknown>).require_declared_agents === true;
}

/** A session/trigger was rejected outright because the project requires
 *  declared agents and the requested identity doesn't resolve to one. */
export interface AgentNotDeclaredError {
  ok: false;
  error: string;
  code: 'AGENT_NOT_DECLARED';
}

export type GovernedAgentGrantResult = { ok: true; grant: AgentGrant | null } | AgentNotDeclaredError;

/**
 * Resolve the per-agent grant when the project MAY be subject to mandatory
 * declared agents. Pure (no I/O) — mirrors `grantFromLoadedAgents` for the
 * non-subject case exactly (same lookup, same fallback, byte-for-byte
 * unchanged behavior), so a non-subject project is provably unaffected.
 *
 * When subject:
 *   - a concrete agent name not declared (or off) in `agents` is
 *     REJECTED with an explicit error — never silently resolved to the
 *     permissive null grant `grantFromLoadedAgents` would return for an
 *     ungoverned project, and never silently default-denied-to-running either.
 *   - the `default` sentinel must resolve to the project's declared
 *     `default_agent`; a project with no `default_agent` configured, or one
 *     that doesn't name a declared/enabled agent, is rejected the same way —
 *     this is what closes trigger/spec seam 7(a) structurally (§2.1).
 *     `opts.projectDefaultAgent` (the DB `project.metadata.default_agent`
 *     mirror callers pass in) wins when set; `loaded.defaultAgent` (the
 *     manifest's own top-level `default_agent`) is the fallback, so a project that never separately configured the DB-side
 *     field still resolves the sentinel to what it actually declared in git.
 *
 * Exported for tests. Callers needing the historical `AgentGrant | null`
 * behavior unconditionally should keep using `grantFromLoadedAgents` /
 * `resolveAgentGrant` directly (e.g. the sandbox token mint, which must
 * never widen on a manifest-read hiccup — see session-sandbox.ts).
 */
export function resolveGovernedAgentGrant(
  agentName: string,
  loaded: LoadedAgents,
  opts: { subject: boolean; projectDefaultAgent: string | null },
): GovernedAgentGrantResult {
  if (!opts.subject) {
    return { ok: true, grant: grantFromLoadedAgents(agentName, loaded) };
  }

  const findDeclared = (name: string) => loaded.specs.find((s) => s.name === name && s.enabled);

  if (agentName === DEFAULT_AGENT_SENTINEL) {
    const declaredDefault = opts.projectDefaultAgent ?? loaded.defaultAgent;
    if (!declaredDefault) {
      return {
        ok: false,
        code: 'AGENT_NOT_DECLARED',
        error:
          'This project requires declared agents but has no default_agent configured — ' +
          'set one in the project settings or kortix.yaml before starting a session.',
      };
    }
    const spec = findDeclared(declaredDefault);
    if (!spec) {
      return {
        ok: false,
        code: 'AGENT_NOT_DECLARED',
        error: `This project's default agent "${declaredDefault}" is not declared (or is disabled) in \`agents\` — the "default" sentinel cannot resolve.${offReason(declaredDefault, loaded)}`,
      };
    }
    return {
      ok: true,
      grant: grantFromSpec(declaredDefault, spec),
    };
  }

  const spec = findDeclared(agentName);
  if (!spec) {
    return {
      ok: false,
      code: 'AGENT_NOT_DECLARED',
      error: loaded.specs.some((s) => s.name === agentName)
        ? `Agent "${agentName}" is off in this project's \`agents\` manifest.${offReason(agentName, loaded)}`
        : `Agent "${agentName}" is not declared in this project's \`agents\` manifest — this project requires every session/trigger to name a declared agent.`,
    };
  }
  return { ok: true, grant: grantFromSpec(agentName, spec) };
}

/** Why a declared agent is off: its own validation errors, else the file's. Empty when none is known. Unknown keys are ignored at run time, so they never explain it. */
function offReason(agentName: string, loaded: LoadedAgents): string {
  const issues = (loaded.issues ?? []).filter((issue) => issue.severity === 'error' && !issue.unknownKey);
  const own = issues.filter((issue) => issue.path === `agents.${agentName}` || issue.path.startsWith(`agents.${agentName}.`));
  const summary = manifestIssueSummary(own.length > 0 ? own : issues);
  return summary ? ` ${summary}` : '';
}
