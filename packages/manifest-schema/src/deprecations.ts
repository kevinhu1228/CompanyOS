/**
 * Deprecations: how kortix.yaml stays backward compatible without a version.
 *
 * A key is never removed or repurposed in place. When a shape is replaced, it
 * gets an entry here: an id, the date it was deprecated, one sentence that
 * names the replacement, and `apply`, a rewrite to the latest shape that keeps
 * what the file means. Then:
 *
 *   - Readers apply every rewrite in memory (`validateManifest` returns the
 *     rewritten document as `parsed`), so a running project always reads the
 *     latest shape and the old one keeps working.
 *   - Each rewritten occurrence is a `warning` with `fix: <id>` and the line of
 *     the old key, shown by `kortix validate`, the project banner and the API.
 *   - Writers save the latest shape: `fixManifestText` rewrites the text and
 *     keeps comments (`kortix validate --fix`, every Kortix write).
 *
 * Entries stay: a rewrite is a few lines, and an old file may arrive at any
 * time (a repository import, an old branch). A shape with no rewrite that keeps
 * its meaning is not a deprecation: it stays an error with its replacement
 * named (`RETIRED_*_KEYS` in `./index.v3.ts`).
 */

import { type Document, isMap, isScalar, isSeq, type Node, type Pair, Scalar, type YAMLMap, type YAMLSeq } from 'yaml';
import { parseYamlDocument, TOO_LARGE, yamlTextValue } from './yaml-text';
import { DEPRECATED_KORTIX_PERMISSION_ALIASES, EVERY_GRANT, EVERY_GRANT_KEYS, isEveryGrant, LEGACY_SANDBOX_KEYS, RETIRED_KORTIX_TOOLS } from './constants';

export interface Deprecation {
  /** Stable id, shown as `fix: <id>`. Never reused. */
  id: string;
  /** The date the old shape was deprecated (YYYY-MM-DD). */
  since: string;
  /** The old shape and what replaces it. */
  summary: string;
  /** Rewrite every occurrence to the latest shape, in place. Returns the path of each occurrence. */
  apply(doc: Document): string[];
}

/** One applied rewrite: where the old shape was. */
export interface AppliedFix {
  id: string;
  path: string;
}

/** `agents.<name>` blocks as [name, map] pairs. */
function agentBlocks(doc: Document): Array<[string, YAMLMap]> {
  const agents = doc.get('agents', true);
  if (!isMap(agents)) return [];
  return agents.items.flatMap((pair) => {
    const name = isScalar(pair.key) ? String(pair.key.value) : null;
    return name !== null && isMap(pair.value) ? [[name, pair.value as YAMLMap] as [string, YAMLMap]] : [];
  });
}

type Commented = { commentBefore?: string | null; comment?: string | null; spaceBefore?: boolean };

/** The pair of `map` whose key is `key`; a plain-string key becomes a scalar node so it can hold a comment. */
function pairOf(map: YAMLMap, key: string): Pair<Node, unknown> | undefined {
  const pair = map.items.find((item) => item.key === key || (isScalar(item.key) && item.key.value === key)) as Pair<unknown, unknown> | undefined;
  if (pair && typeof pair.key === 'string') pair.key = new Scalar(pair.key);
  return pair as Pair<Node, unknown> | undefined;
}

/**
 * Delete `key` from `map` and keep the comments written above and beside it:
 * they move to the key `to` when given, else to the next key, else after the map.
 */
function deleteKeepingComments(map: YAMLMap, key: string, to?: string): void {
  const pair = pairOf(map, key);
  if (!pair) return;
  const keyNode = pair.key as Commented;
  const value = pair.value as Commented | null;
  const before = [keyNode.commentBefore, value && typeof value === 'object' ? value.comment : null].filter(Boolean).join('\n');
  const index = map.items.indexOf(pair as never);
  map.delete(key);
  const next = map.items[index] as Pair<unknown, unknown> | undefined;
  const nextKey = next ? (next.key && typeof next.key === 'object' ? next.key : ((next.key = new Scalar(next.key)) as Scalar)) : undefined;
  // The next key takes the deleted key's place, blank line included.
  if (to === undefined && nextKey) (nextKey as Commented).spaceBefore = keyNode.spaceBefore;
  if (!before) return;
  const target = (to !== undefined ? pairOf(map, to)?.key : nextKey) as Commented | undefined;
  if (target) target.commentBefore = [before, target.commentBefore].filter(Boolean).join('\n');
  else (map as Commented).comment = [(map as Commented).comment, before].filter(Boolean).join('\n');
}

