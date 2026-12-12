/**
 * The agent page's address: five tabs, and a view inside Access and Runtime.
 * The page draws them as ONE left rail in three groups (2026-11-03, the
 * Settings-style rail is back): General (Overview, Basics, People, Triggers),
 * Access (one row per grant) and Runtime (Model, Tools, Workspace). The
 * address keeps its two levels, so every link still resolves.
 *
 *   ?tab=overview | basics | access | runtime | triggers
 *   ?tab=access&view=connectors | secrets | skills | tools | extensions | drives | apps | permissions | …
 *   ?tab=runtime&view=model | workspace
 *
 * The page used to be a rail of seventeen `?section=<key>` topics, then six
 * tabs. Tools moved from Runtime to Access (2026-10-27): `?tab=runtime&view=tools`
 * opens Access; the rail still lists Tools under Runtime. Every old link still
 * resolves: `resolveAgentLocation` maps `?section=` onto a tab and a view.
 * Instructions and People are no tabs: the
 * instructions are edited on the Overview, and People is the header's Share
 * dialog. Their old links open the Overview with the instructions in focus or
 * the Share dialog open (`open`).
 */

import type { AGENT_BLOCK_KEYS_V3 } from '@kortix/manifest-schema';

import type { AgentConfigSectionKey } from '../sections/view/agent-editor';

export const AGENT_TABS = ['overview', 'basics', 'access', 'runtime', 'triggers'] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** Access views, in the order of an `agents.<name>` block in kortix.yaml. */
export const ACCESS_VIEWS = [
  'agents',
  'channels',
  'tools',
  'skills',
  'commands',
  'extensions',
  'connectors',
  'secrets',
  'apps',
  'actions',
  // Last: the one row that is not an `agents.<name>` key (Files folder grants).
  'drives',
] as const satisfies readonly AgentConfigSectionKey[];
export type AccessView = (typeof ACCESS_VIEWS)[number];

export const RUNTIME_VIEWS = ['model', 'workspace'] as const satisfies readonly AgentConfigSectionKey[];
export type RuntimeView = (typeof RUNTIME_VIEWS)[number];

/** The URL word for a view. `actions` reads as `permissions` in a link. */
export function viewParam(view: AgentConfigSectionKey): string {
  return view === 'actions' ? 'permissions' : view;
}

function viewFromParam(value: string | null): AgentConfigSectionKey | null {
  if (!value) return null;
  if (value === 'permissions') return 'actions';
  return value as AgentConfigSectionKey;
}

/** Which tab owns a legacy `?section=` key. */
function tabOfSection(section: AgentConfigSectionKey): AgentTab {
  if ((ACCESS_VIEWS as readonly string[]).includes(section)) return 'access';
  if ((RUNTIME_VIEWS as readonly string[]).includes(section)) return 'runtime';
  if (section === 'instructions' || section === 'people') return 'overview';
  return section as AgentTab;
}

/** What a retired tab's link opens on the Overview. */
export type AgentOverlay = 'instructions' | 'share';
const RETIRED_TABS: Record<string, AgentOverlay> = { instructions: 'instructions', people: 'share' };

export interface AgentLocation {
  tab: AgentTab;
  /** The Access or Runtime view; null on every other tab. */
  view: AgentConfigSectionKey | null;
  /** Set by a retired tab's link: the instructions in focus, or the Share dialog open. */
  open?: AgentOverlay;
}

/**
 * The tab and view a URL names, limited to what this agent has (`tabs`, and
 * `views` for Access and Runtime). An unknown or unavailable value falls back
 * to the first entry, never to a blank page.
 */
