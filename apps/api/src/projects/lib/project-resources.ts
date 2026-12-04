/**
 * Project resource registry + per-resource list filtering.
 *
 * Agents and skills are declared in kortix.yaml (`agents:`, `skills:` → a
 * folder holding SKILL.md), so their stable identity is:
 *   - agent  → its `name` (also what service_accounts.agent_name keys on);
 *   - skill  → its directory `slug` (derived from the SKILL.md path), which is
 *     stable even when the display name changes.
 *
 * `iam_resource_grants.resource_id` keys on exactly these ids. This module is the
 * one place that maps a ProjectConfigSummary → those ids, so the grant-validation
 * routes, the picker the UI renders, and the list-filter all agree on the key.
 */
import type { ProjectConfigSummary } from '../git/types';
import { actorSeesEveryObject, filterAccessibleObjects, hasAnyResourceGrants } from '../../iam';
import { actorForToken } from '../../iam/actor';
import { loadProjectConfig } from '../git';
import { configReaderAt } from '../config-source';
import type { ProjectFileEntry } from '../git/types';
import { canonicalTreePath, refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from './git';
import { declaredResourcesAt, type DeclaredResources } from './resource-config-at';
import { savedProjectConfig } from '../config-summary/service';
import { ttlMemo } from '../../shared/ttl-memo';
import { errorMessage } from '../../shared/error-message';
import { logger } from '../../lib/logger';

/**
 * Load a project's config WITH its repo file list: a registered skill's
 * description is read only when its SKILL.md is in that list. Every resource
 * path (the grant picker, the visibility denier) must go through this. A
 * workspace served from its config volume reads the volume head
 * (`configReaderAt`), and no git.
 */
export async function loadConfigWithFiles(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean } = {},
): Promise<ProjectConfigSummary> {
  // The saved config summary first: no credential, no git. It is served only
  // at the proven tip, so a forced refresh skips it and reads the branch.
  if (!opts.forceRefresh) {
    const saved = await savedProjectConfig(row);
    if (saved) return saved.config;
  }
  // One store decision for every read below. Git resolves its credential
  // first, as before: a disconnected repository still throws here.
  const reader = await configReaderAt(row, row.defaultBranch, { gitAuth: 'eager' });
  // The mirror refreshes on a timer, so a resource committed seconds ago can
  // be missing from it. A caller about to answer "not found" asks for a fresh
  // read first (see the learnings entry "An action endpoint must refresh a
  // replicated mirror before returning 404"). The volume head is never stale.
  // The refresh takes the reader's credential: one resolve, as before P3.7.
  if (reader.gitProject && opts.forceRefresh) await refreshMirror(await reader.gitProject(), true);
  let files: ProjectFileEntry[] = [];
  try {
    files = await reader.listFiles();
  } catch {
    // Repo momentarily unreachable — fall back to manifest-only discovery.
  }
  return loadProjectConfig(row, files, row.defaultBranch, reader);
}

/**
 * How long a project's config (agents/skills) is reused by
 * {@link loadConfigWithFilesCached}.
 *
 * A commit's content is immutable, but this reads at the DEFAULT BRANCH, which
 * moves — so unlike `config-releases/agent-roster.ts` (memoized per commit),
 * this needs an actual TTL for freshness, not just a memory bound. 20s is short
 * enough that a just-pushed agent/skill shows up on the admin's next click, but
 * long enough to collapse the burst of near-simultaneous reads a many-project
 * enumeration (the IAM agent-identity picker) fires against the same handful of
 * frequently-open projects.
 */
export const CONFIG_WITH_FILES_TTL_MS = 20_000;

const configWithFilesMemo = ttlMemo({
  ttlMs: CONFIG_WITH_FILES_TTL_MS,
  keyFn: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => row.projectId,
  loader: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => loadConfigWithFiles(row),
  maxEntries: 5_000,
});