/** Move `block.<from>` to `block.<to>` when `<to>` is absent (or holds the same value). */
function renameAgentKey(doc: Document, from: string, to: string, map: (value: unknown) => unknown = (v) => v): string[] {
  const paths: string[] = [];
  for (const [name, block] of agentBlocks(doc)) {
    if (!block.has(from)) continue;
    const value = map(block.toJSON()[from]);
    const existing = block.toJSON()[to];
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(value)) continue; // a conflict stays an error
    if (existing === undefined) block.set(to, doc.createNode(value));
    deleteKeepingComments(block, from, to);
    paths.push(`agents.${name}.${from}`);
  }
  return paths;
}

/** `"*"`, the canonical "every name", as a double-quoted scalar: a bare `*` is a YAML alias. */
export function everyScalar(): Scalar<string> {
  const node = new Scalar('*');
  node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

/** The kortix_permissions entry that lets a session clone and push its own branch. */
const REPOSITORY_READ_GRANT = 'workspace.gitops.read';

/** Add `workspace.gitops.read` to an agent's `kortix_permissions` unless it already holds it ("*" holds everything). */
function grantRepositoryRead(doc: Document, block: YAMLMap): void {
  const current = block.toJSON().kortix_permissions as unknown;
  if (typeof current === 'string' && isEveryGrant(current)) return;
  // Any other string but `none` is not a grant shape: leave it for the validator to name.
  if (typeof current === 'string' && current.trim() !== 'none') return;
  if (Array.isArray(current)) {
    if (current.some((entry) => entry === REPOSITORY_READ_GRANT || entry === 'project.gitops.read')) return;
    const node = block.get('kortix_permissions', true);
    if (isSeq(node)) {
      node.add(doc.createNode(REPOSITORY_READ_GRANT));
      return;
    }
  }
  block.set('kortix_permissions', doc.createNode([REPOSITORY_READ_GRANT]));
}


/** Template keys that keep their name in an environment. `slug` becomes the key; `gpu` never took effect. */
const TEMPLATE_TO_ENVIRONMENT_KEYS = ['name', 'image', 'dockerfile', 'dockerfile_inline', 'entrypoint', 'cpu', 'memory', 'disk', 'container_runtime'];

/** The environment block a `sandbox.templates` entry becomes. */
function environmentFromTemplate(template: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of TEMPLATE_TO_ENVIRONMENT_KEYS) if (template[key] !== undefined && !blankImageSource(key, template[key])) out[key] = template[key];
  if (template.residential_proxy !== undefined && template.residential_proxy !== false) out.network = { residential_proxy: template.residential_proxy };
  return out;
}

/** A blank `image` or `dockerfile` meant "absent" in a template. */
function blankImageSource(key: string, value: unknown): boolean {
  return (key === 'image' || key === 'dockerfile' || key === 'dockerfile_inline') && typeof value === 'string' && !value.trim();
}

/** `network_egress` as it was accepted: declared, never enforced. Any other value stays an error. */
function declaredOnlyEgress(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.version === 1 && v.default === 'deny' && Array.isArray(v.rules) && v.rules.length === 0 && Object.keys(v).every((key) => ['version', 'default', 'rules'].includes(key));
}