export function resolveAgentLocation(
  params: { tab: string | null; view: string | null; section: string | null },
  tabs: readonly AgentTab[],
  views: readonly AgentConfigSectionKey[],
): AgentLocation {
  const retired = RETIRED_TABS[params.tab ?? ''] ?? (params.tab ? undefined : RETIRED_TABS[params.section ?? '']);
  if (retired) return { tab: 'overview', view: null, open: retired };
  let tab = (params.tab as AgentTab | null) ?? null;
  let view = viewFromParam(params.view);
  const legacy = viewFromParam(params.section);
  if (!tab && legacy) {
    tab = tabOfSection(legacy);
    view = tab === 'access' || tab === 'runtime' ? legacy : null;
  }
  // A view that moved tabs (Tools: Runtime → Access) follows its view.
  if ((tab === 'access' || tab === 'runtime') && view && tabOfSection(view) !== tab) {
    const owner = tabOfSection(view);
    if (owner === 'access' || owner === 'runtime') tab = owner;
  }
  if (!tab || !tabs.includes(tab)) tab = tabs[0] ?? 'overview';
  if (tab !== 'access' && tab !== 'runtime') return { tab, view: null };
  const own = (tab === 'access' ? ACCESS_VIEWS : RUNTIME_VIEWS) as readonly AgentConfigSectionKey[];
  const available = own.filter((key) => views.includes(key));
  return { tab, view: view && available.includes(view) ? view : (available[0] ?? null) };
}

export function agentLocationHref(pathname: string, tab: AgentTab, view?: AgentConfigSectionKey | null): string {
  if (tab === 'overview' && !view) return pathname;
  return view ? `${pathname}?tab=${tab}&view=${viewParam(view)}` : `${pathname}?tab=${tab}`;
}

/** The href of a legacy section key: where an old Overview row or link lands now. */
export function sectionLocationHref(pathname: string, section: AgentConfigSectionKey): string {
  const tab = tabOfSection(section);
  return agentLocationHref(pathname, tab, tab === 'access' || tab === 'runtime' ? section : null);
}

/**
 * Where every `agents.<name>` key in kortix.yaml is edited: one rail row per
 * key. `agent-tabs.test.ts` fails when the manifest schema gains a key this
 * map lacks, so no key is ever invisible on the agent page.
 */
const OVERVIEW_ROW = 'overview';

export const YAML_KEY_ROW = {
  title: OVERVIEW_ROW,
  description: OVERVIEW_ROW,
  prompt: OVERVIEW_ROW,
  prompt_file: 'overview',
  enabled: 'basics',
  hidden: 'basics',
  mode: 'basics',
  primary: 'basics',
  space: 'basics',
  color: 'basics',
  model: 'model',
  variant: 'model',
  temperature: 'model',
  top_p: 'model',
  steps: 'model',
  options: 'model',
  run: 'model',
  timeout: 'model',
  tools: 'tools',
  codemode: 'tools',
  context: 'tools',
  permission: 'tools',
  skills: 'skills',
  // Deprecated: which agents this one calls is a rule in its Agents view.
  subagents: 'agents',
  commands: 'commands',
  extensions: 'extensions',
  connectors: 'connectors',
  connectors_required: 'connectors',
  policy_sets: 'connectors',
  secrets: 'secrets',
  apps: 'apps',
  kortix_permissions: 'actions',
  environment: 'workspace',
} as const satisfies Record<(typeof AGENT_BLOCK_KEYS_V3)[number], AgentRailKey>;

/** The editor draft's wire names for a kortix.yaml key (v2 aliases included). */
const WIRE_KEY: Record<string, string> = {
  file: 'prompt_file',
  kortix_cli: 'kortix_permissions',
  connectors_personal: 'connectors_required',
  // The deprecated wire name of `environment` (a template slug is the environment of that name).
  sandbox: 'environment',
};

function fields(block: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(block)) {
    if (key === 'behavior' && value && typeof value === 'object') {
      for (const [inner, v] of Object.entries(value)) out.set(`behavior.${inner}`, JSON.stringify(v));
    } else out.set(key, JSON.stringify(value));
  }
  return out;
}

/** One row of the agent page's rail: a tab with no views, or a view. */
export type AgentRailKey = 'overview' | 'triggers' | AgentConfigSectionKey;

/** The rail row a location shows. */
export function railKeyOf(location: AgentLocation): AgentRailKey {
  if (location.view) return location.view;
  return location.tab === 'triggers' || location.tab === 'basics' ? location.tab : 'overview';
}

/**
 * The rail rows that hold an unsaved edit: each changed field of the draft,
 * mapped to the row that edits it (`YAML_KEY_ROW`). An unknown field lands
 * on Model, the row for the agent's runtime knobs.
 */