/**
 * Cached read path for {@link loadConfigWithFiles} — never forces a mirror
 * refresh (forceRefresh is a `loadConfigWithFiles` opt-in this wrapper doesn't
 * expose) and answers repeat callers within the TTL window without re-cloning
 * or re-listing the repo. Use this for a read that enumerates MANY projects per
 * request and can tolerate a config up to {@link CONFIG_WITH_FILES_TTL_MS} old
 * (e.g. the IAM agent-identity picker across an account's whole project list).
 * A caller that must see a just-pushed commit (a 404 the file might just have
 * fixed) keeps calling `loadConfigWithFiles` directly.
 */
export function loadConfigWithFilesCached(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
): Promise<ProjectConfigSummary> {
  return configWithFilesMemo(row);
}

export interface ProjectResourceItem {
  /** Stable grant key — agent name / skill slug. */
  id: string;
  /** Display name (may differ from the slug for skills). */
  name: string;
  description: string | null;
}

export interface ProjectResources {
  agents: ProjectResourceItem[];
  skills: ProjectResourceItem[];
}

// `skills/<slug>/SKILL.md`, anywhere in the repository.
const SKILL_SLUG_RE = /(?:^|\/)skills\/(.+?)\/SKILL\.md$/;

/** Stable slug for a skill from its SKILL.md path; falls back to null. */
export function skillSlugFromPath(path: string): string | null {
  const m = SKILL_SLUG_RE.exec(path);
  return m ? m[1] : null;
}

/** Map a loaded project config → the grantable agent/skill resource ids. */
export function projectResourcesFromConfig(config: ProjectConfigSummary): ProjectResources {
  return {
    agents: (config.agents ?? []).map((a) => ({ id: a.name, name: a.name, description: a.description })),
    skills: (config.skills ?? []).map((s) => ({
      id: skillSlugFromPath(s.path) ?? s.name,
      name: s.name,
      description: s.description,
    })),
  };
}

/** Validate a (resourceType, resourceId) against what the project actually has. */
export function projectHasResource(
  config: ProjectConfigSummary,
  resourceType: 'agent' | 'skill',
  resourceId: string,
): boolean {
  const res = projectResourcesFromConfig(config);
  const set = resourceType === 'agent' ? res.agents : res.skills;
  return set.some((r) => r.id === resourceId);
}

/** The request context every resource-access read carries. */
interface ResourceAccessContext {
  userId: string;
  accountId: string;
  projectId: string;
  actingTokenId?: string;
}

/**
 * The agent ids / skill slugs a caller may access: one actor read, then both
 * `filterAccessibleObjects` round-trips together. Agents key on their name,
 * skills on their directory slug — the same ids the grant store keys on.
 */
async function accessibleResourceSets(
  config: DeclaredResources,
  ctx: ResourceAccessContext,
): Promise<{ okAgents: Set<string>; okSkills: Set<string> }> {
  const agentIds = (config.agents ?? []).map((a) => a.name);
  const skillIds = (config.skills ?? []).map((s) => skillSlugFromPath(s.path) ?? s.name);
  const actor = await actorForToken(ctx.userId, ctx.accountId, ctx.actingTokenId);
  const [okAgents, okSkills] = await Promise.all([
    filterAccessibleObjects(actor, ctx.projectId, 'agent', agentIds),
    filterAccessibleObjects(actor, ctx.projectId, 'skill', skillIds),
  ]);
  return { okAgents: new Set(okAgents), okSkills: new Set(okSkills) };
}

/**
 * Return a copy of the config with `agents`/`skills` narrowed to the ones the
 * user may access (per-resource scoping). Owner/admins/SAs see the full lists.
 * One memoized grant load per type — no N×authorize round-trips.
 */
export async function filterConfigResourcesForUser(
  config: ProjectConfigSummary,
  ctx: ResourceAccessContext,
): Promise<ProjectConfigSummary> {
  const { okAgents, okSkills } = await accessibleResourceSets(config, ctx);
  return {
    ...config,
    agents: (config.agents ?? []).filter((a) => okAgents.has(a.name)),
    skills: (config.skills ?? []).filter((s) => okSkills.has(skillSlugFromPath(s.path) ?? s.name)),
  };
}

