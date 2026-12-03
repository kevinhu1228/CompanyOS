/**
 * The canonical, PUBLIC JSON Schema for `kortix.yaml` —
 * the Kortix equivalent of opencode's https://opencode.ai/config.json.
 *
 * This is DATA generated from the same constants/enums the imperative
 * validator (`./index.ts`) uses (`GRANTABLE_KORTIX_PERMISSIONS`,
 * `CONNECTOR_PROVIDERS`, `AGENT_MODES_V2`, …) so the
 * two can never silently drift apart — see the conformance test
 * (`__tests__/json-schema.conformance.test.ts`), which runs a shared fixture
 * corpus through both `validateManifest` and this schema (via ajv) and
 * fails CI on any accept/reject disagreement.
 *
 * One document is published (`apps/web/public/schema/kortix.schema.json`, and
 * the same bytes as `kortix.v3.schema.json` for files that still name it; see
 * `scripts/generate-schema.ts`).
 *
 * The docs' kortix.yaml key tables are generated from it
 * (apps/web/scripts/generate-kortix-yaml-doc.mjs). Every key the docs list
 * needs a `description` here; a trailing "Default: …." sentence fills the
 * Default column when `default` cannot hold the value. Editors show the same text.
 *
 * Deliberate scope limits (documented, not bugs — see spec header of
 * `./index.ts` and the conformance test):
 *
 *   - Cross-field / dynamic-set rules the imperative validator enforces by
 *     reading OTHER parts of the same document at runtime — `default_agent`
 *     must name a key present in the (arbitrary, project-defined) `agents`
 *     map, a trigger's `agent` must do the same, `sandbox.default` must name
 *     a declared template slug — have no static JSON Schema encoding
 *     (would need non-standard `$data` references). These stay
 *     imperative-only; the schema is intentionally silent on them.
 *   - Warning-level rules (case-insensitive "all"/"none" sentinels, GPU-key
 *     deprecation, image `:latest` tag nudge,
 *     sandbox-template-slug length, non-IANA trigger `timezone`, …) never
 *     flip `valid`, so the schema does not need to encode them for the two
 *     validators to agree on accept/reject. `enabled`'s true/false/1/0/yes/
 *     no/on/off string sentinels are the opposite (an ERROR-level check in
 *     `isEnabledValue`), so those ARE encoded structurally — see
 *     `enabledValueSchema` — not left to this warning-level exemption.
 */

import { HUMAN_ONLY, toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { NETWORK_ALLOW_MAX, NETWORK_DENY_MAX } from '@kortix/shared/sandbox';
import { IMPORT_PATH_PATTERN } from './imports';
import { AGENT_FILE_PATTERN, TOOL_FILE_PATTERN } from './layout';
import {
  AGENT_MODES_V2,
  AGENT_THEME_COLORS_V2,
  CHANNEL_PLATFORMS,
  CONNECTOR_AUTH_TYPES,
  CONNECTOR_AUTHORIZATION_STRATEGIES,
  CONNECTOR_POLICY_ACTIONS,
  CONNECTOR_PROVIDERS,
  ENV_NAME_RE,
  SECRET_NAME_RE,
  DEPRECATED_KORTIX_PERMISSION_ALIASES,
  GRANTABLE_KORTIX_PERMISSIONS,
  GRANTABLE_KORTIX_WORKSPACE_PERMISSIONS,
  KORTIX_PERMISSION_GROUPS,
  RETIRED_KORTIX_PERMISSIONS,
  HEX_COLOR_RE_V2,
  PI_PACKAGE_NPM_RE,
  LEGACY_SANDBOX_KEYS,
  PERMISSION_ACTION_ONLY_KEYS_V2,
  PERMISSION_ACTIONS_V2,
  DURATION_RE,
  EVENT_FORBIDDEN_KEYS,
  RESERVED_SANDBOX_SLUG,
  RESERVED_SLUG_PROVIDERS,
  SANDBOX_CPU_BOUNDS,
  SANDBOX_DISK_BOUNDS,
  SANDBOX_MEMORY_BOUNDS,
  SLUG_RE,
  SPACE_HEADER_ITEMS,
  SPACE_SLUG_RE,
  SPACE_TAB_TYPES,
  KORTIX_TOOL_NAMES,
  KORTIX_TOOL_PREFIX,
  TOOL_NAME_RE,
  TRIGGER_TYPES,
  LOG_TRIGGER_GLOB_RE,
  LOG_TRIGGER_MAX_PATTERNS,
  CODEMODE_VALUES,
  CONTEXT_VALUES,
  HARNESS_TOOL_NAMES,
  KORTIX_SKILL_PREFIX,
  REGISTRY_NAME_MAX,
  REGISTRY_NAME_RE,
  V2_RUNTIME_VALUES,
  AGENT_TITLE_MAX_LENGTH,
} from './constants';
import {
  CONNECTOR_HEADER_NAME_MAX_LENGTH,
  CONNECTOR_HEADER_NAME_RE,
  CONNECTOR_HEADER_VALUE_MAX_LENGTH,
  CONNECTOR_HEADERS_MAX_COUNT,
} from './connector-headers';
import { MAX_POLICY_SETS_PER_CONNECTOR, MAX_RULES_PER_POLICY_SET, POLICY_SET_NAME_RE, RESERVED_POLICY_SET_NAME } from './policy-sets';

/** A JSON Schema fragment — plain data, no `$id`/`$schema` (those belong on
 *  the top-level documents only). Kept loose (not the full 2020-12 meta-type)
 *  since this module hand-assembles the tree; ajv is what checks it's legal. */
// biome-ignore lint: recursive JSON Schema shape, `unknown` would fight every builder below
export type JsonSchemaFragment = Record<string, any>;


const APP_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['http', 'tcp'] },
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    path: { type: 'string', pattern: '^/' },
    interval_s: { type: 'integer', minimum: 1, maximum: 3600 },
    timeout_s: { type: 'integer', minimum: 1, maximum: 600 },
    grace_period_s: { type: 'integer', minimum: 0, maximum: 3600 },
  },
  additionalProperties: false,
} as const;

const APP_SERVICE_PROPERTIES = {
  internal_port: { type: 'integer', minimum: 1, maximum: 65535, not: { enum: [7331, 8080] } },
  protocol: { type: 'string', enum: ['http', 'tcp'] },
  access: { type: 'string', enum: ['public', 'app', 'admins'] },
  auto_stop_machines: { type: 'string', enum: ['off', 'stop', 'suspend'] },
  auto_start_machines: { type: 'boolean' },
  min_machines_running: { type: 'integer', minimum: 0, maximum: 100 },
  processes: { type: 'array', items: { type: 'string' } },
  checks: { type: 'array', items: APP_CHECK_SCHEMA },
} as const;