export function changedItems(draft: object, baseline: object): AgentRailKey[] {
  const a = fields(draft as Record<string, unknown>);
  const b = fields(baseline as Record<string, unknown>);
  const changed = new Set<AgentRailKey>();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) === b.get(key)) continue;
    const yamlKey = WIRE_KEY[key] ?? key.replace(/^behavior\./, '');
    changed.add((YAML_KEY_ROW as Record<string, AgentRailKey>)[yamlKey] ?? 'model');
  }
  return [...changed];
}

// ─── The one agent editor (flag `kortix_bot`) ───────────────────────────────
//
// With `kortix_bot` on, the workspace settings agent page and the chat's
// settings dialog render ONE editor (`agent-editor.tsx`) with one nav: four
// groups and Advanced, twelve rows. A row holds every sub-section that used
// to be its own rail row, under section headings. The address is
// `?tab=<row>[&view=<focus>]`: `view` names the sub-section a link points at.
// Every old `?tab=` / `?view=` / `?section=` word still resolves to the row
// that holds it now (`resolveAgentEditorRow`). With the flag off the page
// keeps the rail above (`AGENT_TABS`), unchanged.

export const AGENT_EDITOR_ROWS = [
  'general',
  'instructions',
  'model',
  'people',
  'channels',
  'triggers',
  'connections',
  'apps',
  'files',
  'secrets',
  'identity',
  'kortix',
  'rules',
  'skills',
  'tools',
  'extensions',
  'commands',
  'workspace',
] as const;
export type AgentEditorRow = (typeof AGENT_EDITOR_ROWS)[number];

/** The nav's groups, in order. Advanced has no heading. */
export const AGENT_EDITOR_GROUPS = [
  { key: 'agent', rows: ['general', 'instructions', 'model'] },
  { key: 'reach', rows: ['people', 'channels', 'triggers'] },
  { key: 'work', rows: ['connections', 'apps', 'files', 'secrets', 'identity'] },
  { key: 'boundary', rows: ['kortix', 'rules'] },
  { key: 'build', rows: ['skills', 'tools', 'extensions', 'commands', 'workspace'] },
] as const satisfies ReadonlyArray<{ key: string; rows: readonly AgentEditorRow[] }>;
export type AgentEditorGroup = (typeof AGENT_EDITOR_GROUPS)[number]['key'];

/** A sub-section a link may point at inside its row: the old rail row's word. */
export type AgentEditorFocus =
  | 'basics'
  | 'skills'
  | 'commands'
  | 'extensions'
  | 'tools'
  | 'workspace'
  | 'agents'
  | 'actions'
  | 'drives';

export interface AgentEditorLocation {
  row: AgentEditorRow;
  /** The sub-section the link named; the row scrolls it into view. */
  focus?: AgentEditorFocus;
}

/**
 * Where each word a link can carry lands: the new rows themselves, the old
 * tabs (`overview`, `basics`, `access`, `runtime`, the retired `instructions`
 * and `people`), every old view or section, and the Bot modal's panes
 * (`access` meant People there; as a URL word it was the old Access tab).
 */
const EDITOR_LOCATION_OF: Record<string, AgentEditorLocation> = {
  general: { row: 'general' },
  instructions: { row: 'instructions' },
  model: { row: 'model' },
  people: { row: 'people' },
  channels: { row: 'channels' },
  triggers: { row: 'triggers' },
  connections: { row: 'connections' },
  apps: { row: 'apps' },
  files: { row: 'files' },
  secrets: { row: 'secrets' },
  identity: { row: 'identity' },
  kortix: { row: 'kortix' },
  rules: { row: 'rules' },
  // Advanced split into its own rows; its old address opens the first.
  advanced: { row: 'skills' },
  // Old tabs.
  overview: { row: 'general' },
  basics: { row: 'general', focus: 'basics' },
  // The old Access tab opened its first view, Tools.
  access: { row: 'tools' },
  runtime: { row: 'model' },
  // Old views and sections.
  agents: { row: 'rules', focus: 'agents' },
  actions: { row: 'rules', focus: 'actions' },
  permissions: { row: 'rules', focus: 'actions' },
  connectors: { row: 'connections' },
  drives: { row: 'files', focus: 'drives' },
  skills: { row: 'skills' },
  commands: { row: 'commands' },
  extensions: { row: 'extensions' },
  tools: { row: 'tools' },
  workspace: { row: 'workspace' },
  // The Bot modal's Capabilities pane, and the row's first name.
  capabilities: { row: 'identity' },
  abilities: { row: 'identity' },
};