// ─── Visibility isolation: deny reading the FILES of scoped-out resources ────
// The list-filter above hides ungranted agents/skills from the config, but a
// member could still read the raw markdown via the file routes. This denier
// centralizes "which repo paths is this member scoped out of" so every read
// surface (file content/list/search + the Slack picker) filters consistently —
// the red-team's root-cause fix for route-by-route forgetting.

// The same canonical form the git reads use, so `.//x`, `x/` and `a//x` match `x`.
const trimPath = canonicalTreePath;

/** An agent's own prompt file. A declared agent with none is `kortix.yaml#agents.<name>`. */
function agentFile(path: string | null | undefined): string | null {
  const file = path ? trimPath(path) : '';
  return file.endsWith('.md') && !file.includes('#') ? file : null;
}

export interface ResourceDenier {
  /** true = this repo path belongs to an agent/skill the member is scoped out of. */
  isDenied: (path: string) => boolean;
  /** true = an archive/listing rooted at `subtree` ('' = whole repo) would
   *  INCLUDE a denied file — used to refuse a zip that can't be stripped. */
  containsDenied: (subtree: string) => boolean;
  /** The denied path prefixes/files — for logging. */
  denied: string[];
}

/**
 * Build a denier from an already-loaded config + the member's accessible set.
 * Returns null when nothing is denied (admin/owner/SA, or every resource is
 * accessible) so callers can skip filtering entirely.
 */
export async function denierFromConfig(
  config: DeclaredResources,
  ctx: ResourceAccessContext,
): Promise<ResourceDenier | null> {
  const { okAgents, okSkills } = await accessibleResourceSets(config, ctx);
  return buildResourceDenier(config, okAgents, okSkills);
}

/**
 * PURE — the path-matching core, split out so it's unit-testable without the DB/
 * engine. Given the member's ACCESSIBLE agent names / skill slugs, returns the
 * denier that blocks the files of everything NOT accessible. Returns null when
 * nothing is denied. Skill dirs are matched with a trailing-slash prefix so a
 * sibling whose slug merely prefixes a denied one (`lead-research-v2`) is safe.
 */
export function buildResourceDenier(
  config: DeclaredResources,
  okAgent: Set<string>,
  okSkill: Set<string>,
): ResourceDenier | null {
  // Denied agents → block their own prompt file (`prompt_file`). One without a
  // file only has its block in the shared manifest, which stays readable.
  const deniedExact = new Set<string>();
  for (const a of config.agents ?? []) {
    const file = okAgent.has(a.name) ? null : agentFile(a.path);
    if (file) deniedExact.add(file);
  }
  // Denied skills → block the whole skill directory (SKILL.md + references/…).
  const deniedPrefixes: string[] = [];
  for (const s of config.skills ?? []) {
    const slug = skillSlugFromPath(s.path) ?? s.name;
    if (!okSkill.has(slug)) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1); // ".../skills/<slug>/"
      if (dir) deniedPrefixes.push(dir);
    }
  }

  if (deniedExact.size === 0 && deniedPrefixes.length === 0) return null;
  const isDenied = (path: string) => {
    const p = trimPath(path);
    if (deniedExact.has(p)) return true;
    return deniedPrefixes.some((pre) => p === pre.slice(0, -1) || p.startsWith(pre));
  };
  const containsDenied = (subtree: string) => {
    const root = trimPath(subtree || '');
    if (!root) return true; // whole-repo archive always includes the denied files
    if (isDenied(root)) return true; // the subtree root itself is/under a denied resource
    const under = root + '/';
    for (const d of deniedExact) if (d.startsWith(under)) return true;
    for (const pre of deniedPrefixes) if (pre.startsWith(under)) return true;
    return false;
  };
  return { isDenied, containsDenied, denied: [...deniedExact, ...deniedPrefixes] };
}

/**
 * Route helper: build a denier for the current request, loading the config only
 * when the project actually scopes something (the common case is zero work — two
 * memo hits and out). Returns null = no filtering needed. On a config-load
 * failure with active scoping we log and return null (fail-open here is bounded:
 * the airtight version is the git-proxy tier that stops the files reaching the
 * sandbox at all; /detail degrades identically during the same outage).
 */