/** A name for a new environment that no environment holds yet. */
function freeEnvironmentName(taken: Set<string>, base: string): string {
  for (const candidate of [base, `${base}-env`]) if (!taken.has(candidate)) return candidate;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** The `environments` rewrite (see its entry in `DEPRECATIONS`). */
function rewriteToEnvironments(doc: Document): string[] {
  const root = doc.contents;
  if (!isMap(root)) return [];
  const paths: string[] = [];
  const environmentsNode = (): YAMLMap => {
    if (!doc.has('environments')) doc.set('environments', doc.createNode({}));
    return doc.get('environments', true) as YAMLMap;
  };
  if (doc.has('environments') && !isMap(doc.get('environments', true))) return []; // a broken value stays the validator's
  const taken = new Set<string>(isMap(doc.get('environments', true)) ? (doc.get('environments', true) as YAMLMap).items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key)) : []);
  const declared = (name: string): Record<string, unknown> | undefined => {
    const node = isMap(doc.get('environments', true)) ? (doc.get('environments', true) as YAMLMap).get(name, true) : undefined;
    return isMap(node) ? (node.toJSON() as Record<string, unknown>) : node === null || node === undefined ? (taken.has(name) ? {} : undefined) : undefined;
  };

  // 1. sandbox.templates → environments, sandbox.default → default_environment.
  const sandbox = doc.get('sandbox', true);
  if (isMap(sandbox)) {
    const values = sandbox.toJSON() as Record<string, unknown>;
    const templates = Array.isArray(values.templates) ? (values.templates as unknown[]) : [];
    const stray = Object.keys(values).filter((key) => key !== 'templates' && key !== 'default');
    const collides = templates.some((t) => typeof (t as { slug?: unknown })?.slug === 'string' && taken.has(String((t as { slug: string }).slug).trim()));
    const defaultOk = values.default === undefined || (typeof values.default === 'string' && values.default.trim() !== '');
    if (stray.length === 0 && !collides && defaultOk) {
      // As the runtime read templates: an entry without a string slug is skipped, and the
      // first of two with one slug wins.
      const seen = new Set<string>();
      const seq = sandbox.get('templates', true);
      const items = isSeq(seq) ? (seq as YAMLSeq).items : [];
      // Comments above `templates:` or its first entry go to the first environment.
      const listComment = [(pairOf(sandbox, 'templates')?.key as Commented | undefined)?.commentBefore, (seq as Commented | undefined)?.commentBefore].filter(Boolean).join('\n');
      templates.forEach((template, index) => {
        const rawSlug = template && typeof template === 'object' ? (template as Record<string, unknown>).slug : undefined;
        if (typeof rawSlug !== 'string' || !rawSlug.trim() || seen.has(rawSlug.trim())) return;
        const slug = rawSlug.trim();
        seen.add(slug);
        const node = items[index];
        // Move the entry's own node, so its comments travel with it; a flow or odd entry is rebuilt.
        const value = isMap(node) ? node : doc.createNode(environmentFromTemplate(template as Record<string, unknown>));
        if (isMap(node)) {
          for (const key of node.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key))) {
            if (key === 'residential_proxy') continue;
            if (!TEMPLATE_TO_ENVIRONMENT_KEYS.includes(key) || blankImageSource(key, node.get(key))) node.delete(key);
          }
          const proxy = node.get('residential_proxy', true);
          if (node.has('residential_proxy')) {
            node.delete('residential_proxy');
            if (!(isScalar(proxy) && proxy.value === false)) node.set('network', doc.createNode({ residential_proxy: (proxy as Node | undefined)?.toJSON?.() ?? proxy }));
          }
        }
        const key = new Scalar(slug);
        const carried = [index === 0 ? listComment : '', (node as Commented | undefined)?.commentBefore].filter(Boolean).join('\n');
        if (carried) {
          (key as Commented).commentBefore = carried;
          (node as Commented).commentBefore = undefined;
        }
        environmentsNode().set(key, value);
        taken.add(slug);
      });
      const wanted = typeof values.default === 'string' ? values.default.trim() : '';
      if (wanted && wanted !== 'default' && !doc.has('default_environment')) doc.set('default_environment', wanted);
      deleteKeepingComments(root as YAMLMap, 'sandbox', doc.has('environments') ? 'environments' : undefined);
      paths.push('sandbox');
    }
  }
  if (doc.has('sandbox')) return paths; // a shape this rewrite cannot read stays an error

  // 2. Agents: sandbox / workspace.sandbox → environment; workspace repos+setup → an environment.
  const fallback = typeof doc.get('default_environment') === 'string' ? String(doc.get('default_environment')).trim() : 'default';
  const plans = agentBlocks(doc).flatMap(([name, block]) => {
    const json = block.toJSON() as Record<string, unknown>;
    const workspace = json.workspace;
    if (json.network_egress !== undefined && !declaredOnlyEgress(json.network_egress)) return [];
    if (json.sandbox === undefined && workspace === undefined && json.network_egress === undefined) return [];
    if (workspace !== undefined && (!workspace || typeof workspace !== 'object' || Array.isArray(workspace))) return [];
    const ws = (workspace ?? {}) as Record<string, unknown>;
    if (Object.keys(ws).some((key) => !['sandbox', 'repos', 'setup'].includes(key))) return [];
    const own = typeof ws.sandbox === 'string' ? ws.sandbox.trim() : typeof json.sandbox === 'string' ? json.sandbox.trim() : '';
    if (typeof ws.sandbox === 'string' && typeof json.sandbox === 'string' && ws.sandbox.trim() !== json.sandbox.trim()) return []; // a conflict stays an error
    // An agent that already names its environment: a second machine key is a conflict (an error),
    // but a declared-only `network_egress` beside it still goes.
    if (json.environment !== undefined) {
      if (json.sandbox !== undefined || workspace !== undefined) return [];
      return [{ name, block, base: String(json.environment), named: '', extras: {} }];
    }
    const extras: Record<string, unknown> = {};
    if (ws.repos !== undefined) extras.repos = ws.repos;
    if (ws.setup !== undefined) extras.setup = ws.setup;
    return [{ name, block, base: own || fallback, named: own, extras }];
  });
  const everyAgentBase = new Map<string, string>();
  for (const [name, block] of agentBlocks(doc)) {
    const json = block.toJSON() as Record<string, unknown>;
    const plan = plans.find((p) => p.name === name);
    everyAgentBase.set(name, plan ? plan.base : typeof json.environment === 'string' ? json.environment.trim() : fallback);
  }
  for (const plan of plans) {
    let target = plan.named;
    if (Object.keys(plan.extras).length > 0) {
      const peers = [...everyAgentBase].filter(([, base]) => base === plan.base).map(([name]) => name);
      const same = peers.every((peer) => {
        const other = plans.find((p) => p.name === peer);
        return other !== undefined && JSON.stringify(other.extras) === JSON.stringify(plan.extras);
      });
      const base = plan.base === 'default' ? undefined : declared(plan.base);
      if (plan.base !== 'default' && base === undefined) continue; // the base lives in another file: the validator names it
      if (same && plan.base !== 'default') {
        const node = environmentsNode().get(plan.base, true);
        if (isMap(node)) for (const [key, value] of Object.entries(plan.extras)) if (!node.has(key)) node.set(key, doc.createNode(value));
        if (!isMap(node)) environmentsNode().set(plan.base, doc.createNode({ ...(base ?? {}), ...plan.extras }));
        target = plan.base;
      } else {
        target = freeEnvironmentName(taken, plan.name);
        taken.add(target);
        environmentsNode().set(target, doc.createNode({ ...(base ?? {}), ...plan.extras }));
      }
    }
    // The reserved `default` (the Kortix image) needs no line: it is what an agent without one gets
    // when no `default_environment` is set, and naming it explicitly keeps that meaning otherwise.
    if (target && !(target === 'default' && fallback === 'default')) plan.block.set('environment', target);
    for (const key of ['sandbox', 'workspace', 'network_egress']) {
      if (!plan.block.has(key)) continue;
      deleteKeepingComments(plan.block, key, plan.block.has('environment') ? 'environment' : undefined);
      paths.push(`agents.${plan.name}.${key}`);
    }
  }
  return paths;
}

