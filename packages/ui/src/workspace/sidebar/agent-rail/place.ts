import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';

import {
  ACCESS_VIEWS,
  AGENT_TABS,
  RUNTIME_VIEWS,
  railKeyOf,
  resolveAgentLocation,
  sectionLocationHref,
  type AgentRailKey,
} from '../../../customize/agents/agent-tabs';
import type { AgentConfigSectionKey } from '../../../customize/sections/view/agent-config-sections';

/**
 * What the agent rail's panel (`agent_rail`) shows: one agent (its settings
 * and its sessions) or the workspace settings (Customize). The shared pages
 * (Review, Drive, Apps, Goals, Calendar, All sessions) are rail buttons of
 * their own and keep the panel on the last agent.
 */
export type RailPlace = { kind: 'project' } | { kind: 'agent'; name: string };

/** Workspace settings: the rail's Customize button. */
export const PROJECT_PLACE: RailPlace = { kind: 'project' };
export const MY_KORTIX_PLACE: RailPlace = { kind: 'agent', name: MY_KORTIX_AGENT_NAME };

export function samePlace(a: RailPlace | null | undefined, b: RailPlace | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && (a.kind === 'project' || a.name === (b as { name: string }).name);
}

/** Workspace settings pages. */
const SETTINGS_SEGMENTS = new Set(['admin', 'customize', 'members']);

/**
 * The place a route belongs to, when the route alone decides it:
 * - an agent's own page (`/admin/agents/<name>`) or its direct messages
 *   (`/dm/<name>`) is that agent;
 * - a session (`/sessions/<id>`) is the session's agent, which the caller
 *   reads: `'session'`;
 * - workspace settings (the rest of `/admin`) is the project;
 * - a shared page, the home and an unknown page decide nothing: `null`.
 */
export function routePlace(pathname: string | null | undefined, projectId: string): RailPlace | 'session' | null {
  if (!pathname) return null;
  const marker = `/workspaces/${projectId}/`;
  const at = pathname.indexOf(marker);
  if (at < 0) return null;
  const rest = pathname.slice(at + marker.length).split(/[?#]/)[0]!.split('/').filter(Boolean);
  const [first, second, third] = rest;
  if (!first) return null;
  if (first === 'admin' && second === 'agents' && third) return { kind: 'agent', name: safeDecode(third) };
  if (first === 'dm' && second) return { kind: 'agent', name: safeDecode(second) };
  if (first === 'sessions' && second) return 'session';
  if (SETTINGS_SEGMENTS.has(first)) return PROJECT_PLACE;
  return null;
}

/**
 * The place the panel shows. In order: the place the person just picked on
 * the rail, while they are still on the page they picked it on; the route's
 * place (a session's is its agent, once known); the last agent; My Kortix.
 */
export function resolvePlace(input: {
  routed: RailPlace | 'session' | null;
  sessionAgent: string | null | undefined;
  chosen: RailPlace | null;
  /** The last agent the panel showed. */
  lastAgent: string | null | undefined;
}): RailPlace {
  if (input.chosen) return input.chosen;
  if (input.routed === 'session' && input.sessionAgent) return { kind: 'agent', name: input.sessionAgent };
  if (input.routed && input.routed !== 'session') return input.routed;
  return input.lastAgent ? { kind: 'agent', name: input.lastAgent } : MY_KORTIX_PLACE;
}

/** One settings row of an agent's sidebar: one row of its page's own rail, which the sidebar replaces. */
export type AgentSettingsKey = AgentRailKey | 'people';

/**
 * The agent's settings in its sidebar, right under New session: the four a
 * person sets an agent up with are rows of their own; every other row of the
 * agent page sits in the More menu. Together they are every row of the agent
 * page's rail, so the page needs no rail of its own while the agent rail is on.
 */
export const AGENT_SETTINGS_ROWS: readonly AgentSettingsKey[] = ['overview', 'triggers', 'connectors', 'skills'];
export const AGENT_SETTINGS_MORE: readonly AgentSettingsKey[] = [
  'drives',
  'apps',
  'subagents',
  'people',
  'model',
  'secrets',
  'actions',
  'basics',
  'commands',
  'extensions',
  'tools',
  'workspace',
];

/** The href of one settings row, on the agent page at `agentPath` (`agentHref`). */
export function agentSettingsHref(agentPath: string, key: AgentSettingsKey): string {
  if (key === 'overview') return agentPath;
  // People is a retired tab: its link opens the agent page's Share dialog.
  if (key === 'people' || key === 'triggers' || key === 'basics') return `${agentPath}?tab=${key}`;
  return sectionLocationHref(agentPath, key);
}

/** The settings row that is current on the agent page at `search`. */
export function currentAgentSettingsKey(search: string | URLSearchParams | null | undefined): AgentSettingsKey {
  const params = typeof search === 'string' || !search ? new URLSearchParams(search ?? '') : search;
  const location = resolveAgentLocation(
    { tab: params.get('tab'), view: params.get('view'), section: params.get('section') },
    AGENT_TABS,
    [...ACCESS_VIEWS, ...RUNTIME_VIEWS] as AgentConfigSectionKey[],
  );
  if (location.open === 'share') return 'people';
  return railKeyOf(location);
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