const APP_VM_SCHEMA = {
  type: 'object',
  properties: {
    cpu: { type: 'integer', minimum: 1, maximum: 32 },
    memory_gb: { type: 'integer', minimum: 1, maximum: 128 },
    disk_gb: { type: 'integer', minimum: 1, maximum: 500 },
    processes: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
} as const;

export const KORTIX_SCHEMA_BASE_URL = 'https://kortix.com/schema';
const DRAFT = 'https://json-schema.org/draft/2020-12/schema';

/** Case-sensitive uppercase env-var-name pattern (matches `ENV_NAME_RE`) —
 *  used where the runtime tests the raw value with no case-folding first
 *  (trigger `secret_env`). */
const ENV_NAME_PATTERN = ENV_NAME_RE.source;

/** `[env].required`/`optional` entries are upper-cased by the validator
 *  BEFORE the `ENV_NAME_RE` test (`item.trim().toUpperCase()`), so any-case
 *  input is actually accepted — the real constraint is the case-INsensitive
 *  version of the same shape. */
const ENV_NAME_PATTERN_CASE_INSENSITIVE = '^[A-Za-z_][A-Za-z0-9_]*$';

const NON_EMPTY_STRING: JsonSchemaFragment = { type: 'string', minLength: 1 };
const NON_BLANK_STRING: JsonSchemaFragment = { type: 'string', pattern: '\\S' };

/** One `agents.<name>.apps` entry: an App slug (`SLUG_RE`) or the `*` wildcard. */
const APP_GRANT_ENTRY_PATTERN = '^(?:[a-z0-9][a-z0-9_-]{0,127}|\\*)$';

/** The `connectors` / `secrets` / `skills` / `kortix_permissions` grant-set shape:
 *  an allowlist of names, or the "all"/"none" sentinel (spec §2.2/§2.4/§2.5).
 *  `itemSchema` lets `kortix_permissions` additionally constrain each entry to the
 *  grantable-action enum. */
function grantSetSchema(itemSchema: JsonSchemaFragment = NON_BLANK_STRING): JsonSchemaFragment {
  return {
    description: '"*" (every name; `all` is its alias), "none", or a list of names. A list that holds "*" is every name.',
    oneOf: [
      { type: 'array', items: itemSchema },
      normalizedEnumSchema(['*', 'all', 'none', '']),
    ],
  };
}

/**
 * Every string a `kortix_permissions` grant-list entry may legally be, version-gated
 * to mirror `validateGrantList`'s clean break (`./index.ts`): v1 still
 * tolerates the legacy no-op actions (warning, not error — an existing
 * manifest that lists one must keep validating), so its enum is the live
 * grantable catalog PLUS the legacy set. v2 hard-rejects them, so its enum
 * is the live grantable catalog ONLY. Both always accept the `"*"` wildcard.
 */
function kortixPermissionsEnum(): readonly string[] {
  // The renamed aliases are in the enum: the validator accepts them (they
  // still resolve), so an editor must not red-squiggle a file that passes
  // `kortix validate`. They are absent from the grantable catalog, so nothing
  // presents them as a live choice.
  // The retired actions are in it for the same reason: `kortix validate` only warns on them.
  // The workspace names are accepted everywhere the legacy names are.
  return [
    'session.list',
    ...GRANTABLE_KORTIX_PERMISSIONS,
    ...GRANTABLE_KORTIX_WORKSPACE_PERMISSIONS,
    ...KORTIX_PERMISSION_GROUPS,
    ...Object.keys(DEPRECATED_KORTIX_PERMISSION_ALIASES),
    ...RETIRED_KORTIX_PERMISSIONS,
    // HUMAN_ONLY validates with a warning (it grants nothing), so it is accepted here too.
    ...[...HUMAN_ONLY].flatMap((action) => [action, toWorkspaceAction(action)]),
    '*',
  ];
}

function kortixPermissionsGrantSetSchema(): JsonSchemaFragment {
  return {
    ...grantSetSchema({ type: 'string', enum: [...kortixPermissionsEnum()] }),
    description: 'Kortix permissions: the workspace.* IAM actions (or their legacy names) this agent may exercise, "*" (every one; alias `all`) or "none". Minting credentials and moving money are reserved for people.',
  };
}

/** `kortix_cli` — the deprecated input alias of `kortix_permissions`. Same
 *  value shape; the imperative validator warns on it and errors when it
 *  disagrees with `kortix_permissions` (a cross-field rule JSON Schema cannot
 *  express). */
function deprecatedKortixCliGrantSetSchema(): JsonSchemaFragment {
  return {
    ...grantSetSchema({ type: 'string', enum: [...kortixPermissionsEnum()] }),
    deprecated: true,
    description: 'Deprecated alias for kortix_permissions.',
  };
}

/** One permission action: `allow`, `ask` or `deny`. `"*"` and `all` (any case) also mean `allow` (`normalizePermissionAction`). */
function permissionActionSchema(): JsonSchemaFragment {
  return {
    type: 'string',
    description: '`allow`, `ask` or `deny`. `"*"` and `all` also mean `allow`.',
    anyOf: [{ enum: [...PERMISSION_ACTIONS_V2] }, everyWordSchema()],
  };
}

/** `"*"` or `all` in any case, padded or not: every name (`isEveryGrant`). */
function everyWordSchema(): JsonSchemaFragment {
  return { pattern: `^\\s*(?:\\*|${caseInsensitiveLiteral('all')})\\s*$(?![\\s\\S])` };
}

/** `PermissionRuleConfig`: a bare action, or a glob-pattern → action map. */
function permissionRuleSchema(): JsonSchemaFragment {
  return {
    oneOf: [
      permissionActionSchema(),
      {
        type: 'object',
        additionalProperties: permissionActionSchema(),
      },
    ],
  };
}

/** `PermissionConfig`: a bare action applied to everything, or an object
 *  keyed by tool/capability — full OpenCode parity (mirrors
 *  `validatePermissionConfig` in `./index.ts`). */
function permissionConfigSchema(): JsonSchemaFragment {
  const actionOnlyProps = Object.fromEntries(
    PERMISSION_ACTION_ONLY_KEYS_V2.map((key) => [key, permissionActionSchema()]),
  );
  return {
    oneOf: [
      permissionActionSchema(),
      {
        type: 'object',
        properties: { ...actionOnlyProps },
        additionalProperties: permissionRuleSchema(),
      },
    ],
  };
}

/** An agent's own `.md` frontmatter (`agents/<name>.md`) — full
 *  OpenCode `AgentConfig` parity (mirrors `validateAgentMdFrontmatter`). Not
 *  part of the manifest schema's own tree (frontmatter lives in a sibling
 *  file the manifest never embeds) — published as a `$defs` entry on the v2
 *  document purely as a documentation/authoring aid for editors that also
 *  understand frontmatter, since the manifest's `agents.<name>` map is the
 *  join key for this file's path. */
function agentMdFrontmatterSchema(): JsonSchemaFragment {
  return {
    type: 'object',
    description:
      "Behavior for one agent — lives in its .md frontmatter (agents.<name>.file, default agents/<name>.md), never in the manifest. Provided here as an authoring aid; not itself part of kortix.yaml.",
    properties: {
      description: { type: 'string', description: 'What the agent does. An agent that may start it as a subagent reads it to choose.' },
      model: { type: 'string', description: '`provider/model`. Default: the project default.' },
      mode: {
        type: 'string',
        enum: [...AGENT_MODES_V2],
        deprecated: true,
        description: 'Replaced by `primary: true`. `mode: primary` reads as `primary: true`; `all` and `subagent` change nothing. `kortix validate --fix` rewrites it.',
      },
      variant: {
        type: 'string',
        description: "The model's reasoning level: `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, when the model offers it.",
      },
      temperature: { type: 'number', description: "Sampling temperature. A model that refuses a custom temperature ignores it. Default: the model's." },
      top_p: { type: 'number', description: "Nucleus sampling. Default: the model's." },
      steps: {
        type: 'integer',
        minimum: 1,
        description: 'Model requests in one run. The request that reaches the limit gets no tools, so the model answers. Default: no limit.',
      },
      color: {
        description: 'Accepted. Sessions do not use it.',
        oneOf: [
          { type: 'string', pattern: HEX_COLOR_RE_V2.source },
          { type: 'string', enum: [...AGENT_THEME_COLORS_V2] },
        ],
      },
      hidden: { type: 'boolean', deprecated: true, description: 'Changes nothing: an agent without `primary: true` is not shown up front. `kortix validate --fix` deletes it.' },
      disable: { type: 'boolean' },
      options: { type: 'object', description: 'Accepted. Sessions do not use it.' },
      permission: permissionConfigSchema(),
    },
    additionalProperties: true,
  };
}

const SLUG_SCHEMA: JsonSchemaFragment = { type: 'string', pattern: SLUG_RE.source };

/** A regex matching a leading `/` (absolute path) OR any `..` path segment
 *  (start, middle, or end) — the same two rejections `expectRelativePathOrAbsent`
 *  (`./index.ts`) applies to every repo-relative path field. `(^|/)\.\.($|/)`
 *  matches `..`, `../x`, `x/..`, and `x/../y` without false-positiving on a
 *  legitimate segment like `foo..bar` (no `/` or start immediately before the
 *  `..`, and no `/` or end immediately after it). */
const PATH_TRAVERSAL_OR_ABSOLUTE_PATTERN = String.raw`^/|(^|/)\.\.($|/)`;

/** Non-ASCII code points whose `toLowerCase()` folds to an ASCII letter. A
 *  scan of every code point U+0000..U+10FFFF finds exactly one: U+212A KELVIN
 *  SIGN → "k" (U+017F is already lowercase; İ and fullwidth Ｋ fold to
 *  non-ASCII or multi-char results). The validator matches with
 *  `trim().toLowerCase()` (`./index.ts`), so a literal containing `k` must
 *  also accept the KELVIN SIGN. Pinned by the Unicode conformance fixtures
 *  in `./__tests__/json-schema.conformance.test.ts`. */
const UNICODE_ASCII_FOLDS: Record<string, string> = { k: '\u212A' };

/** Every case-variant of one of `isEnabledValue`'s (`./index.ts`) accepted
 *  sentinel words, turned into a case-insensitive regex alternative (JSON
 *  Schema `pattern` has no `/i` flag) — e.g. `true` → `[Tt][Rr][Uu][Ee]`,
 *  plus the Unicode folds the validator's `toLowerCase()` performs
 *  (`keyed` → `[Kk\u212A][Ee]…`). */
function caseInsensitiveLiteral(word: string): string {
  return word.replace(/[a-z]/gi, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}${UNICODE_ASCII_FOLDS[ch.toLowerCase()] ?? ''}]`);
}

/** Preserve editor suggestions while matching the validator's trim/lowercase.
 *  An empty-string member gets its OWN `^\s*$` arm instead of becoming an
 *  empty pattern alternative: `(?:…|)` sitting between the leading `^\s*`
 *  and the trailing `\s*` is quadratic on whitespace-only input followed by
 *  any non-matching character (16 s for 100 KB, measured — G9 item [B]),
 *  while the dedicated blank arm is linear. Acceptance is unchanged: the
 *  validator's `trim().toLowerCase()` sends both `""` and `"   "` to `""`. */
function normalizedEnumSchema(values: readonly string[]): JsonSchemaFragment {
  const words = values.filter((value) => value !== '');
  const anyOf: JsonSchemaFragment[] = [{ enum: [...values] }];
  if (words.length > 0) {
    anyOf.push({ pattern: `^\\s*(?:${words.map((value) => value === '*' ? '\\*' : caseInsensitiveLiteral(value)).join('|')})\\s*$(?![\\s\\S])` });
  }
  if (words.length !== values.length) {
    anyOf.push({ pattern: '^\\s*$(?![\\s\\S])' });
  }
  return { type: 'string', anyOf };
}

const ENABLED_SENTINEL_WORDS = ['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'] as const;

/** `enabled` field shape — mirrors `isEnabledValue` (`./index.ts`) exactly:
 *  a boolean, a number, or (case-insensitively) one of true/false/1/0/yes/
 *  no/on/off as a string. Shared by triggers/channels, which both defer
 *  to the same runtime `coerceBool`. */
function enabledValueSchema(): JsonSchemaFragment {
  return {
    oneOf: [
      { type: 'boolean' },
      { type: 'number' },
      {
        type: 'string',
        pattern: `^(?:${ENABLED_SENTINEL_WORDS.map(caseInsensitiveLiteral).join('|')})$`,
      },
    ],
  };
}

/** A repo-relative path field: non-empty, no leading `/`, no `..` segment —
 *  mirrors `expectRelativePathOrAbsent` (`./index.ts`). Shared by
 *  `[opencode].config_dir` and `[[sandbox.templates]].dockerfile`, the two
 *  manifest fields that field feeds a path into the CR-merge git worktree, so
 *  a traversal there is a real escape, not just cosmetic. */
function relativePathSchema(): JsonSchemaFragment {
  return {
    type: 'string',
    pattern: '\\S',
    not: { pattern: PATH_TRAVERSAL_OR_ABSOLUTE_PATTERN },
  };
}

/** `[project]` — dashboard metadata only, no required keys, no unknown-key check. */
function projectSchema(): JsonSchemaFragment {
  return {
    type: 'object',
    description:
      "`name`: the project's name. A push that changes it renames the project, and a rename in Kortix commits it here. `description`: text for people who read the repository.",
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
    },
    additionalProperties: true,
  };
}

/** `[env]` — env-var name lists. Unknown keys are a WARNING only
 *  (`validateEnv`), so `additionalProperties: true` here to keep parity. */
function envSchema(): JsonSchemaFragment {
  const nameList = { type: 'array', items: { type: 'string', pattern: ENV_NAME_PATTERN_CASE_INSENSITIVE } };
  return {
    type: 'object',
    description: 'The secret names the project expects. Values live in Secrets, never in this file.',
    properties: {
      required: {
        ...nameList,
        description:
          'Secret names the project needs: uppercase letters, digits and `_`, not starting with a digit. The dashboard and `kortix ship` ask for a missing value. A missing value does not block a session.',
      },
      optional: { ...nameList, description: 'Secret names the same prompts offer. Values live in Secrets, never in this file.' },
    },
    additionalProperties: true,
  };
}

/** One `[[sandbox.templates]]` entry. */
function sandboxTemplateSchema(): JsonSchemaFragment {
  const clamped = (what: string, max: number) =>
    `${what}. Above ${max} is a warning, and Kortix uses ${max}. Default: the platform default.`;
  return {
    type: 'object',
    required: ['slug'],
    properties: {
      slug: {
        allOf: [SLUG_SCHEMA, { not: { const: RESERVED_SANDBOX_SLUG } }],
        description: `Unique. Lowercase letters, digits, \`-\` and \`_\`, at most 64 characters. \`${RESERVED_SANDBOX_SLUG}\` is reserved.`,
      },
      name: { type: 'string', description: 'The label in the template picker. Default: the slug.' },
      entrypoint: { type: 'string', description: "Overrides the container entrypoint. Default: the image's." },
      image: {
        description:
          'An image with a tag or a digest. No tag is an error. `:latest` is a warning. Set `image` or `dockerfile`, not both. Neither: the platform base image.',
      },
      dockerfile: {
        // Blank is absent (`validateSandboxTemplates`); a set path must stay inside the repository.
        anyOf: [{ not: NON_BLANK_STRING }, relativePathSchema()],
        description:
          'A repository path to a Dockerfile. `kortix validate` lints it: no `COPY` from the repository, no `RUN` heredoc, a Debian-family base image.',
      },
      cpu: { type: 'integer', minimum: SANDBOX_CPU_BOUNDS.min, description: clamped('vCPU cores', SANDBOX_CPU_BOUNDS.max) },
      memory: { type: 'integer', minimum: SANDBOX_MEMORY_BOUNDS.min, description: clamped('GiB of memory', SANDBOX_MEMORY_BOUNDS.max) },
      disk: { type: 'integer', minimum: SANDBOX_DISK_BOUNDS.min, description: clamped('GiB of disk', SANDBOX_DISK_BOUNDS.max) },
      container_runtime: { type: 'boolean', default: false, description: '`true`: Docker runs inside the sandbox.' },
      residential_proxy: residentialProxySchema(),
    },
    // At most one non-blank image/dockerfile (`validateSandboxTemplates`); neither is the platform base image.
    not: { required: ['image', 'dockerfile'], properties: { image: NON_BLANK_STRING, dockerfile: NON_BLANK_STRING } },
  };
}