export const DEPRECATIONS: readonly Deprecation[] = [
  {
    id: 'agent-mode-primary',
    since: '2026-12-02',
    summary: '`mode` is replaced by `primary: true`. Write `primary: true` instead.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        if (block.toJSON().mode !== 'primary') return [];
        const pair = pairOf(block, 'mode')!;
        // In place: the line keeps its position and comments. An explicit `primary` wins over the old line.
        if (block.has('primary')) deleteKeepingComments(block, 'mode', 'primary');
        else {
          (pair.key as Scalar).value = 'primary';
          pair.value = doc.createNode(true);
        }
        return [`agents.${name}.mode`];
      }),
  },
  {
    id: 'agent-mode',
    since: '2026-12-02',
    summary:
      '`mode` is replaced by `primary: true`. Delete this line: an agent without `primary: true` is not shown up front, and every agent can be started by people, triggers, channels and other agents.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        if (!block.has('mode')) return [];
        deleteKeepingComments(block, 'mode');
        return [`agents.${name}.mode`];
      }),
  },
  {
    id: 'agent-hidden',
    since: '2026-12-02',
    summary: '`hidden` changes nothing: an agent without `primary: true` is not shown up front. Delete this line.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        if (!block.has('hidden')) return [];
        deleteKeepingComments(block, 'hidden');
        return [`agents.${name}.hidden`];
      }),
  },
  {
    id: 'drop-kortix-version',
    since: '2026-10-30',
    summary: '`kortix_version` is obsolete: the format has no version. Delete the line.',
    apply: (doc) => {
      if (doc.get('kortix_version') !== 3 || !isMap(doc.contents)) return [];
      deleteKeepingComments(doc.contents as YAMLMap, 'kortix_version');
      return ['kortix_version'];
    },
  },
  {
    id: 'tools-explicit',
    since: '2026-10-27',
    summary: 'an agent without `tools` gets every tool. Write `tools: "*"` (same meaning), or list the tools it needs.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        // A program agent (`run`) calls no tools: `tools` means nothing to it.
        if (block.has('tools') || block.has('run')) return [];
        block.set('tools', everyScalar());
        return [`agents.${name}.tools`];
      }),
  },
  {
    id: 'agent-disable',
    since: '2026-10-21',
    summary: '`disable` is now `enabled` (the opposite value).',
    apply: (doc) => renameAgentKey(doc, 'disable', 'enabled', (value) => value !== true),
  },
  {
    id: 'agent-env',
    since: '2026-10-21',
    summary: "an agent's `env` grant is now `secrets`.",
    apply: (doc) => renameAgentKey(doc, 'env', 'secrets'),
  },
  {
    id: 'agent-kortix-cli',
    since: '2026-10-21',
    summary: '`kortix_cli` is now `kortix_permissions` (same value).',
    apply: (doc) => renameAgentKey(doc, 'kortix_cli', 'kortix_permissions'),
  },
  {
    id: 'agent-connectors-personal',
    since: '2026-10-21',
    summary: '`connectors_personal` is now `connectors_required` (same value).',
    apply: (doc) => renameAgentKey(doc, 'connectors_personal', 'connectors_required'),
  },
  {
    id: 'agent-repository-access',
    since: '2026-10-21',
    summary: '`repository_access: <bool>` is now `workspace: { project_repository: <bool> }`.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        const access = block.toJSON().repository_access;
        if (typeof access !== 'boolean' || block.has('workspace')) return [];
        block.set('workspace', doc.createNode({ project_repository: access }));
        deleteKeepingComments(block, 'repository_access', 'workspace');
        return [`agents.${name}.repository_access`];
      }),
  },
  {
    id: 'agent-workspace-mode',
    since: '2026-10-21',
    summary: '`workspace: branch` and `workspace: runtime` are now `workspace: { project_repository: true | false }`.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        const mode = block.toJSON().workspace;
        if (mode !== 'branch' && mode !== 'runtime') return [];
        block.set('workspace', doc.createNode({ project_repository: mode === 'branch' }));
        return [`agents.${name}.workspace`];
      }),
  },
  {
    id: 'agent-workspace',
    since: '2026-11-08',
    summary:
      "`workspace: { project_repository }`, `workspace: branch | runtime | read` and `repository_access` are obsolete: a session never checks out the repository at boot. `project_repository: true` becomes `workspace.gitops.read` in `kortix_permissions`; clone explicitly with `workspace: { repos: [...] }` or `kortix workspaces clone`.",
    apply: (doc) => {
      // A kortix_version 1 or 2 file is the converter's (./legacy.ts): v2 cloned the
      // repository when the key was omitted, so only the converter reads it right.
      const version = doc.get('kortix_version');
      if (version === 1 || version === 2) return [];
      return agentBlocks(doc).flatMap(([name, block]) => {
        const workspace = block.toJSON().workspace as unknown;
        const access = block.toJSON().repository_access as unknown;
        const legacyString = typeof workspace === 'string';
        const legacyMap = typeof workspace === 'object' && workspace !== null && !Array.isArray(workspace) && 'project_repository' in workspace;
        const hasAccess = block.has('repository_access');
        if (!legacyString && !legacyMap && !hasAccess) return [];
        // `project_repository: true` gave the agent the repository. Its meaning now is the
        // grant that lets the agent clone it; false, `read` and an omitted value grant nothing.
        const repository =
          workspace === 'branch' ||
          (legacyMap && (workspace as { project_repository?: unknown }).project_repository === true) ||
          (!legacyString && !legacyMap && access === true);
        if (repository) grantRepositoryRead(doc, block);
        const paths: string[] = [];
        if (hasAccess) {
          deleteKeepingComments(block, 'repository_access');
          paths.push(`agents.${name}.repository_access`);
        }
        if (legacyString) {
          deleteKeepingComments(block, 'workspace');
          paths.push(`agents.${name}.workspace`);
        } else if (legacyMap) {
          // The current `workspace` map ({ sandbox, repos, setup }) stays; only the old key goes.
          const map = block.get('workspace', true);
          if (isMap(map)) map.delete('project_repository');
          if (!isMap(map) || map.items.length === 0) deleteKeepingComments(block, 'workspace');
          paths.push(`agents.${name}.workspace`);
        }
        return paths;
      });
    },
  },
  {
    id: 'sandbox-templates',
    since: '2026-09-15',
    summary: 'the top-level `sandboxes` list is now `sandbox.templates`.',
    apply: (doc) => {
      const list = doc.get('sandboxes', true);
      if (!isSeq(list) || doc.hasIn(['sandbox', 'templates'])) return [];
      if (!doc.has('sandbox')) doc.set('sandbox', doc.createNode({}));
      if (!isMap(doc.get('sandbox', true))) return [];
      doc.setIn(['sandbox', 'templates'], list);
      deleteKeepingComments(doc.contents as YAMLMap, 'sandboxes');
      return ['sandboxes'];
    },
  },
  {
    id: 'sandbox-singular',
    since: '2026-05-26',
    summary: 'image keys set on `sandbox` itself (the singular `[sandbox]` table) are now one `sandbox.templates` entry, named as `sandbox.default`.',
    apply: (doc) => {
      const sandbox = doc.get('sandbox', true);
      if (!isMap(sandbox)) return [];
      const keys = LEGACY_SANDBOX_KEYS.filter((key) => sandbox.has(key));
      if (keys.length === 0) return [];
      const values = sandbox.toJSON() as Record<string, unknown>;
      const slug = typeof values.slug === 'string' && values.slug.trim() ? values.slug.trim() : 'project';
      const template = Object.fromEntries([['slug', slug], ...keys.filter((key) => key !== 'slug').map((key) => [key, values[key]])]);
      const templates = sandbox.get('templates', true);
      if (isSeq(templates)) {
        if ((templates.toJSON() as Array<{ slug?: unknown }>).some((t) => t?.slug === slug)) return [];
        templates.add(doc.createNode(template));
      } else if (!sandbox.has('templates')) {
        sandbox.set('templates', doc.createNode([template]));
      } else return [];
      for (const key of keys) sandbox.delete(key);
      if (!sandbox.has('default')) sandbox.set('default', slug);
      return ['sandbox'];
    },
  },
  {
    id: 'acp-runtimes',
    since: '2026-07-30',
    summary: '`runtimes` and an agent\'s `runtime` and `agent` keys selected a harness that was removed: every session runs pi. Delete them.',
    apply: (doc) => {
      const paths: string[] = [];
      if (doc.has('runtimes') && isMap(doc.contents)) {
        deleteKeepingComments(doc.contents as YAMLMap, 'runtimes');
        paths.push('runtimes');
      }
      for (const [name, block] of agentBlocks(doc)) {
        for (const key of ['runtime', 'agent']) {
          if (!block.has(key)) continue;
          deleteKeepingComments(block, key);
          paths.push(`agents.${name}.${key}`);
        }
      }
      return paths;
    },
  },
  {
    id: 'permission-renamed',
    since: '2026-10-08',
    summary: 'a renamed Kortix permission in `kortix_permissions` is written with its new name.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) => {
        const list = block.get('kortix_permissions', true);
        if (!isSeq(list)) return [];
        const values = list.toJSON() as unknown[];
        if (!values.some((v) => typeof v === 'string' && v.trim() in DEPRECATED_KORTIX_PERMISSION_ALIASES)) return [];
        const next = [...new Set(values.flatMap((v): unknown[] => (typeof v === 'string' && DEPRECATED_KORTIX_PERMISSION_ALIASES[v.trim()]) ? [...DEPRECATED_KORTIX_PERMISSION_ALIASES[v.trim()]!] : [v]))];
        block.set('kortix_permissions', doc.createNode(next));
        return [`agents.${name}.kortix_permissions`];
      }),
  },
  {
    id: 'tool-retired',
    since: '2026-10-19',
    summary:
      'a retired Kortix tool name does nothing: it is removed from the list, unless the project registers its own tool under that name. ' +
      'For `memory`: agents edit `memory/` with the file tools, and My Kortix remembers each person with `kortix_memory`.',
    apply: (doc) => {
      // `tools.memory: tools/memory.ts` (an ejected copy) keeps `memory` a live project tool.
      const registry = doc.get('tools', true);
      const owned = (name: string) => isMap(registry) && registry.has(name);
      return agentBlocks(doc).flatMap(([name, block]) => {
        const tools = block.get('tools', true);
        const list = isSeq(tools) ? tools : isMap(tools) && isSeq(tools.get('exclude', true)) ? (tools.get('exclude', true) as typeof tools) : null;
        if (!list || !isSeq(list)) return [];
        const before = list.items.length;
        list.items = list.items.filter((item) => !(isScalar(item) && RETIRED_KORTIX_TOOLS.includes(String(item.value)) && !owned(String(item.value))));
        return list.items.length < before ? [`agents.${name}.tools`] : [];
      });
    },
  },
  {
    id: 'environments',
    since: '2026-11-30',
    summary:
      '`sandbox.templates`, `sandbox.default`, an agent\'s `sandbox`, its `workspace` (`sandbox`, `repos`, `setup`) and `network_egress` are now `environments`, `default_environment` and `agents.<name>.environment`. ' +
      'A template becomes the environment of the same name (`residential_proxy` moves under `network`). Repos and setup move into the environment: into the shared one when every agent on it has the same, else into a new environment named after the agent. `network_egress` never took effect and is deleted.',
    apply: rewriteToEnvironments,
  },
];