/** The location one word names, or null for a word no link ever carried. */
export function agentEditorLocationOf(word: string | null | undefined): AgentEditorLocation | null {
  return (word && Object.hasOwn(EDITOR_LOCATION_OF, word) ? EDITOR_LOCATION_OF[word] : null) ?? null;
}

/**
 * The row and sub-section a URL names, limited to the rows this viewer has
 * (`rows`). A view names the row more precisely than its tab
 * (`?tab=access&view=connectors` is Connections), then the tab, then a legacy
 * `?section=`. An unknown or unavailable word falls back to the first row,
 * never to a blank pane.
 */
export function resolveAgentEditorRow(
  params: { tab: string | null; view: string | null; section: string | null },
  rows: readonly AgentEditorRow[],
): AgentEditorLocation {
  const fromView = agentEditorLocationOf(params.view);
  const found = fromView ?? agentEditorLocationOf(params.tab) ?? agentEditorLocationOf(params.section);
  if (found && rows.includes(found.row)) return found;
  return { row: rows[0] ?? 'general' };
}

/** The href of a row: General is the bare path. */
export function agentEditorHref(pathname: string, row: AgentEditorRow, focus?: AgentEditorFocus | null): string {
  if (row === 'general' && !focus) return pathname;
  return focus ? `${pathname}?tab=${row}&view=${focus}` : `${pathname}?tab=${row}`;
}

/**
 * Where every `agents.<name>` key in kortix.yaml is edited in the one editor.
 * `agent-tabs.test.ts` fails when the manifest schema gains a key this map
 * lacks, so no key is ever invisible.
 */
export const YAML_KEY_EDITOR_ROW = {
  title: EDITOR_LOCATION_OF.general.row,
  description: EDITOR_LOCATION_OF.general.row,
  enabled: 'general',
  hidden: 'general',
  mode: 'general',
  primary: 'general',
  space: 'general',
  color: 'general',
  prompt: EDITOR_LOCATION_OF.instructions.row,
  prompt_file: 'instructions',
  model: 'model',
  variant: 'model',
  temperature: 'model',
  top_p: 'model',
  steps: 'model',
  options: 'model',
  run: 'model',
  timeout: 'model',
  connectors: 'connections',
  connectors_required: 'connections',
  policy_sets: 'connections',
  apps: 'apps',
  secrets: 'secrets',
  // Deprecated: which agents this one calls is a rule in its Rules row.
  subagents: 'rules',
  kortix_permissions: 'kortix',
  tools: 'tools',
  codemode: 'tools',
  context: 'tools',
  permission: 'tools',
  skills: 'skills',
  commands: 'commands',
  extensions: 'extensions',
  environment: 'workspace',
} as const satisfies Record<(typeof AGENT_BLOCK_KEYS_V3)[number], AgentEditorRow>;

/** The editor rows that hold an unsaved edit. An unknown field lands on Workspace. */
export function changedEditorRows(draft: object, baseline: object): AgentEditorRow[] {
  const a = fields(draft as Record<string, unknown>);
  const b = fields(baseline as Record<string, unknown>);
  const changed = new Set<AgentEditorRow>();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) === b.get(key)) continue;
    const yamlKey = WIRE_KEY[key] ?? key.replace(/^behavior\./, '');
    changed.add((YAML_KEY_EDITOR_ROW as Record<string, AgentEditorRow>)[yamlKey] ?? 'workspace');
  }
  return AGENT_EDITOR_ROWS.filter((row) => changed.has(row));
}

/** Edit distance, for the not-found page's "did you mean". */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length];
}

/** The agent name closest to a missing one, when it is close enough to be a typo. */
export function closestAgentName(missing: string, names: readonly string[]): string | null {
  let best: { name: string; d: number } | null = null;
  for (const name of names) {
    const d = name.includes(missing) || missing.includes(name) ? 1 : distance(missing, name);
    if (!best || d < best.d) best = { name, d };
  }
  return best && best.d <= Math.max(2, Math.floor(missing.length / 3)) ? best.name : null;
}