/** `environments.<name>.repos`: explicit clones on the session branch. */
function reposSchema(): JsonSchemaFragment {
  return {
    type: 'array',
    description: 'Explicit clones of the workspace repository, on the session branch. Needs `workspace.gitops.read` in the agent\'s `kortix_permissions`. None by default.',
    items: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^/workspace(/.*)?$', description: 'Where the clone goes: `/workspace` or a folder under it. Default `/workspace`.' },
        sparse: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Monorepo subset: the repository folders a cone sparse-checkout keeps.' },
      },
      additionalProperties: false,
    },
  };
}

/** `environments.<name>.setup`: steps after the clones. */
function setupSchema(): JsonSchemaFragment {
  return {
    type: 'array',
    description: "Steps run in order after the clones, each in its own login shell with the agent's secrets, in the first clone's folder (or `/workspace`). A `cd` does not carry to the next step. A failure stops the rest; the session keeps running.",
    items: {
      anyOf: [
        { type: 'string', minLength: 1 },
        {
          type: 'object',
          required: ['run'],
          properties: {
            run: { type: 'string', minLength: 1, description: 'The shell command.' },
            cwd: { type: 'string', minLength: 1, description: "Where it runs: relative to the first clone's folder, or absolute under `/workspace`." },
          },
          additionalProperties: false,
        },
      ],
    },
  };
}

/** `residential_proxy`: on an environment's `network` (and on a deprecated template). */
function residentialProxySchema(): JsonSchemaFragment {
  return {
    description:
      "`true`, or `{ country: us }`: the sandbox's web traffic leaves through a residential IP address, billed per GB from credits. Kortix hosts and package registries connect directly. Sessions start only where the deployment offers it. Not part of the image.",
    oneOf: [
      { type: 'boolean' },
      {
        type: 'object',
        properties: {
          country: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'ISO 3166-1 alpha-2 country code of the IP address.' },
        },
      },
    ],
  };
}

/** `environments.<name>.network` (`@kortix/shared/sandbox` network.ts is the authority for entries). */
function networkSchema(): JsonSchemaFragment {
  const entry = 'A domain (`api.example.com`), a wildcard for its subdomains (`*.example.com`), an IPv4 address or an IPv4 CIDR range. A domain covers ports 80 and 443; other ports need an address or range. No scheme, path, port or IPv6.';
  return {
    type: 'object',
    description:
      "The sandbox's outbound network, enforced outside the sandbox. Omitted: open internet. `allow`: only these destinations (`[]` = no internet). `deny`: open internet except these IPv4 ranges. Kortix's own hosts stay reachable either way.",
    properties: {
      allow: { type: 'array', maxItems: NETWORK_ALLOW_MAX, items: { type: 'string', minLength: 1, description: entry }, description: `Only these destinations, at most ${NETWORK_ALLOW_MAX}. \`[]\`: no internet.` },
      deny: { type: 'array', maxItems: NETWORK_DENY_MAX, items: { type: 'string', pattern: '^\\d{1,3}(\\.\\d{1,3}){3}(/\\d{1,2})?$' }, description: 'Open internet except these IPv4 addresses and CIDR ranges (each /8 or narrower).' },
      residential_proxy: residentialProxySchema(),
    },
    additionalProperties: false,
    not: { required: ['allow', 'deny'] },
  };
}

/** One `environments.<name>` block. */
function environmentSchema(): JsonSchemaFragment {
  const clamped = (what: string, max: number) => `${what}. Above ${max} is a warning, and Kortix uses ${max}. Default: the platform default.`;
  return {
    description: 'One machine agents work on. Image or machine keys build an image; `network`, `repos` and `setup` apply per session. Empty: the Kortix image with open internet.',
    anyOf: [
      { type: 'null' },
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The label in the dashboard. Default: the key.' },
          image: { type: 'string', description: 'An image with a tag or a digest. No tag is an error. `:latest` is a warning. At most one of `image`, `dockerfile`, `dockerfile_inline`. None: the Kortix image.' },
          dockerfile: { ...relativePathSchema(), description: 'A repository path to a Dockerfile. `kortix validate` lints it: no `COPY` from the repository, no `RUN` heredoc, a Debian-family base image.' },
          dockerfile_inline: { type: 'string', pattern: '\\S', description: 'The Dockerfile itself, as a block (`dockerfile_inline: |`). It starts with `FROM`; `kortix validate` lints it like `dockerfile`.' },
          entrypoint: { type: 'string', description: "Overrides the container entrypoint. Default: the image's." },
          cpu: { type: 'integer', minimum: SANDBOX_CPU_BOUNDS.min, description: clamped('vCPU cores', SANDBOX_CPU_BOUNDS.max) },
          memory: { type: 'integer', minimum: SANDBOX_MEMORY_BOUNDS.min, description: clamped('GiB of memory', SANDBOX_MEMORY_BOUNDS.max) },
          disk: { type: 'integer', minimum: SANDBOX_DISK_BOUNDS.min, description: clamped('GiB of disk', SANDBOX_DISK_BOUNDS.max) },
          container_runtime: { type: 'boolean', default: false, description: '`true`: Docker runs inside the sandbox.' },
          network: networkSchema(),
          repos: reposSchema(),
          setup: setupSchema(),
        },
        additionalProperties: false,
      },
    ],
  };
}

/** `[sandbox]` — templates array + default slug. The legacy singular-table
 *  image keys are explicitly forbidden (`rejectLegacySandbox` error path);
 *  any OTHER unknown key on this table is untouched by the validator, so
 *  `additionalProperties: true` for parity. */
function sandboxSchema(): JsonSchemaFragment {
  const forbiddenLegacy = Object.fromEntries(LEGACY_SANDBOX_KEYS.map((k) => [k, false]));
  return {
    type: 'object',
    description: "Sandbox templates and the project's default template. Default: the platform image.",
    properties: {
      ...forbiddenLegacy,
      templates: { type: 'array', items: sandboxTemplateSchema(), description: 'Named sandbox images.' },
      // Cross-field: must name a declared template slug — dynamic, left to
      // the imperative validator (see module doc "deliberate scope limits").
      default: {
        ...NON_BLANK_STRING,
        default: RESERVED_SANDBOX_SLUG,
        description: `A slug from \`sandbox.templates\`, or \`${RESERVED_SANDBOX_SLUG}\` for the platform image.`,
      },
    },
    additionalProperties: true,
  };
}

/** One `[[triggers]]` entry — cron, webhook, event, or app (`validateTriggers`). */
/**
 * A trigger `filter` (KRTX-1721): payload path → a value (equals) or an object
 * with exactly one operator. Mirrors `parseTriggerFilter` in `./trigger-filter`.
 */
function triggerFilterSchema(): JsonSchemaFragment {
  const scalar: JsonSchemaFragment = { type: ['string', 'number', 'boolean'] };
  const list = (item: JsonSchemaFragment): JsonSchemaFragment => ({
    oneOf: [item, { type: 'array', minItems: 1, items: item }],
  });
  const prefix: JsonSchemaFragment = { type: ['string', 'number', 'boolean'], minLength: 1 };
  return {
    type: 'object',
    additionalProperties: {
      oneOf: [
        scalar,
        {
          type: 'object',
          minProperties: 1,
          maxProperties: 1,
          additionalProperties: false,
          properties: {
            not: list(scalar),
            in: list(scalar),
            exists: { type: 'boolean' },
            prefix: list(prefix),
            not_prefix: list(prefix),
          },
        },
      ],
    },
  };
}

/**
 * One trigger in the `on:` / `run:` shape (trigger-shape.ts): what fires it,
 * and what a fire runs. `type` is implied by `on`, so it may not appear.
 */
function triggerReadersSchema(): JsonSchemaFragment {
  return { type: 'object', additionalProperties: false, properties: {
    humans: { type: 'string', enum: ['none', 'members'], description: 'Current human account members may read newly created trigger sessions. No mutation rights. Default: none.' },
    agents: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,127}$' }, description: 'Explicit named monitoring agents. Read only; no implicit agent access. Default: [].' },
  } };
}