/**
 * Rewrites of a valid shape to its canonical spelling. Only `--fix` and a
 * legacy conversion apply them (`fixManifestText(text, { canonical: true })`);
 * unlike `DEPRECATIONS`, validate does not warn, a reader keeps the file's
 * value, and an ordinary write (CLI edit, API save) keeps the line, because
 * the old spelling stays valid.
 */
export const CANONICAL_REWRITES: readonly Deprecation[] = [
  {
    id: 'every-grant-star',
    since: '2026-11-05',
    summary: 'every name is written `"*"`; `all` means the same.',
    apply: (doc) =>
      agentBlocks(doc).flatMap(([name, block]) =>
        EVERY_GRANT_KEYS.flatMap((key) => {
          const value = block.get(key, true);
          if (!isScalar(value) || typeof value.value !== 'string' || value.value.trim().toLowerCase() !== 'all') return [];
          // In place, so the line keeps its anchor and its trailing comment.
          value.value = EVERY_GRANT;
          value.type = Scalar.QUOTE_DOUBLE;
          return [`agents.${name}.${key}`];
        }),
      ),
  },
];

/** Apply every deprecation to `doc`, in place. */
export function applyDeprecations(doc: Document): AppliedFix[] {
  return DEPRECATIONS.flatMap((deprecation) => deprecation.apply(doc).map((path) => ({ id: deprecation.id, path })));
}

