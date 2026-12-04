// @ts-check
// The apps/api lint (R0.3 of the API and SDK refactor plan). It freezes the
// counts the refactor removes, so they cannot grow while it runs.
//
// Every rule started from the violations that existed when it was added. They
// are recorded per file and per rule in eslint-suppressions.json (ESLint's
// bulk suppressions). A new violation fails. A suppression the code no longer
// needs fails too, so the counts only shrink: after you fix a violation, run
// `pnpm --filter kortix-api lint:prune` and commit the smaller file.
// Never run `--suppress-all` or `--suppress-rule` to absorb a new violation.
import { dirname, relative, resolve, sep } from 'node:path';
import tseslint from 'typescript-eslint';

const SRC = resolve(import.meta.dirname, 'src');

// A route file, by path, until R4 moves every controller into one layer.
const ROUTE_FILES = ['src/**/routes/**/*.ts', 'src/**/routes.ts', 'src/**/*-routes.ts', 'src/**/router.ts'];
const QUERIES_IN_SERVICES = 'A route calls a service. Queries live in services.';
/** `no-restricted-imports` options for a route file. */
const NO_QUERIES = {
  paths: [
    { name: 'drizzle-orm', message: QUERIES_IN_SERVICES },
    { name: '@kortix/db', message: QUERIES_IN_SERVICES },
  ],
  patterns: [{ group: ['drizzle-orm/*', '@kortix/db/*'], message: QUERIES_IN_SERVICES }],
};
/** A `no-restricted-imports` pattern for shared channel code: the platform folders and their sibling files (`slack-webhook.ts`, `resend-email-api.ts`, …). */
const NO_PLATFORM = {
  group: ['../slack*', '../teams*', '../telegram*', '../discord*', '../email*', '../resend*', '../phone*'],
  message: 'Shared channel code names no platform. The platform adapter registers its port.',
};

/**
 * The layer of a module path, lowest first: 0 shared (lib/, shared/,
 * config.ts, types.ts), 1 services (everything else), 2 http (route files,
 * and the index.ts at the top of each domain, which mounts its routes), 3 app (the
 * composition roots: index.ts for the API, worker.ts for the worker). A module imports its own layer or a lower one.
 * null: outside src/.
 * @param {string} abs
 */
export function layerOf(abs) {
  const rel = relative(SRC, abs).split(sep).join('/').replace(/\.ts$/, '');
  if (rel.startsWith('..')) return null;
  // workspaces/rows: the account and project row handles. It imports only
  // drizzle, @kortix/db and shared/db, so shared/ modules can read rows.
  if (/^(lib|shared)\//.test(rel) || rel === 'config' || rel === 'types' || rel === 'workspaces/rows') return 0;
  if (['index', 'worker', 'app', 'bootstrap', 'http-middleware'].includes(rel)) return 3;
  if (/(^|\/)routes(\/|$)|(^|\/)(router|[^/]*-routes)$|^[^/]+\/index$/.test(rel)) return 2;
  return 1;
}
const LAYER_NAMES = ['shared', 'services', 'http', 'app'];

/** @type {import('eslint').Rule.RuleModule} */
const layers = {
  meta: {
    type: 'problem',
    messages: {
      upward:
        'A {{from}} module imports the {{to}} layer. Layers, lowest first: shared (lib/, shared/, config, types) → services → http (route files, domain index.ts) → app. Import only your own layer or a lower one.',
    },
    schema: [],
  },
  create(context) {
    const from = layerOf(context.filename);
    /** @param {any} source */
    const check = (source) => {
      if (from === null || typeof source?.value !== 'string' || !source.value.startsWith('.')) return;
      const to = layerOf(resolve(dirname(context.filename), source.value));
      if (to !== null && to > from) {
        context.report({ node: source, messageId: 'upward', data: { from: LAYER_NAMES[from], to: LAYER_NAMES[to] } });
      }
    };
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
    };
  },
};

/**
 * True when `abs` is a module inside src/projects/ other than its two public
 * entry points: index.ts (route registration + surface) and surface.ts.
 * @param {string} abs
 */