function onRunTriggerSchema(): JsonSchemaFragment {
  const durationSchema: JsonSchemaFragment = { type: 'string', pattern: DURATION_RE.source };
  const appSlug: JsonSchemaFragment = { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' };
  const source = (required: string[], properties: Record<string, JsonSchemaFragment>): JsonSchemaFragment => ({
    type: 'object', required, additionalProperties: false, properties,
  });
  const timezone = { type: 'string', default: 'UTC', description: 'An IANA time zone for `cron` and `at`.' };
  return {
    type: 'object',
    required: ['slug', 'on', 'run'],
    properties: {
      session_readers: { ...triggerReadersSchema(), description: 'Additive read-only policy for new sessions; overrides trigger_session_readers in full.' },
      slug: { ...SLUG_SCHEMA, description: 'Unique. Lowercase letters, digits, `-` and `_`, at most 128 characters.' },
      name: { type: 'string', description: 'The label in the dashboard. Default: the slug.' },
      type: false,
      enabled: { ...enabledValueSchema(), default: true, description: '`false`: the trigger does not fire.' },
      filter: {
        ...triggerFilterSchema(),
        description:
          'Payload path → a value (equals), or one operator: `not`, `in`, `exists`, `prefix`, `not_prefix`. A fire runs only when every path matches.',
      },
      hard_run_caps: { type: 'boolean', description: 'Atomically cap every fire, including manual fires. No implicit manual override.' },
      max_runs_per_hour: { type: 'integer', minimum: 1, default: 60, description: 'Runs the trigger starts in any 60 minutes.' },
      max_runs_per_day: { type: 'integer', minimum: 1, description: 'Runs the trigger starts in a UTC day.' },
      max_lateness: { ...durationSchema, description: 'Schedules only, `60s` or more. A missed fire later than this does not run.' },
      expect_event_within: {
        ...durationSchema,
        description: 'On one App\'s events (`on: { event: app.<slug>.… }`), `5m` or more. No event for this long tells the trigger\'s watchers once; the next event clears it.',
      },
      overlap: {
        type: 'string',
        enum: ['skip', 'allow'],
        description:
          '`skip` holds a fire while the previous run is active. With `run.session: reuse`, `pinned` or `keyed`: while the previous prompt still waits in that session. Default: `skip` for a schedule, `allow` for others.',
      },
      on: {
        description: 'What fires the trigger: a schedule (`cron`, `every` or `at`), a webhook, a connector event, an App event, or any event of the workspace event log (`event` alone).',
        oneOf: [
          source(['cron'], {
            cron: {
              ...NON_BLANK_STRING,
              description: 'A 6-field cron expression, seconds first: `"0 0 9 * * 1"` is 09:00 every Monday. A trigger fires at most once every 60 seconds.',
            },
            timezone,
          }),
          source(['every'], {
            every: { ...durationSchema, description: 'A fixed period: an integer and `s`, `m`, `h` or `d`, at least `60s`.' },
            timezone,
          }),
          source(['at'], { at: { ...NON_BLANK_STRING, description: 'One fire at an ISO-8601 time, such as `2026-06-01T09:00:00Z`.' }, timezone }),
          source(['webhook'], {
            webhook: {
              ...source(['secret'], {
                secret: { type: 'string', pattern: ENV_NAME_PATTERN, description: "The name of the secret that signs requests to the trigger's webhook." },
              }),
              description: 'Fire on a signed request to the trigger\'s webhook URL.',
            },
          }),
          source(['event', 'connector'], {
            event: NON_BLANK_STRING, connector: NON_BLANK_STRING, account: NON_BLANK_STRING, source: NON_BLANK_STRING, config: { type: 'object' },
          }),
          source(['event', 'app'], {
            event: { ...NON_BLANK_STRING, description: 'Older form, still accepted: with `on.app`, the App event name or `"*"`. Write `on: { event: app.<slug>.<name> }` instead.' },
            app: { ...appSlug, description: "Older form, still accepted: the App's slug. Write `on: { event: app.<slug>.* }` instead." },
          }),
          source(['event'], {
            event: {
              description:
                'Without `connector` or `app`: an event type of the workspace event log, or a glob (`*` matches any characters), or a list of them. Examples: `"email.message.received"`, `"slack.*"`, `"*.message.received"`, `"sales.lead.qualified"`.',
              anyOf: [
                { type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source },
                { type: 'array', minItems: 1, maxItems: LOG_TRIGGER_MAX_PATTERNS, items: { type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source } },
              ],
            },
            source: { ...{ type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source }, description: 'Only events from this source, or a glob: `"slack:*"`, `"app:shop"`, `"session:*"`.' },
            subject: { ...{ type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source }, description: 'Only events about this subject (a thread, a session, a goal), or a glob.' },
          }),
        ],
      },
      run: {
        type: 'object',
        description: 'What a fire runs: an agent turn, or a call to an App. `prompt` is required unless `app` is set or the agent is a program agent (`agents.<name>.run`), whose input defaults to the payload.',
        additionalProperties: false,
        properties: {
          agent: { ...NON_BLANK_STRING, description: 'A declared agent. Default: `default_agent`. A program agent (`agents.<name>.run`) runs its command with the prompt as input.' },
          prompt: {
            ...NON_BLANK_STRING,
            description:
              'The first message of the run, as a template over the fire payload. `{{ body.order.id }}` is one value (an object renders as JSON); `{{ payload }}` is the whole payload as JSON. Roots: `trigger` and `fired_at` always; `body` and `headers` for a webhook; `event` for an event or App trigger; `change_request` for a change request; `source`, `actor` and `message` for a manual fire. A program agent reads the rendered prompt on stdin; omitted, it reads the whole payload as JSON. Required unless `run.app` is set or the agent is a program agent.',
          },
          session: {
            ...normalizedEnumSchema(['fresh', 'reuse', 'pinned', 'keyed']),
            default: 'fresh',
            description:
              '`fresh`: a new session for each fire. `reuse`: the last session this trigger created, or a new one when none can continue. `pinned`: the session `run.session_id` only; when it failed or was deleted the run fails and no other session gets the prompt. `keyed`: one session for each value of `run.session_key`.',
          },
          capacity_fallback_models: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2, description: 'Optional exhaustion-only fallback for an explicit `claude-agent/opus` or `claude-agent/sonnet` model: `["claude-agent/sonnet", "codex/gpt-6.1-sol"]` or `["codex/gpt-6.1-sol"]`. Each fire checks fresh project-shared Claude capacity; only confirmed exhaustion selects an available fallback. Unknown or stale capacity holds the fire. The configured model stays unchanged and is re-evaluated on every fire, restoring Claude after reset. Not a network or authentication error retry chain.' },
          session_key: {
            ...NON_BLANK_STRING,
            description: 'With `keyed`: a template over the payload, such as `"{{ body.chat_id }}"`. A key that renders empty runs `fresh`.',
          },
          session_id: { ...NON_BLANK_STRING, description: 'The session to run in. Required with `pinned`.' },
          model: { type: 'string', description: "`provider/model`. Default: the agent's model." },
          app: { ...appSlug, description: 'The fire calls this App instead of an agent.' },
          path: { type: 'string', pattern: '^/', description: 'With `run.app`: the request path. Starts with `/`.' },
          method: { type: 'string', enum: ['POST', 'GET'], description: 'With `run.app`: the request method.' },
          payload: {
            type: 'object',
            description:
              'With `run.app`: the request body. With an agent: static input merged under each fire\'s payload (the fire\'s own keys win), so `{{ payload }}` and a program agent\'s stdin carry it. At most 64 KiB.',
          },
        },
      },
    },
    additionalProperties: true,
  };
}

function triggerSchema(): JsonSchemaFragment {
  const durationSchema: JsonSchemaFragment = { type: 'string', pattern: DURATION_RE.source };
  return {
    type: 'object',
    required: ['slug', 'type'],
    properties: {
      session_readers: { ...triggerReadersSchema(), description: 'Additive read-only policy for new sessions; overrides trigger_session_readers in full.' },
      slug: SLUG_SCHEMA,
      type: { type: 'string', enum: [...TRIGGER_TYPES], description: 'Required in the flat form: the trigger without `on` and `run`. `type` next to `on` is an error.' },
      name: { type: 'string' },
      // Cross-field: must name a declared agent (or be omitted) — dynamic,
      // left to the imperative validator.
      agent: { ...NON_BLANK_STRING, description: 'Flat form of `run.agent`.' },
      agent_name: { type: 'string' },
      enabled: enabledValueSchema(),
      session_mode: { ...normalizedEnumSchema(['fresh', 'reuse', 'pinned', 'keyed']), description: 'Flat form of `run.session`.' },
      capacity_fallback_models: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2, description: 'Flat form of `run.capacity_fallback_models`: the same explicit Claude exhaustion-only fallback policy.' },
      session_key: { type: 'string', description: 'Flat form of `run.session_key`.' },
      sessionKey: { type: 'string' },
      filter: triggerFilterSchema(),
      sessionMode: normalizedEnumSchema(['fresh', 'reuse', 'pinned', 'keyed']),
      session_id: { type: 'string', description: 'Flat form of `run.session_id`.' },
      sessionId: { type: 'string' },
      prompt: { type: 'string', description: 'Flat form of `run.prompt`.' },
      model: { description: 'Flat form of `run.model`.' },
      prompt_template: { type: 'string' },
      cron: { type: 'string', minLength: 1, description: 'Flat form of `on.cron`, with `type: cron`.' },
      schedule: { type: 'string', minLength: 1 },
      run_at: { type: 'string', minLength: 1, description: 'Flat form of `on.at`, with `type: cron`.' },
      runAt: { type: 'string', minLength: 1 },
      timezone: { type: 'string', description: 'Flat form of `on.timezone`.' },
      // `type: cron` only — the misfire bound. Its 60s floor is the imperative
      // validator's.
      max_lateness: durationSchema,
      // `type: app` only — the silence alert. Its 5m floor is the imperative validator's.
      expect_event_within: durationSchema,
      // Any trigger type: runs started in any 60 minutes (60 when unset) and
      // in a UTC day (KRTX-1721).
      hard_run_caps: { type: 'boolean', description: 'Atomically cap every fire, including manual fires. No implicit manual override.' },
      max_runs_per_hour: { type: 'integer', minimum: 1 },
      max_runs_per_day: { type: 'integer', minimum: 1 },
      // skip holds a fire while the previous run is active, or its prompt still waits (KRTX-1721).
      overlap: { type: 'string', enum: ['skip', 'allow'] },
      secret_env: { type: 'string', pattern: ENV_NAME_PATTERN, description: 'Flat form of `on.webhook.secret`, with `type: webhook`.' },
      secretEnv: { type: 'string', pattern: ENV_NAME_PATTERN },
      // `type: event` only — the connector slug, the provider event type id
      // and the provider event config (opaque here; the provider validates it).
      connector: NON_BLANK_STRING,
      // Optional: the label of one shared account of that connector.
      account: NON_BLANK_STRING,
      // Optional: the event source adapter (default: the connector's provider).
      source: NON_BLANK_STRING,
      event: NON_BLANK_STRING,
      config: { type: 'object' },
      // `type: log` only — the type globs, and the source and subject globs, of the workspace event log.
      events: { type: 'array', minItems: 1, maxItems: LOG_TRIGGER_MAX_PATTERNS, items: { type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source }, description: 'Flat form of `on.event` without a connector or App, with `type: log`.' },
      event_source: { type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source, description: 'Flat form of `on.source`, with `type: log`.' },
      event_subject: { type: 'string', pattern: LOG_TRIGGER_GLOB_RE.source, description: 'Flat form of `on.subject`, with `type: log`.' },
      // `type: app` only — the slug of the App whose events fire the trigger.
      app: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$', description: 'Older form of an Event trigger on an App\'s events, with `type: app`. Write `on: { event: app.<slug>.<name> }` instead; it still runs.' },
      // A fire calls this App instead of running an agent.
      target: {
        description: 'Flat form of `run.app`, `run.path`, `run.method` and `run.payload`: `{ app, path, method, payload }`.',
        type: 'object',
        required: ['app'],
        additionalProperties: false,
        properties: {
          app: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' },
          path: { type: 'string', pattern: '^/' },
          method: { type: 'string', enum: ['POST', 'GET'] },
          payload: { type: 'object' },
        },
      },
      // `type: cron` only: a fixed period instead of a cron expression or run_at.
      every: { ...durationSchema, description: 'Flat form of `on.every`, with `type: cron`.' },
    },
    additionalProperties: true,
    allOf: [
      {
        if: {
          anyOf: [
            { required: ['session_mode'], properties: { session_mode: normalizedEnumSchema(['pinned']) } },
            { not: { required: ['session_mode'] }, required: ['sessionMode'], properties: { sessionMode: normalizedEnumSchema(['pinned']) } },
          ],
        },
        then: {
          if: { required: ['session_id'] },
          then: { properties: { session_id: NON_BLANK_STRING } },
          else: { required: ['sessionId'], properties: { sessionId: NON_BLANK_STRING } },
        },
      },
      // A prompt (or its alias) is required, non-empty, unless an App target receives the payload.
      {
        if: { not: { required: ['target'] } },
        then: {
          if: { required: ['prompt'] },
          then: { properties: { prompt: NON_BLANK_STRING } },
          else: { required: ['prompt_template'], properties: { prompt_template: NON_BLANK_STRING } },
        },
      },
      {
        if: { properties: { type: { const: 'cron' } } },
        then: {
          // A recurring `cron`/`schedule` or `every`, or a one-off `run_at`/`runAt`.
          anyOf: [
            { required: ['cron'] },
            { required: ['schedule'] },
            { required: ['every'] },
            { required: ['run_at'] },
            { required: ['runAt'] },
          ],
        },
      },
      {
        if: { properties: { type: { const: 'webhook' } } },
        then: { anyOf: [{ required: ['secret_env'] }, { required: ['secretEnv'] }] },
      },
      {
        // An event names its connector + event type and carries none of the
        // cron/webhook wiring.
        if: { properties: { type: { const: 'event' } } },
        then: {
          required: ['connector', 'event'],
          properties: Object.fromEntries(EVENT_FORBIDDEN_KEYS.map((k) => [k, false])),
        },
      },
      {
        // An app trigger names its App and carries no other type's wiring.
        if: { properties: { type: { const: 'app' } } },
        then: {
          required: ['app'],
          properties: Object.fromEntries(
            [...EVENT_FORBIDDEN_KEYS, 'connector', 'account', 'source', 'event', 'config'].map((k) => [k, false]),
          ),
        },
      },
      {
        // `app` exists only on an app trigger.
        if: { properties: { type: { enum: ['cron', 'webhook', 'event', 'log'] } }, required: ['type'] },
        then: { properties: { app: false } },
      },
      {
        // The event fields exist only on an event trigger.
        if: { properties: { type: { enum: ['cron', 'webhook', 'app', 'log'] } }, required: ['type'] },
        then: { properties: { connector: false, account: false, source: false, event: false, config: false } },
      },
      {
        // The event-log fields exist only on a log trigger, which names its types.
        if: { properties: { type: { const: 'log' } }, required: ['type'] },
        then: { required: ['events'], properties: Object.fromEntries(EVENT_FORBIDDEN_KEYS.map((k) => [k, false])) },
        else: { properties: { events: false, event_source: false, event_subject: false } },
      },
      {
        // The silence alert exists only on a trigger that hears one App (an app trigger, or a log one on app.<slug>.…:
        // the imperative validator checks the one App).
        if: { properties: { type: { enum: ['cron', 'webhook', 'event'] } }, required: ['type'] },
        then: { properties: { expect_event_within: false } },
      },
      {
        // The misfire bound and `every` exist only on a cron trigger.
        if: { properties: { type: { enum: ['webhook', 'event', 'app', 'log'] } }, required: ['type'] },
        then: { properties: { max_lateness: false, every: false } },
      },
    ],
  };
}