export async function resourceDenierForRequest(ctx: ResourceAccessContext & {
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string };
}): Promise<ResourceDenier | null> {
  const scope = await requestScope(ctx);
  return scope && buildResourceDenier(scope.config, scope.okAgents, scope.okSkills);
}

type ScopedRequest = ResourceAccessContext & { row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string } };

/**
 * Does the agent and skill scope apply to this request? Not when the project
 * grants no agent or skill, and not when the caller sees every object
 * (`actorSeesEveryObject`, the gate `filterAccessibleObjects` takes): such a
 * request loads no config and reads no version.
 */
async function scopeApplies(ctx: ResourceAccessContext): Promise<boolean> {
  if (!(await hasAnyResourceGrants(ctx.projectId))) return false;
  return !(await actorSeesEveryObject(await actorForToken(ctx.userId, ctx.accountId, ctx.actingTokenId)));
}

/** The head config and the caller's accessible sets, or null when the scope does not apply (or the config fails to load, as above). */
async function requestScope(ctx: ScopedRequest): Promise<{ config: ProjectConfigSummary; okAgents: Set<string>; okSkills: Set<string> } | null> {
  if (!(await scopeApplies(ctx))) return null;
  return headScope(ctx);
}

/** {@link requestScope} after its gate: the head config load and the accessible sets. */
async function headScope(ctx: ScopedRequest): Promise<{ config: ProjectConfigSummary; okAgents: Set<string>; okSkills: Set<string> } | null> {
  let config: ProjectConfigSummary;
  try {
    config = await loadConfigWithFiles(ctx.row);
  } catch (err) {
    console.warn('[resource-denier] config load failed; skipping file-path scoping', {
      projectId: ctx.projectId,
      error: errorMessage(err),
    });
    return null;
  }
  return { config, ...(await accessibleResourceSets(config, ctx)) };
}

/** The agents and skills a caller is scoped out of, by id: an agent by name, a skill by its slug. */
export interface HiddenResources {
  agent: (name: string) => boolean;
  skill: (slug: string) => boolean;
}

/**
 * The resources {@link resourceDenierForRequest} hides the files of, by id, for
 * a route that names an agent or a skill instead of a path. The same rule: a
 * resource the head config declares and the caller may not access. Null when
 * nothing is hidden.
 */
export async function hiddenResourcesForRequest(ctx: ResourceAccessContext & {
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string };
}): Promise<HiddenResources | null> {
  const scope = await requestScope(ctx);
  if (!scope) return null;
  const agents = new Set((scope.config.agents ?? []).map((a) => a.name).filter((name) => !scope.okAgents.has(name)));
  const skills = new Set((scope.config.skills ?? []).map((s) => skillSlugFromPath(s.path) ?? s.name).filter((slug) => !scope.okSkills.has(slug)));
  if (agents.size === 0 && skills.size === 0) return null;
  return { agent: (name) => agents.has(name), skill: (slug) => skills.has(slug) };
}

/** The most configs {@link resourceDenierAtRef} loads besides the head config: a diff's two ends and their merge base. */
const MAX_VERSION_CONFIGS = 3;

/**
 * {@link resourceDenierForRequest} for a read of the repository at `refs`: a
 * path is denied when the head config or the config at any of `refs` makes it
 * the file of an agent or a skill outside the caller's scope. A prompt file
 * moved or a skill folder renamed since that version is then denied at its old
 * path there too. `refs` is one ref, or a function that lists them (a commit
 * and its first parent), called only when the scope applies to the caller,
 * and at most {@link MAX_VERSION_CONFIGS} distinct ones are loaded. The
 * default branch reads the head config alone. Each other version reads its
 * manifest alone (`declaredResourcesAt`). A config at a ref that fails to load
 * leaves the other deniers, as a head config that fails to load leaves none.
 */