function isProjectsDeepPath(abs) {
  const rel = relative(SRC, abs).split(sep).join('/').replace(/\.ts$/, '');
  return rel.startsWith('projects/') && rel !== 'projects/index' && rel !== 'projects/surface';
}

/** @type {import('eslint').Rule.RuleModule} */
const projectsSurface = {
  meta: {
    type: 'problem',
    messages: {
      deep: "A module outside projects/ imports '{{path}}'. Import from 'projects' (index.ts) or 'projects/surface' instead, and add the name to projects/surface.ts when it is missing.",
    },
    schema: [],
  },
  create(context) {
    // projects/ reaches its own files freely.
    if (relative(SRC, context.filename).split(sep).join('/').startsWith('projects/')) return {};
    /** @param {any} source */
    const check = (source) => {
      if (typeof source?.value !== 'string' || !source.value.startsWith('.')) return;
      if (isProjectsDeepPath(resolve(dirname(context.filename), source.value))) {
        context.report({ node: source, messageId: 'deep', data: { path: source.value } });
      }
    };
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
    };
  },
};

/** The `@kortix/db` tables only the workspaces store reads and writes. */
const WORKSPACE_STORE_TABLES = new Set(['accounts', 'projects', 'workspaces']);

/**
 * `kortix-api/workspace-store-only` (Workspaces design.md §3.2 C2): only
 * src/workspaces/ imports the `accounts`, `projects` and `workspaces` tables
 * from `@kortix/db`, statically or through `await import('@kortix/db')`.
 * Everyone else reads rows through the read-only handles of
 * `workspaces/rows.ts` (`projectsView`, `accountsView`) and writes them through
 * its functions (`updateProjectRows`, `insertAccountRow`, …). No suppression:
 * Release 2 swaps the tables under these functions.
 * @type {import('eslint').Rule.RuleModule}
 */