/** Platform-owned connector slugs and the one provider each may use
 *  (`RESERVED_SLUG_PROVIDERS`) — structural (static map), so encodable.
 *  Derived by iterating every entry (rather than a hand-written subset) so a
 *  new reserved slug (or `computer`) is automatically covered here too — a
 *  hand-written 2-entry list once let a connector declare `slug = "computer"`
 *  with a non-`computer` provider and still validate structurally, since
 *  nothing in this array checked it (the "computer-slug accept bug"). */
const RESERVED_SLUG_CONST_CHECKS: JsonSchemaFragment[] = Object.entries(RESERVED_SLUG_PROVIDERS).map(
  ([slug, provider]) => ({
    if: { properties: { slug: { const: slug } } },
    then: { properties: { provider: normalizedEnumSchema([provider]) } },
  }),
);

const CONNECTOR_POLICY_LIST_SCHEMA: JsonSchemaFragment = {
  type: 'array',
  items: {
    type: 'object',
    required: ['match', 'action'],
    properties: {
      match: { ...NON_BLANK_STRING, description: "A glob over the connector's tool names, such as `send_*`." },
      action: { ...normalizedEnumSchema(CONNECTOR_POLICY_ACTIONS), description: 'What a matching call does.' },
      conditions: {
        description:
          "Every condition must hold. Each is `{ arg, match, negate }`: `arg` is a dot path into the call's arguments, `match` is a glob or a `/regex/`, and `negate: true` inverts it.",
        type: 'array',
        items: {
          type: 'object',
          required: ['arg', 'match'],
          properties: { arg: NON_BLANK_STRING, match: { type: 'string' }, negate: { type: 'boolean' } },
        },
      },
    },
  },
};

/** One `connectors` entry. `credential` is only `"shared"`; `agent_scope` was removed. */
function connectorSchema(): JsonSchemaFragment {
  const credentialSchema: JsonSchemaFragment = normalizedEnumSchema(['shared']);
  const agentScopeSchema = false;
  return {
    type: 'object',
    required: ['slug', 'provider'],
    properties: {
      slug: {
        ...SLUG_SCHEMA,
        description: `Unique. Lowercase letters, digits, \`-\` and \`_\`, at most 128 characters. ${Object.keys(RESERVED_SLUG_PROVIDERS).map((slug) => `\`${slug}\``).join(', ').replace(/, ([^,]+)$/, ' and $1')} are reserved for the built-in connectors.`,
      },
      name: { ...NON_BLANK_STRING, description: 'The label. Default: the slug.' },
      enabled: { default: true, description: '`false`: the connector is off.' },
      // `computer` is deliberately excluded — synth-only, never hand-authored.
      provider: {
        ...normalizedEnumSchema(CONNECTOR_PROVIDERS),
        description: 'How Kortix reaches the app or API. Kortix writes the `channel` entry when you connect a channel.',
      },
      app: { type: 'string', description: '`composio` and `pipedream`: the app. `app`: the slug of the workspace App that serves the connector (GET /kortix/connector). Required for them.' },
      url: { type: 'string', description: '`mcp`: the server URL. Required.' },
      endpoint: { type: 'string', description: '`graphql`: the endpoint. Required.' },
      base_url: { type: 'string', description: '`http`: the base URL. Required.' },
      baseUrl: { type: 'string' },
      transport: { ...normalizedEnumSchema(['http', 'sse']), default: 'http', description: '`mcp` only.' },
      spec: { type: 'string', description: '`openapi` and `postman`: the spec URL or repository path. Without it the connector does not load.' },
      platform: normalizedEnumSchema(CHANNEL_PLATFORMS),
      credential: credentialSchema,
      authorization_strategy: {
        ...normalizedEnumSchema(CONNECTOR_AUTHORIZATION_STRATEGIES),
        default: 'project',
        description:
          'Deprecated: Kortix ignores this key. Each account has its own owner: `kortix connectors connect <slug> --owner me` connects a private account, `--owner workspace` a shared one. `kortix connectors ls` reports `user` only when every account of the connector is private.',
      },
      sensitive: { default: false, description: '`true`: a call that no rule matches needs approval, reads included.' },
      agent_scope: agentScopeSchema,
      auth: {
        type: 'object',
        description: 'How Kortix sends the credential. The credential lives in Kortix, never in this file.',
        required: ['type'],
        properties: {
          type: {
            ...normalizedEnumSchema(CONNECTOR_AUTH_TYPES),
            description: '`oauth1` works on `openapi`, `postman` and `http` only.',
          },
          secret: { type: 'string', pattern: SECRET_NAME_RE.source, description: 'The name of the project secret Kortix sends as the credential. Its value lives in Secrets, never in this file.' },
          in: { default: 'header', description: 'Where the credential goes.' },
          name: { description: 'The header, query or cookie name. Required for `custom` and `api_key`.' },
          prefix: { description: 'Text before the credential value, such as `Bearer`.' },
        },
        additionalProperties: true,
      },
      // Arbitrary static request headers, sent on every outbound call. Names
      // are RFC 7230 tokens; values are plaintext (NEVER a credential — that
      // is `auth`) and may not contain CR/LF. Mirrors the shared ruleset in
      // `connector-headers.ts` (the transport-owned forbidden names are
      // enforced by the imperative validator, which can compare
      // case-insensitively).
      headers: {
        type: 'object',
        description: `Static request headers, at most ${CONNECTOR_HEADERS_MAX_COUNT}. The values are plain text in Git.`,
        maxProperties: CONNECTOR_HEADERS_MAX_COUNT,
        propertyNames: {
          pattern: CONNECTOR_HEADER_NAME_RE.source,
          maxLength: CONNECTOR_HEADER_NAME_MAX_LENGTH,
        },
        additionalProperties: {
          type: 'string',
          maxLength: CONNECTOR_HEADER_VALUE_MAX_LENGTH,
          pattern: '^[^\\r\\n]*$',
        },
      },
      policies: { ...CONNECTOR_POLICY_LIST_SCHEMA, description: 'The base rules: `{ match, action, conditions }`.' },
      policy_sets: {
        type: 'object',
        description:
          `Set name → \`{ description, policies }\`: a rule set an agent can be given with \`agents.<name>.policy_sets\`. A set name is lowercase letters, digits, \`-\` and \`_\`, at most 64 characters, and not \`${RESERVED_POLICY_SET_NAME}\`. At most ${MAX_POLICY_SETS_PER_CONNECTOR} sets of ${MAX_RULES_PER_POLICY_SET} rules each. Not on \`channel\` connectors.`,
        maxProperties: MAX_POLICY_SETS_PER_CONNECTOR,
        propertyNames: { pattern: POLICY_SET_NAME_RE.source, not: { const: RESERVED_POLICY_SET_NAME } },
        additionalProperties: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            policies: { ...CONNECTOR_POLICY_LIST_SCHEMA, maxItems: MAX_RULES_PER_POLICY_SET },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: true,
    allOf: [
      ...RESERVED_SLUG_CONST_CHECKS,
      { if: { properties: { provider: normalizedEnumSchema(['pipedream']) } }, then: { required: ['app'] } },
      { if: { properties: { provider: normalizedEnumSchema(['app']) } }, then: { required: ['app'] } },
      { if: { properties: { provider: normalizedEnumSchema(['mcp']) } }, then: { required: ['url'] } },
      { if: { properties: { provider: normalizedEnumSchema(['graphql']) } }, then: { required: ['endpoint'] } },
      {
        if: { properties: { provider: normalizedEnumSchema(['http']) } },
        then: { anyOf: [{ required: ['base_url'] }, { required: ['baseUrl'] }] },
      },
      { if: { properties: { provider: normalizedEnumSchema(['channel']) } }, then: { required: ['platform'] } },
      // channel connectors authenticate via the platform install token.
      {
        if: {
          properties: { provider: normalizedEnumSchema(['channel']) },
          required: ['auth'],
        },
        then: { properties: { auth: { properties: { type: normalizedEnumSchema(['none']) } } } },
      },
    ],
  };
}

/** `tools: "*"` (alias `all`, any case) or `none`. */
function toolsWordSchema(): JsonSchemaFragment {
  return { type: 'string', anyOf: [{ enum: ['*', 'all', 'none'] }, everyWordSchema()] };
}