/**
 * `text` rewritten to the latest shape, comments kept. With `canonical`
 * (`kortix validate --fix`, a legacy conversion) the canonical spellings
 * (`CANONICAL_REWRITES`) are written too; every other writer leaves them
 * alone. Unchanged (the same bytes) when nothing is deprecated or the YAML
 * does not parse. Every line a deprecation does not change keeps its bytes
 * (`keepUnchangedLines`).
 */
export function fixManifestText(text: string, options: { canonical?: boolean } = {}): { text: string; fixed: AppliedFix[] } {
  const doc = parseYamlDocument(text);
  if (doc.errors.length > 0) return { text, fixed: [] };
  const rewrites = options.canonical ? CANONICAL_REWRITES : [];
  const fixed = [...applyDeprecations(doc), ...rewrites.flatMap((rewrite) => rewrite.apply(doc).map((path) => ({ id: rewrite.id, path })))];
  if (fixed.length === 0) return { text, fixed };
  // No folding of long lines, no padding inside `[a, b]`.
  const rendered = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  return { text: keepUnchangedLines(text, rendered), fixed };
}

/**
 * `source` with its content replaced by `desired`, written into the file's own
 * YAML document: every comment and every line the edit does not touch keep
 * their bytes. Deprecated shapes are rewritten first (`fixManifestText`). Null
 * when `source` does not parse or the result would not read as `desired`: the
 * caller then renders `desired` from scratch.
 */