const workspaceStoreOnly = {
  meta: {
    type: 'problem',
    messages: {
      table:
        "Import '{{name}}' from @kortix/db only inside src/workspaces/. Read rows through 'workspaces/rows' (projectsView, accountsView), write them through its functions, and read workspace identity through 'workspaces/surface' (design.md §3.2 C2).",
    },
    schema: [],
  },
  create(context) {
    if (relative(SRC, context.filename).split(sep).join('/').startsWith('workspaces/')) return {};
    /** @param {any} source */
    const fromDb = (source) => source?.value === '@kortix/db' || source?.value === '@kortix/db/schema';
    /** @param {any} node @param {string | undefined} name */
    const check = (node, name) => {
      if (name && WORKSPACE_STORE_TABLES.has(name)) context.report({ node, messageId: 'table', data: { name } });
    };
    return {
      ImportDeclaration: (/** @type {any} */ node) => {
        if (!fromDb(node.source)) return;
        for (const spec of node.specifiers) if (spec.type === 'ImportSpecifier') check(spec, spec.imported?.name);
      },
      ExportNamedDeclaration: (/** @type {any} */ node) => {
        if (!fromDb(node.source)) return;
        for (const spec of node.specifiers) check(spec, spec.local?.name);
      },
      // `const { projects } = await import('@kortix/db')`
      'VariableDeclarator[id.type="ObjectPattern"]': (/** @type {any} */ node) => {
        const init = node.init?.type === 'AwaitExpression' ? node.init.argument : node.init;
        if (init?.type !== 'ImportExpression' || !fromDb(init.source)) return;
        for (const prop of node.id.properties) if (prop.type === 'Property') check(prop, prop.key?.name);
      },
      // `(await import('@kortix/db')).projects`
      'MemberExpression[object.type="AwaitExpression"][object.argument.type="ImportExpression"]': (/** @type {any} */ node) => {
        if (fromDb(node.object.argument.source)) check(node, node.property?.name);
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const replicaLocal = {
  meta: {
    type: 'problem',
    messages: {
      missing:
        "Module-level empty {{kind}}: this state exists once per API replica, and prod runs 3. Keep shared state in the database, or state why one replica's copy is correct in a comment above it that starts with 'replica-local:'.",
    },
    schema: [],
  },
  create(context) {
    /** @param {any} statement @param {any} declaration */
    const check = (statement, declaration) => {
      for (const declarator of declaration.declarations) {
        const init = declarator.init;
        if (init?.type !== 'NewExpression' || init.callee.type !== 'Identifier') continue;
        if (init.callee.name !== 'Map' && init.callee.name !== 'Set') continue;
        // `new Set(['a', 'b'])` is a constant lookup table. An empty one is filled at runtime.
        if (init.arguments.length > 0) continue;
        if (context.sourceCode.getCommentsBefore(statement).some((c) => c.value.includes('replica-local:'))) continue;
        context.report({ node: declarator, messageId: 'missing', data: { kind: init.callee.name } });
      }
    };
    return {
      'Program > VariableDeclaration': (/** @type {any} */ node) => check(node, node),
      'Program > ExportNamedDeclaration > VariableDeclaration': (/** @type {any} */ node) => check(node.parent, node),
    };
  },
};

/**
 * The tables whose lifecycle status has one owner module. A status write
 * anywhere else is a blind write that loses races: it reads the row, checks
 * the status in code, then writes `WHERE id = ?`. The owner writes through
 * named `{ from, to }` transitions (`shared/status-transition.ts`), one
 * compare-and-set each. Path: the owner's file, relative to src/.
 * @type {Record<string, string[]>}
 */
export const GUARDED_STATUS_OWNERS = {
  projectSessions: ['projects/session-lifecycle/status-transitions.ts'],
  sessionSandboxes: ['projects/session-lifecycle/status-transitions.ts'],
  changeRequests: ['projects/change-requests.ts'],
  projectAccessRequests: ['projects/lib/access-requests.ts'],
  reviewItems: ['projects/review-items.ts'],
  captureEnrollments: ['capture/enrollment.ts'],
  connectorConnections: ['connectors/connection-status.ts'],
  appRuntimes: ['apps/runtime-status.ts'],
  accountDeletionRequests: ['billing/repositories/account-deletion.ts'],
  enterpriseContracts: ['billing/services/enterprise-contracts.ts'],
};

/** @type {import('eslint').Rule.RuleModule} */
const guardedStatus = {
  meta: {
    type: 'problem',
    messages: {
      blind:
        "A `status` write on {{table}} outside its owner ({{owners}}). Call the owner's named transition: one compare-and-set (`WHERE status IN (from)`) that reports a lost race (shared/status-transition.ts).",
    },
    schema: [],
  },
  create(context) {
    const rel = relative(SRC, context.filename).split(sep).join('/');
    return {
      /** `<x>.update(<table>).set({ status: ... })` */
      'CallExpression[callee.property.name="set"]'(/** @type {any} */ node) {
        const update = node.callee.object;
        if (update?.type !== 'CallExpression' || update.callee?.property?.name !== 'update') return;
        const table = update.arguments[0];
        if (table?.type !== 'Identifier' || !(table.name in GUARDED_STATUS_OWNERS)) return;
        const owners = GUARDED_STATUS_OWNERS[/** @type {keyof typeof GUARDED_STATUS_OWNERS} */ (table.name)];
        if (owners.includes(rel)) return;
        const set = node.arguments[0];
        if (set?.type !== 'ObjectExpression') return;
        const status = set.properties.find(
          (/** @type {any} */ p) => p.type === 'Property' && (p.key?.name === 'status' || p.key?.value === 'status'),
        );
        if (status) context.report({ node: status, messageId: 'blind', data: { table: table.name, owners: owners.join(', ') } });
      },
    };
  },
};

/**
 * The git readers of workspace config, by exported name. A config path goes
 * through each of them (kortix.yaml and what it imports, agents/, skills/,
 * prompts, workflows/, tools/, eval tasks, Dockerfiles, connector specs).
 * - `readManifestFromRepo`, `readManifest`: the manifest.
 * - `readRepoFile`, `readRepoFileBytes`, `listRepoFiles`, `listRepoDirectory`: git file reads.
 * - `prefetchRepoFiles`: warms the object store for the reads above.
 * - `archiveRepoSubtree`, `grepRepoFiles`, `searchRepoFileNames`, `getFileHistory`:
 *   the file routes (`routes/project-files.ts`). They serve any path, so they
 *   serve config paths too. Plan task P3.8 moves them.
 * Not listed: `findLastGoodManifestCommit` (its only caller is `manifest-io.ts`,
 * a home) and `materializeRepoContext` (its callers are tests).
 */
const GIT_CONFIG_READERS = new Set([
  'readManifestFromRepo',
  'readManifest',
  'readRepoFile',
  'readRepoFileBytes',
  'listRepoFiles',
  'listRepoDirectory',
  'prefetchRepoFiles',
  'archiveRepoSubtree',
  'grepRepoFiles',
  'searchRepoFileNames',
  'getFileHistory',
]);

/**
 * The modules that may use a git config reader (paths relative to src/): the
 * config store seam, the two files that define the readers, and the two
 * barrels that only re-export them (`projects/git.ts`, and `projects/triggers.ts`
 * with its `export * from './manifest-io'`).
 */
const GIT_CONFIG_READER_HOMES = [
  'projects/config-source/',
  'projects/git/files.ts',
  'projects/manifest-io.ts',
  'projects/git.ts',
  'projects/triggers.ts',
];

/** The modules that export the readers (path without extension, relative to src/), for `export *` outside a home. */
const GIT_CONFIG_READER_MODULES = new Set(['projects/git/files', 'projects/manifest-io', 'projects/git', 'projects/triggers']);

/**
 * `kortix-api/git-config-read` (Config Volume Plan P0.5): only the config
 * store seam (`projects/config-source/`) reads workspace config from git. A
 * workspace keeps its config in a store that is not always git, so a caller
 * reads through `configSourceFor(project)`.
 *
 * The rule flags a USE of a binding that came from a git reader, not a call by
 * name: the seam's `ConfigSource` has a method `readManifest`, and
 * `source.readManifest()` is allowed. Outside the homes it flags, one count per use:
 * - a use of an imported reader (a call, or a value: `{ read: readRepoFile }`, `[p].map(readManifest)`),
 *   under its own name or an alias (`import { readRepoFile as x }`);
 * - a member use of a reader on a namespace import or a dynamic-import binding
 *   (`files.readRepoFile(...)`, `(await import('../git/files')).readRepoFile`);
 * - a use of a reader destructured from a dynamic import, renamed or not;
 * - the same in `import(...).then(({ readRepoFile }) => ...)` and `import(...).then((mod) => mod.readRepoFile(...))`;
 * - a named re-export of a reader under any name, and `export *` of a reader module.
 * A type-only use passes (`import type`, `typeof readManifestFromRepo` in a type).
 *
 * The violations that existed when the rule was added are recorded in
 * eslint-suppressions.json, one count per file. Plan tasks P3.5, P3.7 and P3.8
 * move those callers to the seam and prune the file until no violation is left.
 * Limits that remain, each passes the lint (the rule does not follow a binding past its first hop):
 * - a reader reached through an untyped dependency object (`deps.git['readRepoFile']`);
 * - a reader destructured from a namespace import or from a dynamic-import binding
 *   (`const { readRepoFile: r } = files`, `const { readRepoFile } = mod`);
 * - a namespace import or dynamic-import binding assigned to another name (`const ns = files; ns.readRepoFile(...)`);
 * - a dynamic import held in a variable and awaited later (`const lazy = import(...); (await lazy).readRepoFile(...)`);
 * - a renamed re-export added inside a home barrel (`export { readRepoFile as x } from './git/files'`
 *   in `projects/git.ts`), and every importer of `x`;
 * - the count is per file: in a recorded file, one use removed and a different
 *   git read added leaves the count unchanged and passes.
 * The rule sees names and not the path argument, so it flags every use of a reader.
 * @type {import('eslint').Rule.RuleModule}
 */
const gitConfigRead = {
  meta: {
    type: 'problem',
    messages: {
      direct:
        "'{{name}}' reads workspace config from git. Read it through the config store seam: `configSourceFor(project)`, imported from 'projects/surface' outside projects/ and from the relative 'config-source' path inside projects/. Add the read to `ConfigSource` when it is missing. Only projects/config-source/ uses the git readers.",
    },
    schema: [],
  },
  create(context) {
    const rel = relative(SRC, context.filename).split(sep).join('/');
    if (GIT_CONFIG_READER_HOMES.some((home) => rel === home || (home.endsWith('/') && rel.startsWith(home)))) return {};
    const sc = context.sourceCode;
    /** @param {any} node @param {string} name */
    const report = (node, name) => context.report({ node, messageId: 'direct', data: { name } });
    /** @param {any} n */
    const isDynamicImport = (n) => n?.type === 'ImportExpression' || (n?.type === 'AwaitExpression' && n.argument?.type === 'ImportExpression');
    /** The property name of a non-computed (or string-literal) member access. @param {any} m */
    const memberName = (m) => (m.computed ? (m.property.type === 'Literal' ? m.property.value : undefined) : m.property.name);
    /** Count every value use of the variable `local` declared by `declNode`. @param {any} declNode @param {string} local @param {string} name */
    const reportUses = (declNode, local, name) => {
      for (const variable of sc.getDeclaredVariables(declNode)) {
        if (variable.name !== local) continue;
        for (const ref of variable.references) {
          // `typeof reader` in a type position and the declaration's own initializer are not uses.
          if (ref.init || ref.identifier.parent.type === 'TSTypeQuery') continue;
          report(ref.identifier, name);
        }
      }
    };
    /** Count `ns.reader` on every reference of the namespace-like variable declared by `declNode`. @param {any} declNode */
    const reportMemberUses = (declNode) => {
      for (const variable of sc.getDeclaredVariables(declNode)) {
        for (const ref of variable.references) {
          const m = ref.identifier.parent;
          if (m.type !== 'MemberExpression' || m.object !== ref.identifier) continue;
          const name = memberName(m);
          if (GIT_CONFIG_READERS.has(name)) report(m, name);
        }
      }
    };
    return {
      ImportSpecifier(/** @type {any} */ node) {
        if (node.importKind === 'type' || node.parent.importKind === 'type') return;
        const name = node.imported.name ?? node.imported.value;
        if (GIT_CONFIG_READERS.has(name)) reportUses(node, node.local.name, name);
      },
      ImportNamespaceSpecifier: (/** @type {any} */ node) => reportMemberUses(node),
      VariableDeclarator(/** @type {any} */ node) {
        if (!isDynamicImport(node.init)) return;
        // `const m = await import('...')` then `m.readRepoFile`
        if (node.id.type === 'Identifier') return reportMemberUses(node);
        // `const { readRepoFile: r } = await import('...')`
        if (node.id.type !== 'ObjectPattern') return;
        for (const prop of node.id.properties) {
          if (prop.type !== 'Property' || prop.computed) continue;
          const name = prop.key.name ?? prop.key.value;
          if (!GIT_CONFIG_READERS.has(name)) continue;
          const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (target.type === 'Identifier') reportUses(node, target.name, name);
        }
      },
      // `import('...').then(({ readRepoFile: r }) => r(...))` and `.then((mod) => mod.readRepoFile(...))`
      CallExpression(/** @type {any} */ node) {
        const fn = node.arguments[0];
        if (node.callee.type !== 'MemberExpression' || memberName(node.callee) !== 'then' || node.callee.object?.type !== 'ImportExpression') return;
        if (fn?.type !== 'ArrowFunctionExpression' && fn?.type !== 'FunctionExpression') return;
        const param = fn.params[0];
        if (param?.type === 'Identifier') return reportMemberUses(fn);
        if (param?.type !== 'ObjectPattern') return;
        for (const prop of param.properties) {
          const name = prop.type === 'Property' && !prop.computed ? (prop.key.name ?? prop.key.value) : undefined;
          const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (GIT_CONFIG_READERS.has(name) && target.type === 'Identifier') reportUses(fn, target.name, name);
        }
      },
      // `(await import('...')).readRepoFile`
      MemberExpression(/** @type {any} */ node) {
        if (!isDynamicImport(node.object)) return;
        const name = memberName(node);
        if (GIT_CONFIG_READERS.has(name)) report(node, name);
      },
      ExportNamedDeclaration(/** @type {any} */ node) {
        if (!node.source || node.exportKind === 'type') return;
        for (const spec of node.specifiers) {
          const name = spec.local.name ?? spec.local.value;
          if (spec.exportKind !== 'type' && GIT_CONFIG_READERS.has(name)) report(spec, name);
        }
      },
      ExportAllDeclaration(/** @type {any} */ node) {
        if (node.exportKind === 'type' || typeof node.source?.value !== 'string' || !node.source.value.startsWith('.')) return;
        const target = relative(SRC, resolve(dirname(context.filename), node.source.value)).split(sep).join('/').replace(/\.ts$/, '');
        if (GIT_CONFIG_READER_MODULES.has(target)) report(node, '*');
      },
    };
  },
};

export default tseslint.config(
  // Tests reach whatever they exercise. One-off ops scripts talk to a terminal.
  { ignores: ['src/**/*.test.ts', 'src/**/__tests__/**', 'src/scripts/**'] },
  {
    files: ['src/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: {
      'kortix-api': {
        rules: {
          layers,
          'projects-surface': projectsSurface,
          'replica-local': replicaLocal,
          'workspace-store-only': workspaceStoreOnly,
          'guarded-status': guardedStatus,
          'git-config-read': gitConfigRead,
        },
      },
    },
    rules: {
      'kortix-api/layers': 'error',
      'kortix-api/projects-surface': 'error',
      'kortix-api/replica-local': 'error',
      'kortix-api/workspace-store-only': 'error',
      'kortix-api/guarded-status': 'error',
      'kortix-api/git-config-read': 'error',
      'no-console': 'error',
      // A statement after a return is dead code that still reads as live.
      // KRTX-2987: a model assignment after a `return` saved every channel
      // model pin as null for a day.
      'no-unreachable': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: ':function > Identifier[name="c"] > TSTypeAnnotation > TSAnyKeyword',
          message: 'Type the Hono context. `(c: any)` hides the route contract from the compiler.',
        },
        // AGENT = HUMAN (2026-11-10): an agent session acting for a person gets
        // that person's answer (role ∩ the agent's grant), never a refusal for
        // being an agent. A step only a person can take is a hand-off that says
        // who does it and where; a missing permission is the standard 403.
        {
          selector: 'Literal[value=/agent_session_forbidden/]',
          message:
            'agent_session_forbidden is deleted: let authorize() decide (role ∩ agent grant), or hand the step to the person with a message that says who does it.',
        },
        {
          selector:
            'Literal[value=/\\b(agent sessions? cannot|agent-session tokens? cannot|an agent cannot|agents cannot)\\b/i], TemplateElement[value.raw=/\\b(agent sessions? cannot|agent-session tokens? cannot|an agent cannot|agents cannot)\\b/i]',
          message:
            'Never refuse for being an agent. Name the missing permission and who holds it, or hand the step to the person (who does it, where).',
        },
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/config.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Read configuration through config.ts.' },
      ],
    },
  },
  {
    files: ROUTE_FILES,
    rules: { 'no-restricted-imports': ['error', NO_QUERIES] },
  },
  {
    // The conversation core and the inbound webhook scaffold name no platform:
    // an adapter registers its port (channels/core/session-notice.ts) or passes
    // its `ChannelInbound` (channels/inbound/inbound.ts). The other files in
    // channels/core are shared Slack/Teams helpers.
    files: [
      'src/channels/core/channel-access.ts',
      'src/channels/core/channel-access-profiles.ts',
      'src/channels/core/command-list.ts',
      'src/channels/core/command-press.ts',
      'src/channels/core/commands.ts',
      'src/channels/core/conversation.ts',
      'src/channels/core/display.ts',
      'src/channels/core/model-choice.ts',
      'src/channels/core/prompt.ts',
      'src/channels/core/questions.ts',
      'src/channels/core/session-notice.ts',
      'src/channels/core/threads.ts',
      'src/channels/inbound/*.ts',
    ],
    rules: { 'no-restricted-imports': ['error', { patterns: [NO_PLATFORM] }] },
  },
  {
    // A later `no-restricted-imports` replaces an earlier one for the same file,
    // so the scaffold's route file states both rules.
    files: ['src/channels/inbound/*-routes.ts'],
    rules: { 'no-restricted-imports': ['error', { ...NO_QUERIES, patterns: [...NO_QUERIES.patterns, NO_PLATFORM] }] },
  },
);