function appStringMapSchema(): JsonSchemaFragment {
  return {
    type: 'object',
    propertyNames: { pattern: ENV_NAME_PATTERN },
    additionalProperties: NON_BLANK_STRING,
  };
}

function appBlockV2Schema(): JsonSchemaFragment {
  return {
    type: 'object',
    properties: {
      path: relativePathSchema(),
      type: { type: 'string', enum: ['static', 'bundle', 'dockerfile', 'oci_image'] },
      image: { type: 'string', minLength: 1 },
      dockerfile: relativePathSchema(),
      command: { type: 'array', minItems: 1, items: NON_EMPTY_STRING },
      port: { type: 'integer', minimum: 1, maximum: 65535, not: { enum: [7331, 8080] } },
      root: relativePathSchema(),
      output_dir: relativePathSchema(),
      install_command: NON_EMPTY_STRING,
      build_command: NON_EMPTY_STRING,
      spa: { type: 'boolean' },
      readiness_path: { type: 'string', pattern: '^/' },
      idle_timeout_seconds: { type: 'integer', minimum: 120, maximum: 86400 },
      always_on: { type: 'boolean' },
      uses: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' } },
      resources: {
        type: 'object',
        properties: {
          cpu: { type: 'integer', minimum: 1, maximum: 64 },
          memory_gb: { type: 'integer', minimum: 1, maximum: 512 },
          disk_gb: { type: 'integer', minimum: 1, maximum: 2048 },
        },
        additionalProperties: false,
      },
      env: appStringMapSchema(),
      secrets: appStringMapSchema(),
      // The release config. `kortix validate` checks the rules; the schema checks shapes.
      processes: { type: 'object', additionalProperties: { type: 'string' } },
      http_service: { type: 'object', properties: APP_SERVICE_PROPERTIES, additionalProperties: false },
      services: {
        type: 'array',
        items: {
          type: 'object',
          properties: { name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,30}$' }, ...APP_SERVICE_PROPERTIES },
          required: ['name', 'internal_port'],
          additionalProperties: false,
        },
      },
      mounts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            source: { type: 'string', pattern: '^[a-z0-9_]{1,30}$' },
            destination: { type: 'string', pattern: '^/.+[^/]$' },
            initial_size_gb: { type: 'integer', minimum: 1, maximum: 100 },
            snapshot_retention_days: { type: 'integer', minimum: 1, maximum: 60 },
            processes: { type: 'array', items: { type: 'string' } },
          },
          required: ['source', 'destination'],
          additionalProperties: false,
        },
      },
      vm: { anyOf: [APP_VM_SCHEMA, { type: 'array', items: APP_VM_SCHEMA }] },
      deploy: {
        type: 'object',
        properties: {
          strategy: { type: 'string', enum: ['rolling', 'immediate', 'bluegreen', 'canary'] },
          release_command: { type: 'string' },
        },
        additionalProperties: false,
      },
      labels: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,30}$' } },
      display: {
        type: 'object',
        properties: {
          listed: { type: 'boolean' },
          preview: { type: 'string', enum: ['live', 'none'] },
          parent: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' },
          space: { type: ['string', 'null'], pattern: SPACE_SLUG_RE.source, description: 'The space the App is grouped in. Grouping only.' },
          agent: { type: ['string', 'null'], pattern: SLUG_RE.source, description: 'The agent that owns the App. Grouping only.' },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
    allOf: [
      {
        if: { properties: { type: { enum: ['dockerfile', 'oci_image'] } }, required: ['type'] },
        then: { required: ['command'] },
      },
      {
        if: { properties: { type: { const: 'oci_image' } }, required: ['type'] },
        then: { required: ['image'], properties: { image: NON_BLANK_STRING } },
      },
    ],
  };
}

function appsV2Schema(): JsonSchemaFragment {
  return {
    type: 'object',
    description: 'App slug → App block.',
    propertyNames: { pattern: SLUG_RE.source },
    additionalProperties: { ...appBlockV2Schema(), description: "One App's deploy settings. Any other key is an error." },
  };
}

/** Sections shared byte-for-byte between v1 and v2 (spec §2.7: "every v1
 *  top-level section keeps its v1 shape" except `agents`/`channels`). */
function sharedSectionProperties(): JsonSchemaFragment {
  return {
    trigger_session_readers: { ...triggerReadersSchema(), description: 'Shared additive reader default for newly created trigger sessions. Existing sharing and IAM are unchanged. No implicit backfill.' },
    project: projectSchema(),
    env: envSchema(),
    sandbox: { ...sandboxSchema(), deprecated: true, description: 'Deprecated: use `environments` and `default_environment`. `kortix validate --fix` rewrites it.' },
    environments: {
      type: 'object',
      description: 'The machines agents work on: name → image, size, network, repos, setup. An agent picks one with `environment`.',
      propertyNames: { allOf: [{ pattern: SLUG_RE.source, maxLength: 64 }, { not: { const: RESERVED_SANDBOX_SLUG } }] },
      additionalProperties: environmentSchema(),
    },
    default_environment: { ...NON_BLANK_STRING, description: `The environment of every agent that names none. Omitted or \`${RESERVED_SANDBOX_SLUG}\`: the Kortix image, open internet.` },
    // The flat shape (`type: …`) or the `on:` / `run:` shape; `type` is required by one and forbidden by the other.
    triggers: {
      type: 'array',
      description: 'Schedules, webhooks and App events that start agent work.',
      items: { anyOf: [triggerSchema(), onRunTriggerSchema()] },
    },
    connectors: { type: 'array', description: 'Apps and APIs agents can call.', items: connectorSchema() },
    apps: appsV2Schema(),
  };
}

/** v3 keeps v2 governance but puts agent behavior in YAML. */
/** A skill, command or extension name (`REGISTRY_NAME_RE`). */
const REGISTRY_NAME_SCHEMA: JsonSchemaFragment = { type: 'string', pattern: REGISTRY_NAME_RE.source, maxLength: REGISTRY_NAME_MAX };
/** A repository path: no leading `/`, `./` or `-`, no `.` or `..` segment. */
const REPO_PATH_PATTERN = String.raw`^(?!-)(?!\.?/)(?!(?:.*/)?\.\.?(?:/|$))[^\s:]+$`;

/** `agents.<name>.<grant>` of registered names (v3). */
function namedGrantSchema(description: string, grant: JsonSchemaFragment = grantSetSchema()): JsonSchemaFragment {
  return { ...grant, default: 'none', description };
}

/** `agents.<name>.skills` / `.extensions` (v3): a named grant, or `{ exclude: [...] }`. */
function excludableGrantSchema(description: string): JsonSchemaFragment {
  return {
    description: `${description} "*" (every name; alias \`all\`), "none" (default), a list of names, or \`{ exclude: [names] }\` for every name but those.`,
    oneOf: [
      grantSetSchema(),
      { type: 'object', required: ['exclude'], properties: { exclude: { type: 'array', items: NON_BLANK_STRING } }, additionalProperties: false },
    ],
  };
}

/** v3 pi package source: an exact npm pin or a repository path, alone or in pi's filter form. */
function piSourceV3Schema(): JsonSchemaFragment {
  const source = { type: 'string', anyOf: [{ pattern: PI_PACKAGE_NPM_RE.source }, { pattern: REPO_PATH_PATTERN, not: { pattern: '^npm:' } }] };
  const globs = (kind: string) => ({
    type: 'array',
    items: { type: 'string' },
    description: `Load only the package's ${kind} files that match these globs. \`[]\` loads none. Default: every one.`,
  });
  return {
    oneOf: [
      source,
      {
        type: 'object',
        required: ['source'],
        properties: {
          source: { ...source, description: 'The npm pin or the repository path. Required in the map form.' },
          extensions: globs('extension'),
          skills: globs('skill'),
          prompts: globs('prompt'),
          themes: globs('theme'),
        },
        additionalProperties: false,
      },
    ],
  };
}