export function rewriteManifestText(source: string, desired: Record<string, unknown>): string | null {
  const healed = fixManifestText(source).text;
  const doc = parseYamlDocument(healed);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  syncNode(doc, doc.contents, desired);
  const text = keepUnchangedLines(healed, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
  const read = parseYamlDocument(text);
  if (read.errors.length > 0 || !sameData(read.toJS(), desired)) return null;
  return text;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Structural equality for YAML data (plain objects, arrays and scalars), as
 * `util.isDeepStrictEqual` decides it for such data. Not `node:util`: the web
 * app bundles this package, a browser gets Next.js's `util` polyfill, which has
 * no `isDeepStrictEqual`, and loading that polyfill runs `Function(...)`, which
 * the web CSP blocks and reports as `eval` on every workspace page.
 */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameData(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

/** Make `node` hold `value`: a map or a list of the same length is synced entry by entry, anything else replaced. */
function syncNode(doc: Document, node: unknown, value: unknown): unknown {
  if (isMap(node) && isPlainObject(value)) {
    // An empty `{}` that gains entries is written as a block; a filled flow map keeps its style.
    if (node.flow && node.items.length === 0 && Object.keys(value).length > 0) node.flow = false;
    for (const pair of [...node.items]) {
      const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
      if (!Object.hasOwn(value, key)) node.delete(pair.key);
    }
    for (const [key, next] of Object.entries(value)) {
      if (next === undefined) continue;
      const pair = node.items.find((item) => (isScalar(item.key) ? String(item.key.value) : String(item.key)) === key);
      if (!pair) node.set(doc.createNode(key), doc.createNode(next));
      else pair.value = syncNode(doc, pair.value, next) as Node;
    }
    // Keep the caller's authoring order, including a renamed key's original position.
    const keys = Object.keys(value);
    node.items.sort((a, b) => keys.indexOf(String(a.key)) - keys.indexOf(String(b.key)));
    return node;
  }
  // An empty `[]` that gains items is written as a block list.
  if (isSeq(node) && Array.isArray(value) && node.items.length === 0 && value.length > 0) return doc.createNode(value);
  if (isSeq(node) && Array.isArray(value) && node.items.length === value.length) {
    node.items = node.items.map((item, index) => syncNode(doc, item, value[index]) as Node);
    return node;
  }
  const current = node && typeof node === 'object' && 'toJSON' in node ? (node as { toJSON: () => unknown }).toJSON() : node;
  if (sameData(current, value)) return node;
  return doc.createNode(value);
}

/** A line without the whitespace the YAML renderer may change in a line it did not edit: runs, and space beside `[]{},:`. */
const lineShape = (line: string) => line.replace(/\s+/g, ' ').replace(/ ?([[\]{},:]) ?/g, '$1').trim();

/** The cells the line-pairing table may hold: 4 Mi (16 MiB). Past it, `rendered` is returned unchanged. */
const MAX_LINE_PAIRS = 4 * 1024 * 1024;

/**
 * `rendered` with each line that matches an original line, apart from
 * whitespace, put back as the original wrote it: a heal changes only the lines
 * it rewrites, not comment spacing or list indentation. The lines are paired
 * in order (longest common subsequence). Equal lines at both ends pair at
 * once, so the table covers only the lines between: an edit changes a few
 * lines of a long file. A middle past `MAX_LINE_PAIRS` cells, and a result
 * that does not read as `rendered` does, return `rendered`.
 */
function keepUnchangedLines(original: string, rendered: string): string {
  const a = original.split('\n');
  const b = rendered.split('\n');
  const as = a.map(lineShape);
  const bs = b.map(lineShape);
  let head = 0;
  while (head < a.length && head < b.length && as[head] === bs[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && as[a.length - 1 - tail] === bs[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  // The table is one array of (n + 1) × (m + 1) cells: the bound is on what it allocates.
  const width = m + 1;
  if ((n + 1) * width > MAX_LINE_PAIRS) return rendered;
  const lcs = new Uint32Array((n + 1) * width);
  const cell = (i: number, j: number) => lcs[i * width + j]!;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = as[head + i] === bs[head + j] ? cell(i + 1, j + 1) + 1 : Math.max(cell(i + 1, j), cell(i, j + 1));
    }
  }
  const out = a.slice(0, head);
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && as[head + i] === bs[head + j]) {
      out.push(a[head + i]!);
      i++;
      j++;
    } else if (i < n && cell(i + 1, j) >= cell(i, j + 1)) i++;
    else out.push(b[head + j++]!);
  }
  for (let k = a.length - tail; k < a.length; k++) out.push(a[k]!);
  const merged = out.join('\n');
  const read = (yaml: string) => {
    const parsed = parseYamlDocument(yaml);
    if (parsed.errors.length > 0) return null;
    const value = yamlTextValue(parsed);
    return value === TOO_LARGE ? null : JSON.stringify(value.value);
  };
  return read(merged) !== null && read(merged) === read(rendered) ? merged : rendered;
}