export async function resourceDenierAtRef(
  ctx: ScopedRequest,
  refs: string | (() => Promise<Array<string | null | undefined>>),
): Promise<ResourceDenier | null> {
  if (!(await scopeApplies(ctx))) return null;
  const scope = await headScope(ctx);
  const head = scope && buildResourceDenier(scope.config, scope.okAgents, scope.okSkills);
  const deniers: ResourceDenier[] = head ? [head] : [];
  try {
    const listed = typeof refs === 'string' ? [refs] : await refs();
    const versions = [...new Set(listed.filter((ref): ref is string => !!ref && ref !== ctx.row.defaultBranch))];
    // Each version is one more config read: the list is capped, so no request fans out.
    versions.splice(MAX_VERSION_CONFIGS);
    if (versions.length > 0) {
      let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
      const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
      const atRefs = await Promise.all(versions.map(async (ref) => {
        try {
          return await denierFromConfig(await declaredResourcesAt(ctx.row, ref, git), ctx);
        } catch (err) {
          logger.warn('[resource-denier] config load at ref failed; scoping without it', { projectId: ctx.projectId, error: errorMessage(err) });
          return null;
        }
      }));
      for (const denier of atRefs) if (denier) deniers.push(denier);
    }
  } catch (err) {
    logger.warn('[resource-denier] version list failed; scoping by the head config', { projectId: ctx.projectId, error: errorMessage(err) });
  }
  if (deniers.length <= 1) return deniers[0] ?? null;
  return {
    isDenied: (path) => deniers.some((d) => d.isDenied(path)),
    containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
    denied: deniers.flatMap((d) => d.denied),
  };
}

/** Whether the agent and skill scope applies to this caller (see `scopeApplies`): no config is read. */
export async function resourceScopeApplies(ctx: ResourceAccessContext): Promise<boolean> {
  return scopeApplies(ctx);
}

/** The configs {@link resourceDeniersAtVersions} reads at once. */
const VERSION_CONFIG_READS_AT_ONCE = 4;

/**
 * {@link resourceDenierAtRef} for many versions at once (a list of config
 * versions), failing closed: the head config is read once, and the config at
 * each of `refs` once, at most `max` of them. Null when the scope does not
 * apply to the caller. `head`: the head config's denier (null when it denies
 * no path, or when the head config fails to load, as
 * {@link resourceDenierForRequest}). `at(ref)` answers the denier of a read at
 * that ref (the head config's and the ref's; null when neither denies a
 * path), or `undefined` when the ref's config failed to load or `ref` is past
 * `max`: the caller cannot decide that ref's paths and hides them.
 */
export async function resourceDeniersAtVersions(
  ctx: ScopedRequest,
  refs: string[],
  max: number,
): Promise<{ head: ResourceDenier | null; at: (ref: string) => ResourceDenier | null | undefined } | null> {
  if (!(await scopeApplies(ctx))) return null;
  const scope = await headScope(ctx);
  const head = scope && buildResourceDenier(scope.config, scope.okAgents, scope.okSkills);
  const versions = [...new Set(refs.filter((ref) => !!ref && ref !== ctx.row.defaultBranch))].slice(0, Math.max(0, max));
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const loaded = new Map<string, ResourceDenier | null | undefined>();
  for (let i = 0; i < versions.length; i += VERSION_CONFIG_READS_AT_ONCE) {
    await Promise.all(versions.slice(i, i + VERSION_CONFIG_READS_AT_ONCE).map(async (ref) => {
      try {
        loaded.set(ref, await denierFromConfig(await declaredResourcesAt(ctx.row, ref, git), ctx));
      } catch (err) {
        logger.warn('[resource-denier] config load at a version failed; its paths stay hidden', { projectId: ctx.projectId, error: errorMessage(err) });
        loaded.set(ref, undefined);
      }
    }));
  }
  return {
    head,
    at: (ref) => {
      if (ref === ctx.row.defaultBranch) return head;
      const atRef = loaded.get(ref);
      if (atRef === undefined) return undefined;
      const deniers = [head, atRef].filter((d): d is ResourceDenier => d !== null);
      if (deniers.length <= 1) return deniers[0] ?? null;
      return {
        isDenied: (path) => deniers.some((d) => d.isDenied(path)),
        containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
        denied: deniers.flatMap((d) => d.denied),
      };
    },
  };
}

/** A committed resource mutation must not leave the IAM picker on its old catalog. */
export function invalidateProjectResourceConfig(projectId: string): void {
  configWithFilesMemo.invalidate(projectId);
}
