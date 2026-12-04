import {
  CommandIcon,
  CpuIcon,
  CubeIcon,
  FileTextIcon,
  GlobeIcon,
  HardDriveIcon,
  type Icon,
  KeyIcon,
  LightningIcon,
  PlugsConnectedIcon,
  PuzzlePieceIcon,
  SlidersHorizontalIcon,
  SquaresFourIcon,
  TerminalWindowIcon,
  TimerIcon,
  TreeStructureIcon,
  UsersIcon,
  WrenchIcon,
} from '@phosphor-icons/react';

import { useLocalizedUiCatalog } from '../../../i18n/ui-catalog/use-localized-ui-catalog';

/**
 * The agent page's topics, their group headings and glyphs: a module of its
 * own, so the workspace sidebar (the agent rail's settings rows) names and
 * draws them without loading the editor.
 */
/** The rail's group headings, in order. */
export const AGENT_CONFIG_SECTION_GROUPS = ['General', 'Access', 'Runtime'] as const;
export type AgentConfigSectionGroup = (typeof AGENT_CONFIG_SECTION_GROUPS)[number];

/**
 * The page's topics, in rail order, each under a group heading.
 *
 * General is the agent itself and who runs it: the overview (the agent at a
 * glance, every grant summarized), its instructions, people, triggers and the
 * basic switches. Access is one topic per grant set — skills, connectors, secrets,
 * Apps, project actions — each its own page (Marko, 2026-09-03: "split up
 * ACCESS … into its own standalone menu items on the left & we can have nicer
 * UX/UI for each"). Runtime is what a session runs on: model, tools,
 * workspace.
 *
 * `apps` is listed here unconditionally: Apps is generally available, so every
 * project gets the grant page.
 */
export const AGENT_CONFIG_SECTIONS = [
  { key: 'overview', label: 'Overview', group: 'General' },
  { key: 'instructions', label: 'Instructions', group: 'General' },
  { key: 'people', label: 'People', group: 'General' },
  { key: 'triggers', label: 'Triggers', group: 'General' },
  { key: 'basics', label: 'Basics', group: 'General' },
  { key: 'skills', label: 'Skills', group: 'Access' },
  { key: 'subagents', label: 'Agents', group: 'Access' },
  { key: 'tools', label: 'Tools', group: 'Access' },
  { key: 'commands', label: 'Commands', group: 'Access' },
  { key: 'extensions', label: 'Extensions', group: 'Access' },
  { key: 'connectors', label: 'Connectors', group: 'Access' },
  { key: 'secrets', label: 'Secrets', group: 'Access' },
  { key: 'apps', label: 'Apps', group: 'Access' },
  { key: 'drives', label: 'Drives', group: 'Access' },
  { key: 'actions', label: 'Kortix permissions', group: 'Access' },
  { key: 'model', label: 'Model', group: 'Runtime' },
  { key: 'workspace', label: 'Workspace', group: 'Runtime' },
] as const satisfies readonly { key: string; label: string; group: AgentConfigSectionGroup }[];

export function useLocalizedAgentConfigCatalog() {
  return useLocalizedUiCatalog({
    groups: AGENT_CONFIG_SECTION_GROUPS,
    sections: AGENT_CONFIG_SECTIONS,
  });
}

export type AgentConfigSectionKey = (typeof AGENT_CONFIG_SECTIONS)[number]['key'];

/** One glyph per section: the Overview rows and the Access switcher draw the same one. */
export const SECTION_ICON: Record<AgentConfigSectionKey, Icon> = {
  overview: SquaresFourIcon,
  instructions: FileTextIcon,
  people: UsersIcon,
  basics: SlidersHorizontalIcon,
  triggers: TimerIcon,
  skills: LightningIcon,
  subagents: TreeStructureIcon,
  commands: CommandIcon,
  extensions: PuzzlePieceIcon,
  connectors: PlugsConnectedIcon,
  secrets: KeyIcon,
  apps: GlobeIcon,
  drives: HardDriveIcon,
  actions: TerminalWindowIcon,
  model: CpuIcon,
  tools: WrenchIcon,
  workspace: CubeIcon,
};