/** `agents.<name>` (v3): behavior and grants in one block. */
function agentBlockV3Schema(): JsonSchemaFragment {
  const behavior = agentMdFrontmatterSchema().properties;
  delete behavior.disable;
  const permission = permissionConfigSchema();
  permission.oneOf[1].properties = { ...permission.oneOf[1].properties, skill: false, task: false };
  const names = { type: 'array', items: NON_BLANK_STRING };
  return {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        pattern: '\\S',
        maxLength: AGENT_TITLE_MAX_LENGTH,
        description: 'The agent\'s name as people read it, e.g. "GitHub PR reviewer". The key under `agents` stays its id: sessions, triggers and @-mentions use the key. Default: the key in sentence case.',
      },
      primary: {
        type: 'boolean',
        default: false,
        description: "Show this agent up front: in the sidebar and the composer's agent list. Add it only for agents people talk to directly. Nothing else differs: every agent can be started by people, triggers, channels, Apps and other agents. `kortix validate` warns past 7 enabled primary agents.",
      },
      ...behavior,
      permission: {
        ...permission,
        default: 'allow',
        description: 'Which tool calls run, ask a person, or never run: `allow`, `ask` or `deny` (`"*"` and `all` also mean `allow`). `skill` and `task` belong to `skills` and `subagents`.',
      },
      prompt: { ...NON_BLANK_STRING, description: 'The system prompt. Set `prompt` or `prompt_file`, not both. Not with `run`.' },
      prompt_file: { type: 'string', pattern: AGENT_FILE_PATTERN, description: 'A repository path to a `.md` file. The file is the system prompt. A leading `---` frontmatter block is dropped, so an agent file another tool reads (`.claude/agents/<name>.md`) works as is.' },
      run: {
        ...NON_BLANK_STRING,
        maxLength: 4096,
        description:
          "A program agent: the shell command (`bash -c`) each turn runs instead of a model, once, in the session's sandbox. It runs in the first `repos` path of the agent's environment (else `/workspace`), after its `setup` is done, with the agent's secrets, `KORTIX_TOKEN` and `KORTIX_API_URL` (pass them to `createKortix` from `@kortix/sdk` to act as the agent). Input: the message on stdin, and `{ version, session_id, agent, prompt }` as JSON in the file `$KORTIX_EVENT_PATH`. A trigger that omits `prompt` sends its whole payload as JSON, with its `run.payload` merged in. Reply: stdout, rendered as Markdown (first 256 KiB). A non-zero exit fails the turn with the end of stderr, and the run is not retried. A run past `timeout` (default `30m`) is stopped. Stop ends the command's process group. Excludes `model`, `prompt` and `prompt_file`; model keys have no effect. Needs the `program_agents` feature.",
      },
      timeout: {
        type: 'string',
        default: '30m',
        description:
          'A program agent\'s run limit, a duration from `1s` to `6h` (`"30m"`, `"2h"`). A run that is still going is stopped (SIGTERM, then SIGKILL after 5 s) and the turn fails. Only with `run`.',
      },
      enabled: { type: 'boolean', default: true, description: '`false`: no session starts with the agent, and no agent starts it as a subagent.' },
      codemode: {
        type: 'string',
        enum: [...CODEMODE_VALUES],
        default: 'on',
        description:
          "`on`: the model gets every tool plus `codemode`, which runs one JavaScript script that calls the other tools. `only`: `codemode` alone. `off`: no `codemode`. A script's calls follow the agent's `permission`.",
      },
      context: {
        type: 'string',
        enum: [...CONTEXT_VALUES],
        default: 'record',
        description:
          "What happens when the session's context fills. `record`: the agent continues at once in a fresh context and searches the session's full record, word for word, when it needs a detail; nothing is summarized. `summary`: a model call writes a summary of the conversation and the agent continues from it.",
      },
      tools: {
        default: '*',
        description:
          'The tools the agent may call: built-in tools, Kortix tools and registered tools. `"*"` (quoted; `all` is its alias) is every tool, `none` is none. A list allows only those. `{ exclude: [bash] }` allows every tool but those.',
        oneOf: [
          toolsWordSchema(),
          names,
          { type: 'object', required: ['exclude'], properties: { exclude: names }, additionalProperties: false },
        ],
      },
      skills: excludableGrantSchema('Registered skills and Kortix skills the agent may load. `{ exclude: [...] }` grants every one but those.'),
      subagents: namedGrantSchema(
        'Agents this agent may start with the `agent` tool (alias `task`): declared, enabled, and not itself. A subagent cannot start another subagent.',
      ),
      commands: namedGrantSchema('Registered commands the agent runs.'),
      extensions: excludableGrantSchema('Registered extensions that a session of the agent loads. `{ exclude: [...] }` grants every one but those.'),
      connectors: namedGrantSchema('Connector slugs the agent may call.', grantSetSchema()),
      connectors_required: { type: 'array', items: NON_BLANK_STRING, description: 'Connector slugs, a subset of `connectors`. Sessions do not check it.' },
      policy_sets: {
        type: 'object',
        description: 'Connector slug → the name of a policy set on that connector. Default: the base rules.',
        additionalProperties: { type: 'string', pattern: POLICY_SET_NAME_RE.source },
      },
      secrets: namedGrantSchema("Secret names the agent's sandbox receives.", grantSetSchema()),
      apps: namedGrantSchema("App slugs the agent may open when the App's access is restricted or private.", grantSetSchema({ type: 'string', pattern: APP_GRANT_ENTRY_PATTERN })),
      kortix_permissions: namedGrantSchema(
        'Registered workspace permissions or terminal group.* patterns (workspace.session.*, session.*, or legacy project.session.*). Groups include descendant grantable leaves; role ceilings and human-only exclusions still apply. `kortix validate --scopes` prints individual permissions.',
        kortixPermissionsGrantSetSchema(),
      ),
      environment: { type: 'string', pattern: SLUG_SCHEMA.pattern, description: `The \`environments\` entry this agent's sessions run in, or \`${RESERVED_SANDBOX_SLUG}\` (the Kortix image, open internet). Default: \`default_environment\`.` },
      sandbox: { ...SLUG_SCHEMA, deprecated: true, description: 'Deprecated: use `environment` (same value).' },
      space: {
        type: 'string',
        pattern: SPACE_SLUG_RE.source,
        description: 'The space the agent works in (a key of the top-level `spaces` map, or a bare slug). Grouping only.',
      },
      // Declaration only; no provider network boundary enforces this yet.
      network_egress: {
        type: 'object',
        required: ['version', 'default', 'rules'],
        properties: { version: { const: 1 }, default: { const: 'deny' }, rules: { type: 'array', maxItems: 0 } },
        additionalProperties: false,
        description: 'Deprecated: it never took effect and is deleted. Set `network` on the agent\'s environment.',
        deprecated: true,
      },
      // Deprecated shapes (`DEPRECATIONS` in ./deprecations.ts): they still work; `kortix validate --fix` rewrites them.
      disable: { type: 'boolean', deprecated: true, description: 'Deprecated: use `enabled` (the opposite value).' },
      env: { ...grantSetSchema(), deprecated: true, description: 'Deprecated: use `secrets` (same value).' },
      kortix_cli: { ...deprecatedKortixCliGrantSetSchema(), description: 'Deprecated: use `kortix_permissions` (same value).' },
      connectors_personal: { type: 'array', items: NON_BLANK_STRING, deprecated: true, description: 'Deprecated: use `connectors_required` (same value).' },
      repository_access: { type: 'boolean', deprecated: true, description: 'Deprecated and ignored: a session never checks out the project repository at boot. Delete the key.' },
      workspace: {
        deprecated: true,
        description: 'Deprecated: set `repos` and `setup` on the agent\'s environment (`environments.<name>`). `kortix validate --fix` rewrites it.',
        anyOf: [
          {
            type: 'object',
            properties: {
              sandbox: { type: 'string', pattern: SLUG_SCHEMA.pattern, description: 'A `sandbox.templates` slug, or `default`: the machine. Same as the agent\'s `sandbox` key.' },
              repos: reposSchema(),
              setup: setupSchema(),
              project_repository: { type: 'boolean', deprecated: true, description: 'Deprecated: `true` becomes `workspace.gitops.read` in `kortix_permissions`.' },
            },
            additionalProperties: false,
          },
          { type: 'string', deprecated: true, description: 'Deprecated: `branch` becomes `workspace.gitops.read`; `runtime` and `read` mean nothing.' },
        ],
      },
    },
    additionalProperties: false,
    not: { required: ['prompt', 'prompt_file'] },
  };
}

/** The manifest document: the project registers, each agent enables. */
export function buildManifestSchema(): JsonSchemaFragment {
  const shared = sharedSectionProperties();
  return {
    $schema: DRAFT,
    $id: `${KORTIX_SCHEMA_BASE_URL}/kortix.schema.json`,
    title: 'Kortix manifest (kortix.yaml)',
    description:
      'kortix.yaml. The project registers skills, tools, commands and extensions; ' +
      'each agent is one block of behavior (prompt, model, permission) and enables registered things by name. ' +
      'The format has no version: it changes only by adding optional keys. Unknown keys are errors when you write the file; a running project ignores them.',
    type: 'object',
    properties: {
      kortix_version: { const: 3, deprecated: true, description: 'Deprecated: obsolete, the format has no version. Delete the line.' },
      sandboxes: { type: 'array', deprecated: true, description: 'Deprecated: use `environments`.', items: sandboxTemplateSchema() },
      imports: {
        type: 'array',
        description: 'YAML files or folders whose collections merge into this file.',
        items: { type: 'string', pattern: IMPORT_PATH_PATTERN },
      },
      config_validator: {
        ...NON_BLANK_STRING,
        description: 'Required validator command for platform config writes. Runs the base commit policy in an authenticated caller-owned running project sandbox, never in the API process. The base manifest selects the command and program; KORTIX_CANDIDATE_ROOT points to the complete candidate tree that the policy must read. Session-bound callers use only their own session. Platform writes cannot change or remove an existing config_validator. While enabled, platform writes may edit only existing manifest source files; policy scripts, dependencies, new imports and other repository files require a reviewed Git change. A missing sandbox, timeout or nonzero exit refuses the write with manifest_invalid. The sandbox is the workspace trust boundary: the command can access that sandbox, not only its cleared environment. No sandbox is created or started for a config write.',
      },
      default_agent: {
        ...NON_BLANK_STRING,
        description: 'The agent a session or trigger runs when it names none, and the agent My Kortix starts when it names none. A declared, enabled agent, or `mykortix` when `builtin_agents.my_kortix` is true. Omitted: My Kortix when it is on.',
      },
      runtime: { type: 'string', enum: [...V2_RUNTIME_VALUES], deprecated: true, description: 'Selects nothing: every new session runs pi.' },
      ...shared,
      skills: {
        type: ['object', 'null'],
        description: 'Skill name → repository folder. The Kortix skills (`kortix-*`) are always registered. Default: the Kortix skills.',
        propertyNames: {
          ...REGISTRY_NAME_SCHEMA,
          not: { pattern: `^${KORTIX_SKILL_PREFIX}` },
          description: `Lowercase letters and digits in words joined by \`-\`, at most ${REGISTRY_NAME_MAX} characters. A name that starts with \`${KORTIX_SKILL_PREFIX}\` is an error.`,
        },
        additionalProperties: {
          type: 'string',
          pattern: REPO_PATH_PATTERN,
          description:
            "The repository folder that holds the skill's `SKILL.md`. The folder's last segment is the name: `skills/pdf` for `pdf`. The `SKILL.md` frontmatter has `name: <name>`.",
        },
      },
      tools: {
        type: ['object', 'null'],
        description: 'Tool name → repository module. The Kortix tools are always registered. Default: the Kortix tools.',
        propertyNames: {
          anyOf: [{ pattern: TOOL_NAME_RE.source }, { enum: [...KORTIX_TOOL_NAMES] }],
          not: { enum: [...HARNESS_TOOL_NAMES] },
          description:
            "snake_case: a lowercase letter, then letters, digits or `_`, at most 64 characters. A built-in tool name or a `pty_` name is an error. A Kortix tool's name replaces that Kortix tool. `kortix tools eject <name>` copies a Kortix tool into `tools/<name>.ts` and writes its entry.",
        },
        additionalProperties: {
          type: 'string',
          pattern: TOOL_FILE_PATTERN,
          description:
            'A repository path to a `.ts`, `.js`, `.mts`, `.mjs`, `.cts` or `.cjs` module. The module default-exports `{ description, parameters, execute(args, context) }`. `parameters` is a JSON Schema object. `execute` returns a string or a JSON value.',
        },
      },
      commands: {
        type: ['object', 'null'],
        description: 'Slash command name → command.',
        propertyNames: {
          ...REGISTRY_NAME_SCHEMA,
          description: `Lowercase letters and digits in words joined by \`-\`, at most ${REGISTRY_NAME_MAX} characters. In the \`/\` menu, a command hides a skill with the same name.`,
        },
        additionalProperties: {
          type: 'object',
          description:
            'One slash command. An agent runs it only when its `commands` grant names it. Any other agent gets `403` `{"error": "command_not_enabled", "command": "<name>", "agent": "<agent>"}`.',
          properties: {
            description: { type: 'string', description: 'Shown in the `/` menu.' },
            prompt: {
              ...NON_BLANK_STRING,
              description:
                'The template. `$ARGUMENTS` takes the text after the command. `$1`, `$2` and on take the words in order, and the highest one takes the rest. A template with neither gets the arguments appended. Set `prompt` or `prompt_file`, not both.',
            },
            prompt_file: {
              type: 'string',
              pattern: AGENT_FILE_PATTERN,
              description: 'A repository path to a `.md` file. The whole file is the template, frontmatter included.',
            },
          },
          additionalProperties: false,
          oneOf: [{ required: ['prompt'] }, { required: ['prompt_file'] }],
        },
      },
      extensions: {
        type: ['object', 'null'],
        description: 'Extension name → package.',
        propertyNames: {
          ...REGISTRY_NAME_SCHEMA,
          description: `Lowercase letters and digits in words joined by \`-\`, at most ${REGISTRY_NAME_MAX} characters.`,
        },
        additionalProperties: {
          type: 'object',
          description: 'One package: runtime extensions, skills, prompts or themes for the agent runtime.',
          properties: {
            opencode: { type: 'string', pattern: TOOL_FILE_PATTERN, deprecated: true, description: 'Selects nothing for new sessions: every new session runs pi.' },
            pi: {
              ...piSourceV3Schema(),
              description:
                '`npm:<package>@<x.y.z>` with an exact version, or a repository path such as `extensions/audit.ts` (no leading `./`), or `{ source, extensions, skills, prompts, themes }`. A version range is an error. Set it on every extension: one without it loads in no new session.',
            },
          },
          additionalProperties: false,
          minProperties: 1,
        },
      },
      policy: {
        type: 'object',
        description: 'The decision for a connector call that no rule matches.',
        properties: {
          default_mode: {
            ...normalizedEnumSchema(['risk', 'allow_all']),
            default: 'allow_all',
            description: '`allow_all`: the call runs. `risk`: a read runs, and a write or a delete waits for approval.',
          },
        },
      },
      policies: {
        type: 'array',
        description: 'Connector rules for the whole project. They run before every policy set and base rule.',
        items: {
          ...(CONNECTOR_POLICY_LIST_SCHEMA.items as JsonSchemaFragment),
          properties: {
            ...((CONNECTOR_POLICY_LIST_SCHEMA.items as JsonSchemaFragment).properties as JsonSchemaFragment),
            match: { ...NON_BLANK_STRING, description: 'Required. A glob over `<connector-slug>.<tool>`, such as `gmail.send_*` or `*.delete*`, or a `/regex/flags`. Case-insensitive.' },
            action: { ...normalizedEnumSchema(CONNECTOR_POLICY_ACTIONS), description: 'Required. What a matching call does.' },
            conditions: {
              description:
                "Every condition must hold. Each is `{ arg, match, negate }`: `arg` is a dot path into the call's arguments, `match` is a glob or a `/regex/`, and `negate: true` inverts it.",
            },
          },
        },
      },
      approvals: {
        type: 'object',
        description: 'How long a held connector call waits for a decision.',
        properties: {
          ttl: {
            type: 'string',
            pattern: '^[0-9]+[mhd]$',
            default: '24h',
            description: 'An integer and `m`, `h` or `d`, such as `30m`, `4h` or `7d`. Kortix clamps it to 5 minutes through 30 days.',
          },
        },
        additionalProperties: false,
      },
      evals: evalsSchema(),
      spaces: {
        type: ['object', 'null'],
        description: 'Spaces: channels with configured tabs. Agents join one with `agents.<name>.space`.',
        propertyNames: { pattern: SPACE_SLUG_RE.source },
        additionalProperties: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            description: { type: 'string' },
            order: { type: 'number' },
            header: {
              type: 'array',
              description: 'What the space header shows, in order. Absent: every item.',
              items: { type: 'string', enum: [...SPACE_HEADER_ITEMS] },
            },
            tabs: {
              type: 'array',
              description: 'The tabs, in order. Absent: the default set.',
              items: {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { type: 'string', enum: [...SPACE_TAB_TYPES] },
                  label: { type: 'string' },
                  path: { type: 'string', description: 'files: a project folder path.' },
                  app: { type: 'string', description: 'app: a Kortix App slug.' },
                  artifact: { type: 'string', description: 'artifact: an artifact_id.' },
                  url: { type: 'string', pattern: '^https?://', description: 'link: an http(s) url.' },
                  embed: { type: 'boolean', description: 'link: embed the page in a sandboxed frame.' },
                  blocks: {
                    type: 'array',
                    description: 'board: the grid blocks, in order.',
                    items: {
                      type: 'object',
                      required: ['type'],
                      properties: {
                        type: { type: 'string', enum: ['chat', 'artifact', 'app', 'iframe', 'text'] },
                        label: { type: 'string' },
                        room: { type: 'string', deprecated: true, description: 'Retired with Rooms (2026-11); ignored.' },
                        path: { type: 'string' },
                        app: { type: 'string' },
                        url: { type: 'string' },
                        text: { type: 'string' },
                      },
                      additionalProperties: false,
                    },
                  },
                },
                additionalProperties: false,
                allOf: [
                  { if: { properties: { type: { const: 'files' } } }, then: { required: ['path'] } },
                  { if: { properties: { type: { const: 'app' } } }, then: { required: ['app'] } },
                  { if: { properties: { type: { const: 'artifact' } } }, then: { required: ['artifact'] } },
                  { if: { properties: { type: { const: 'link' } } }, then: { required: ['url'] } },
                ],
              },
            },
          },
          additionalProperties: false,
        },
      },
      builtin_agents: {
        type: 'object',
        description: 'Built-in agents the platform adds to this project. Each is off unless set to true.',
        properties: {
          my_kortix: {
            type: 'boolean',
            default: false,
            description: 'My Kortix, the built-in agent you talk to (slug `mykortix`). true adds it to this project; absent, false or a file Kortix cannot read leaves it out.',
          },
        },
        additionalProperties: false,
      },
      agents: {
        type: 'object',
        description:
          'Agent name → agent block, here or in an imported file. A name is lowercase letters, digits, `-` and `_`, at most 128 characters.',
        propertyNames: { pattern: SLUG_RE.source },
        additionalProperties: agentBlockV3Schema(),
      },
    },
    additionalProperties: false,
  };
}

/** The published document. `kortix.v3.schema.json` serves the same bytes for files that still name it. */
export const KORTIX_JSON_SCHEMA: JsonSchemaFragment = buildManifestSchema();

/** The manifest JSON Schema (`kortix schema`, `/schema/kortix.schema.json`, the kortix-system skill). */
export function manifestJsonSchema(): JsonSchemaFragment {
  return KORTIX_JSON_SCHEMA;
}

/** A `tasks` / `datasets` value of an eval suite: one path, or a list of paths and `{ path }` / `{ name, version }` tables. */
function evalSourcesSchema(description: string): JsonSchemaFragment {
  return {
    description,
    anyOf: [
      { type: 'string' },
      {
        type: 'array',
        items: {
          anyOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'A repository path: one task folder (it holds `task.toml`) or a folder of task folders.' },
                name: {
                  type: 'string',
                  description:
                    'A Harbor Hub package `org/name` (under `tasks` a task, under `datasets` a dataset), optionally `@ref`; or a dataset of the legacy Harbor registry, such as `terminal-bench`.',
                },
                git_url: { type: 'string', description: 'A public git repository (https). `path` is inside it.' },
                git_commit_id: { type: 'string', description: 'The commit, branch or tag of `git_url`. Default: its default branch.' },
                version: { type: ['string', 'number'], description: 'The legacy registry dataset version, such as `2.0`, or a Harbor Hub ref.' },
                ref: { type: 'string', description: 'A Harbor Hub ref: a tag (`latest`), a revision (`3`) or `sha256:<digest>`. Default: `latest`.' },
                task_names: { type: 'array', items: { type: 'string' }, description: 'Glob patterns of task names to keep.' },
                exclude_task_names: { type: 'array', items: { type: 'string' }, description: 'Glob patterns of task names to leave out.' },
                n_tasks: { type: 'integer', minimum: 1, description: 'Keep at most this many tasks, in name order.' },
              },
            },
          ],
        },
      },
    ],
  };
}

/** `evals`: suite name → a job config in Harbor's job config field names (`./evals.ts`). */
function evalsSchema(): JsonSchemaFragment {
  return {
    type: ['object', 'null'],
    description:
      'Eval suites. Each suite runs agents on Harbor-format tasks (an instruction, a sandbox and `tests/test.sh`, which writes the reward) and scores them. A suite is a job config in the field names of a Harbor job config, or `config: <path>` to a Harbor job config file. Start one with `kortix evals run <suite>`. Needs the `evals` feature.',
    additionalProperties: {
      type: 'object',
      properties: {
        config: { type: 'string', description: 'A repository path to a Harbor job config (`.yaml`, `.yml` or `.json`). The other keys of the suite override its fields.' },
        tasks: evalSourcesSchema('The tasks to run: a repository path, or a list of them.'),
        datasets: evalSourcesSchema('Folders of tasks, Harbor Hub datasets (`{ name: terminal-bench/terminal-bench-2-1 }`), or datasets of the legacy Harbor registry (`{ name: terminal-bench, version: "2.0" }`).'),
        agents: {
          description: 'The agents to score. Default: `oracle`, which runs each task\'s `solution/solve.sh` and proves the task is solvable.',
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', description: 'An agent of this project, `oracle` (runs `solution/solve.sh`) or `nop` (does nothing).' },
                  model_name: { type: 'string', description: 'A `provider/model` id. Absent: the agent\'s own model.' },
                  override_timeout_sec: { type: 'number', exclusiveMinimum: 0, description: 'Replaces each task\'s `agent.timeout_sec`.' },
                  max_timeout_sec: { type: 'number', exclusiveMinimum: 0, description: 'Caps each task\'s `agent.timeout_sec`.' },
                },
              },
            ],
          },
        },
        job_name: { type: 'string', description: 'The name of each job of the suite. Default: `<suite>-<timestamp>`.' },
        n_attempts: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'Trials per task and agent.' },
        n_concurrent_trials: { type: 'integer', minimum: 1, maximum: 32, default: 4, description: 'Trials running at once.' },
        timeout_multiplier: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Multiplies every task timeout.' },
        agent_timeout_multiplier: { type: 'number', exclusiveMinimum: 0, description: 'Multiplies the agent timeout. Wins over `timeout_multiplier`.' },
        verifier_timeout_multiplier: { type: 'number', exclusiveMinimum: 0, description: 'Multiplies the verifier timeout. Wins over `timeout_multiplier`.' },
        retry: {
          type: 'object',
          description: 'Run a trial again after an error the error policy marks as retryable.',
          properties: {
            max_retries: { type: 'integer', minimum: 0, maximum: 10, default: 0 },
            include_exceptions: { type: 'array', items: { type: 'string' } },
            exclude_exceptions: { type: 'array', items: { type: 'string' } },
          },
        },
        override_error_policy: {
          type: 'object',
          description: 'Exception type → `{ should_retry, should_grade, has_valid_reward }`.',
          additionalProperties: {
            type: 'object',
            properties: { should_retry: { type: 'boolean' }, should_grade: { type: 'boolean' }, has_valid_reward: { type: 'boolean' } },
          },
        },
        metrics: {
          type: 'array',
          description: 'How rewards aggregate across trials. Default: `mean`.',
          items: { anyOf: [{ type: 'string', enum: ['mean', 'sum', 'min', 'max'] }, { type: 'object', properties: { type: { type: 'string', enum: ['mean', 'sum', 'min', 'max'] } } }] },
        },
        environment: {
          type: 'object',
          properties: {
            sandbox: { type: 'string', description: 'A `sandbox.templates` slug every trial boots. Absent: each agent\'s own sandbox.' },
            delete: { type: 'boolean', default: true, description: 'Stop each trial\'s sandbox when the trial ends.' },
          },
        },
        verifier: {
          type: 'object',
          properties: {
            disable: { type: 'boolean', default: false, description: 'Run no verifier: trials end with no reward.' },
            env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Variables added to every task\'s `[verifier.env]`.' },
          },
        },
      },
    },
  };
}
