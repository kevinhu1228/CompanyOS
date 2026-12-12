'use client';

/**
 * The one agent editor (flag `kortix_bot`): one component tree, two hosts.
 *
 *  - `page`: the workspace settings agent page (`agent-page.tsx`). The URL
 *    names the row (`?tab=<row>[&view=<focus>]`); a link off the page while
 *    dirty asks first; ⌘S saves.
 *  - `dialog`: the chat's settings dialog (`agent-editor-dialog.tsx`). Local
 *    state names the row; a close while dirty asks first. Rows whose screens
 *    write the page URL (Triggers, Kortix Apps) link out to the page instead.
 *
 *   ┌ Agent     ┬ the row, one centered column            ┐
 *   │  General  │                                         │
 *   │  …        │                                         │
 *   │ Reach     │                                         │
 *   │ Work      │                                         │
 *   │ Boundary  │                                         │
 *   │ Advanced  │                                         │
 *   └─────────── [ Unsaved changes · General  Discard  Save ]
 *
 * Thirteen rows in four groups and Advanced (`AGENT_EDITOR_GROUPS`). A row
 * holds what used to be several rail rows, as sections under headings; an
 * old link names one of them and lands on it (`resolveAgentEditorRow`).
 *
 * Who may write what, and through which route (`AgentEditorMode`):
 *  - `config`: `project.agent.write` on an editable project. The Save bar
 *    writes the whole `agents.<name>` block (`PUT /agents/:name/config`).
 *  - `bot`: a Personal agent's owner without that right. The Save bar writes
 *    the fields the Bot API takes (`PATCH /bots/:id`: name, description,
 *    instructions, model, color), then the agent-config read is refreshed.
 *  - `read`: values only.
 * The Bot's own switches (Identity: capabilities and its folder; sharing) are not kortix.yaml
 * keys: they save at once through the Bot API in every mode.
 */

import {
  type AgentConfigBlock,
  type Bot,
  type BotUpdateInput,
  getAgentConfig,
  isPrimaryAgent,
  modelRefToKey,
  type ProjectConfigSummary,
  readProjectFile,
} from '@kortix/sdk';
import { useFeatureFlag, useUpdateBot } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  ChatsCircleIcon,
  CpuIcon,
  FileTextIcon,
  HardDriveIcon,
  IdentificationCardIcon,
  KeyIcon,
  LockSimpleIcon,
  PlugsConnectedIcon,
  ListChecksIcon,
  ShieldIcon,
  SparkleIcon,
  WrenchIcon,
  PuzzlePieceIcon,
  TerminalWindowIcon,
  CubeIcon,
  SlidersHorizontalIcon,
  SquaresFourIcon,
  TimerIcon,
  UsersIcon,
} from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { SETTINGS_SIDEBAR_WIDTH_PX } from '../../internal/components/nav-rail';
import { useSaveShortcut } from '../../internal/hooks/use-save-shortcut';
import { useSpacesEnabled } from '../../internal/lib/space-scope';
import { agentConfigQueryKey, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { agentHref, capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../internal/lib/utils';
import { Alert, AlertActions, AlertDescription, AlertMedia, AlertTitle } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiComponents, useUiPathname, useUiRouter, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { AgentConnections } from '../access/agent-connections';
import type { RulesDraftHost } from '../connectors/detail/connector-tools';
import { SecretsPage } from '../secrets/secrets-page';
import { configEntitySourcePath } from '../sections/component/config-entity-source-path';
import {
  AgentConfigSections,
  registryGrantOptions,
  useAgentDraft,
  useAgentEditorOptions,
} from '../sections/view/agent-editor';
import { EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import { ToolsSection } from '../sections/view/permission-editor';
import { useAgentGrant } from '../shared/agent-resource-scope';
import { CapabilityShellEmbedProvider } from '../shared/capability-page-shell';
import { LeaveGuardProvider, useUnsavedChangesGuard } from '../shared/leave-guard';
import { toArray } from '../shared/utils';
import { ExtensionsPage, SkillsPage, ToolsPage } from '../skills/skills-page';
import { TriggersPage } from '../triggers/triggers-page';
import { editConfigPrompt, useConfigureThread } from '../use-configure-thread';
import { AgentApprovalRules } from './agent-approval-rules';
import { AgentChannels, useAgentChannelRows } from './agent-channels';
import { AgentModel } from './agent-detail-aside';
import { AgentDrivesSection } from './agent-drives-section';
import { AgentGeneral, draftTitle } from './agent-editor-general';
import {
  Embedded,
  grantsAppRead,
  ProjectModelsLink,
  type RenderAgentApps,
  stripFrontmatter,
  useAgentUseCounts,
  useCanManageMembers,
} from './agent-editor-parts';
import { AgentFolderRows, AgentIdentity, identityKinds, identityOn, useAvailableCapabilities } from './agent-identity';
import { AgentInstructions } from './agent-instructions';
import { AgentKortixView } from './agent-kortix-view';
import { AgentModelView } from './agent-model-view';
import { grantCount } from './agent-overview';
import { LeaveDialog, SaveBar, useInPageNavigate } from './agent-page-chrome';
import { AgentPeople } from './agent-people';
import {
  AGENT_EDITOR_GROUPS,
  AGENT_EDITOR_ROWS,
  type AgentEditorFocus,
  type AgentEditorLocation,
  type AgentEditorRow,
  agentEditorHref,
  changedEditorRows,
  resolveAgentEditorRow,
} from './agent-tabs';

type Agent = ProjectConfigSummary['agents'][number];

export type AgentEditorHost = 'page' | 'dialog';
export type AgentEditorMode = 'config' | 'bot' | 'read';

const ROW_ICON: Record<AgentEditorRow, ComponentType<{ className?: string }>> = {
  general: SquaresFourIcon,
  instructions: FileTextIcon,
  model: CpuIcon,
  people: UsersIcon,
  channels: ChatsCircleIcon,
  triggers: TimerIcon,
  connections: PlugsConnectedIcon,
  apps: AppWindowIcon,
  files: HardDriveIcon,
  secrets: KeyIcon,
  identity: IdentificationCardIcon,
  kortix: ShieldIcon,
  rules: ListChecksIcon,
  skills: SparkleIcon,
  tools: WrenchIcon,
  extensions: PuzzlePieceIcon,
  commands: TerminalWindowIcon,
  workspace: CubeIcon,
};

/**
 * The mode a viewer edits in. `config` needs the agent-config write and an
 * editable answer; `bot` is the owner of a Personal agent (the Bot API's
 * `access.configure`) without it. My Kortix is never written here. Pure.
 */
export function agentEditorMode({
  canWriteConfig,
  bot,
}: {
  /** `project.agent.write` and an editable agent-config answer. */
  canWriteConfig: boolean;
  bot: Pick<Bot, 'access' | 'builtin'> | null;
}): AgentEditorMode {
  if (bot?.builtin) return 'read';
  if (canWriteConfig) return 'config';
  return bot?.access.configure ? 'bot' : 'read';
}

/**
 * The rows one viewer gets, in nav order. Pure.
 *
 *  - Connections, Apps, Secrets and Advanced write kortix.yaml grants: `config` only.
 *    Apps also needs the host's Kortix Apps screen (`appsScreen`).
 *  - Files is the agent's own folder (a Bot) and its drive grants (`drives`, `config`).
 *  - Identity is a Bot's built-ins: its folder, and each capability on in the workspace.
 *  - My Kortix (`builtin`): General, and Identity while a capability is on; Kortix owns the rest.
 */
export function agentEditorRows({
  mode,
  isBot,
  builtin = false,
  drivesOn,
  capabilities,
  appsScreen = true,
}: {
  mode: AgentEditorMode;
  isBot: boolean;
  builtin?: boolean;
  drivesOn: boolean;
  /** A capability is on in the workspace (or the flags still load). */
  capabilities: boolean;
  /** The host renders Kortix Apps here, or links out to a page that does. */
  appsScreen?: boolean;
}): AgentEditorRow[] {
  if (builtin) return capabilities ? ['general', 'identity'] : ['general'];
  const offered = (row: AgentEditorRow): boolean => {
    switch (row) {
      case 'connections':
      case 'secrets':
      case 'skills':
      case 'tools':
      case 'extensions':
      case 'commands':
      case 'workspace':
        return mode === 'config';
      case 'apps':
        return mode === 'config' && appsScreen;
      case 'files':
        return isBot || (drivesOn && mode === 'config');
      case 'identity':
        return isBot && capabilities;
      default:
        return true;
    }
  };
  return AGENT_EDITOR_ROWS.filter(offered);
}

/**
 * The Bot API write a `bot`-mode Save sends: the fields it takes that differ
 * from the saved block. Instructions stay out while the prompt file is
 * unreadable (the API answers 409). Pure.
 */
export function botUpdateFromDraft(
  baseline: AgentConfigBlock,
  draft: AgentConfigBlock,
  { instructionsUnavailable = false }: { instructionsUnavailable?: boolean } = {},
): BotUpdateInput {
  const before = baseline.behavior ?? {};
  const after = draft.behavior ?? {};
  const input: BotUpdateInput = {};
  const title = draftTitle(draft)?.trim();
  if (title !== undefined && title !== draftTitle(baseline)?.trim()) input.name = title;
  if ((after.description ?? '').trim() !== (before.description ?? '').trim()) input.description = (after.description ?? '').trim();
  if (!instructionsUnavailable && (after.prompt ?? '') !== (before.prompt ?? '')) input.instructions = after.prompt ?? '';
  if ((after.model ?? null) !== (before.model ?? null)) input.model = after.model ?? null;
  if ((after.color ?? null) !== (before.color ?? null)) input.color = after.color ?? null;
  return input;
}

/**
 * The block the editor starts from when the agent-config read failed: the
 * summary's block, with the fields the Bot read carries. The prompt only when
 * the Bot read it: else the block has none, and a Bot whose prompt file is
 * unreadable keeps Instructions locked (`instructions_unavailable`). Pure.
 */
export function blockWithBotFallback(
  block: AgentConfigBlock,
  bot: Pick<Bot, 'name' | 'description' | 'instructions' | 'instructions_unavailable' | 'model' | 'color'>,
): AgentConfigBlock {
  const behavior = { ...(block.behavior ?? {}) };
  if (bot.description) behavior.description = bot.description;
  if (bot.model !== undefined) {
    if (bot.model) behavior.model = bot.model;
    else delete behavior.model;
  }
  if (bot.color) behavior.color = bot.color;
  if (!bot.instructions_unavailable && bot.instructions) behavior.prompt = bot.instructions;
  return { ...block, title: bot.name, behavior } as AgentConfigBlock;
}

/**
 * The rows whose values come only from the agent-config read, not from the
 * Bot read: they show the read's error while it failed. Pure.
 */
export function configBackedRow(row: AgentEditorRow, bot: Pick<Bot, 'model'> | null): boolean {
  return row === 'kortix' || row === 'rules' || (row === 'model' && bot?.model === undefined);
}

/**
 * Instructions are locked in `bot` mode when the Bot cannot read its prompt
 * file, or when the agent-config read failed and the Bot read carries no
 * prompt: an empty field would read as "no instructions". Pure.
 */
export function botInstructionsLocked(
  bot: Pick<Bot, 'instructions' | 'instructions_unavailable'> | null,
  configFailed: boolean,
): boolean {
  if (!bot) return false;
  return bot.instructions_unavailable === true || (configFailed && !bot.instructions);
}

/** The agent-config read failed; `retry` reads it again. */
export interface AgentConfigError {
  retry: () => void;
}

/** A grant's value in a word: All, None, or how many it names. */
function grantWord(value: Parameters<typeof grantCount>[0], t: (key: 'all' | 'none') => string): string {
  const count = grantCount(value);
  if (count === 'all') return t('all');
  return count === 0 ? t('none') : String(count);
}

/** A screen stacked under a heading in a row: no gutter or bottom room of its own. */
const STACKED_EMBED = 'px-0 pt-0 pb-0 md:px-0';

export interface AgentEditorProps {
  host: AgentEditorHost;
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  /** The agent-config read's block (or the block a reader sees). */
  initial: AgentConfigBlock;
  mode: AgentEditorMode;
  /** The agent's Bot read: set for an agent shown in the sidebar. */
  bot: Bot | null;
  /** The agent-config read failed: the editor starts from the Bot read (`blockWithBotFallback`). */
  configError?: AgentConfigError | null;
  /** The host's Kortix Apps screen (page only; the dialog links out). */
  renderApps?: RenderAgentApps;
  /** Page: the header over the nav and the pane, given the draft. */
  header?: (draft: AgentConfigBlock) => ReactNode;
  /** Dialog: the open row. The page reads the URL instead. */
  location?: AgentEditorLocation;
  onLocationChange?: (next: AgentEditorLocation) => void;
  /** Dialog: whether a close would lose an edit. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Dialog: asks before an embedded screen navigates away from unsaved edits. */
  confirmLeave?: (leave: () => void) => void;
}

export function AgentEditor({
  host,
  projectId,
  agent,
  config,
  initial,
  mode,
  bot,
  configError = null,
  renderApps,
  header,
  location: dialogLocation,
  onLocationChange,
  onDirtyChange,
  confirmLeave,
}: AgentEditorProps) {
  const t = useTranslations('agentSettings');
  const tMeta = useTranslations('agentSettings.meta');
  const tTabs = useTranslations('agentEditor.tabs');
  const tCapabilities = useTranslations('agentCapabilities');
  const tIdentity = useTranslations('agentSettings.identity');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const pathname = useUiPathname();
  const params = useUiSearchParams();
  const shallow = useUiShallowNavigate();
  const router = useUiRouter();
  // Read once: the caller keys the editor on the agent.
  const editor = useAgentDraft(configError && bot ? blockWithBotFallback(initial, bot) : initial);
  const options = useAgentEditorOptions(projectId);
  const updateConfig = useUpdateAgentConfig(projectId, agent.name);
  const updateBot = useUpdateBot(projectId);
  const configure = useConfigureThread(projectId);
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const spacesOn = useSpacesEnabled(projectId);
  const programAgentsOn = useFeatureFlag(projectId, 'program_agents').enabled;
  const capabilities = useAvailableCapabilities(projectId);
  const canManageMembers = useCanManageMembers(projectId);
  const counts = useAgentUseCounts(projectId, agent.name, config);
  const channels = useAgentChannelRows(projectId, agent.name);
  const builtin = !!bot?.builtin;
  const isBot = !!bot;
  const writes = mode !== 'read';
  const { draft, set } = editor;

  const rows = useMemo(
    () =>
      agentEditorRows({
        mode,
        isBot,
        builtin,
        drivesOn,
        capabilities: capabilities.loading || capabilities.available.length > 0,
        // The dialog links out to the page's Apps screen.
        appsScreen: host === 'dialog' || renderApps !== undefined,
      }),
    [mode, isBot, builtin, drivesOn, capabilities.loading, capabilities.available.length, host, renderApps],
  );
  const location =
    host === 'page'
      ? resolveAgentEditorRow({ tab: params.get('tab'), view: params.get('view'), section: params.get('section') }, rows)
      : resolveAgentEditorRow({ tab: dialogLocation?.row ?? null, view: dialogLocation?.focus ?? null, section: null }, rows);
  const go = useCallback(
    (row: AgentEditorRow, focus?: AgentEditorFocus) => {
      if (host === 'page') shallow(agentEditorHref(pathname, row, focus));
      else onLocationChange?.({ row, focus });
    },
    [host, shallow, pathname, onLocationChange],
  );
  const pageHref = agentHref(projectId, agent.name);

  // ── The name and the instructions ──────────────────────────────────────
  const name = draftTitle(draft)?.trim() || agentDisplayName(agent.name, agent.title);
  const sourcePath = draft.file ?? configEntitySourcePath(agent.path);
  // A reader's block may not carry the prompt: read the agent's source file.
  const fileQuery = useQuery({
    queryKey: ['entity-file-content', projectId, sourcePath],
    queryFn: () => readProjectFile(projectId, sourcePath),
    staleTime: 30_000,
    enabled: !writes && !builtin && draft.behavior?.prompt === undefined,
  });
  const prompt = writes
    ? (editor.oc.prompt ?? '')
    : (draft.behavior?.prompt ?? (fileQuery.data ? stripFrontmatter(fileQuery.data.content) : fileQuery.isError ? '' : null));
  const instructionsLocked = mode === 'bot' && botInstructionsLocked(bot, configError !== null);

  // ── Grants and the Kortix rules draft (config only) ────────────────────
  const secretsGrant = useAgentGrant(draft.secrets, (v) => set('secrets', v));
  const appsGrant = useAgentGrant(draft.apps, (v) => set('apps', v));
  // Apps in place: the page's renderer, else the host's slot (the chat's settings dialog).
  const { AgentAppsView } = useUiComponents();
  const appsView: RenderAgentApps | undefined =
    renderApps ?? (AgentAppsView ? (args) => <AgentAppsView projectId={projectId} {...args} /> : undefined);
  const registryOptions = useMemo(
    () => registryGrantOptions({ manifest_raw: config.manifest_raw, agents: toArray(config.agents) }, agent.name),
    [config.manifest_raw, config.agents, agent.name],
  );
  const skillsOptions = toArray(config.skills).map((skill) => ({
    id: skill.name,
    label: skill.name,
    description: skill.description ?? undefined,
  }));
  // The Connectors section saves at once; a change that also edits kortix.yaml
  // (a connector removed) becomes this draft's baseline.
  const onConnectionsSaved = useCallback(async () => {
    const fresh = await getAgentConfig(projectId, agent.name).catch(() => null);
    if (fresh?.block) editor.rebase(fresh.block);
  }, [projectId, agent.name, editor]);
  // The In Kortix rules: their draft saves with this Save bar too. Stable: the
  // rules editor reports its draft from an effect that depends on it.
  const [rulesDraft, setRulesDraft] = useState<RulesDraftHost | null>(null);
  const onRulesDraft = useCallback((next: RulesDraftHost | null) => setRulesDraft(next), []);

  // ── Save ───────────────────────────────────────────────────────────────
  const [saving, setSaving] = useState(false);
  const dirty = writes && (editor.isDirty || rulesDraft !== null);
  const pending = saving || updateConfig.isPending || updateBot.isPending;
  const onSave = useCallback(async (): Promise<boolean> => {
    if (!dirty || pending) return !dirty;
    const title = draftTitle(editor.draft);
    if (title !== undefined && !title.trim()) {
      errorToast(t('general.nameRequired'));
      return false;
    }
    setSaving(true);
    try {
      if (editor.isDirty && mode === 'config') {
        // The field keeps what is typed, a trailing space too; kortix.yaml gets the trimmed name.
        const block = title === undefined ? editor.draft : ({ ...editor.draft, title: title.trim() } as typeof editor.draft);
        const response = await updateConfig.mutateAsync(block);
        editor.commit(response.block ?? block);
      } else if (editor.isDirty && mode === 'bot' && bot) {
        const input = botUpdateFromDraft(editor.baseline, editor.draft, { instructionsUnavailable: instructionsLocked });
        if (Object.keys(input).length > 0) await updateBot.mutateAsync({ botId: bot.bot_id, input });
        editor.commit(editor.draft);
        // The Bot write changed kortix.yaml: a later page Save must not write the old block back.
        await queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, agent.name) });
      }
      if (rulesDraft) await rulesDraft.save();
      successToast(t('dialog.saved', { name }));
      return true;
    } catch (error) {
      errorToast((error as Error)?.message || t('dialog.saveFailed', { name }));
      return false;
    } finally {
      setSaving(false);
    }
  }, [dirty, pending, editor, mode, updateConfig, bot, instructionsLocked, updateBot, queryClient, projectId, agent.name, rulesDraft, t, name]);
  const saveNow = useCallback(() => void onSave(), [onSave]);
  const discard = useCallback(() => {
    editor.discard();
    rulesDraft?.discard();
  }, [editor, rulesDraft]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Page: a link off the page asks; row links only change the query, so they pass.
  const leaveGuard = useUnsavedChangesGuard(host === 'page' && dirty, pathname);
  useSaveShortcut(host === 'page' && dirty, saveNow);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const dirtyRows = useMemo(() => {
    const changed = changedEditorRows(editor.draft, editor.baseline);
    return rulesDraft && !changed.includes('rules') ? [...changed, 'rules' as const] : changed;
  }, [editor.draft, editor.baseline, rulesDraft]);
  const rowLabel = (row: AgentEditorRow) => t(`nav.rows.${row}`);
  const changed = new Intl.ListFormat(locale, { type: 'conjunction' }).format(dirtyRows.map(rowLabel));

  // ── Nav meta: values the editor already holds ──────────────────────────
  const identityActive = bot ? identityKinds(bot, capabilities.available).filter((kind) => identityOn(bot, kind)) : [];
  const pinned = editor.oc.model ? modelRefToKey(editor.oc.model) : null;
  const meta: Partial<Record<AgentEditorRow, string>> = {
    model: pinned ? pinned.modelID : tMeta('default'),
    people: counts.peopleCount !== undefined ? String(counts.peopleCount) : undefined,
    channels:
      channels.total === undefined
        ? undefined
        : channels.total === 0
          ? tMeta('none')
          : tMeta('ofTotal', { count: channels.count, total: channels.total }),
    triggers: counts.triggerCount !== undefined ? String(counts.triggerCount) : undefined,
    connections: grantWord(draft.connectors, tMeta),
    apps: grantWord(draft.apps, tMeta),
    files: bot?.drive_path ?? undefined,
    secrets: grantWord(draft.secrets, tMeta),
    identity: identityActive.length > 0 ? identityActive.map((kind) => tIdentity(`${kind}.title`)).join(', ') : tMeta('none'),
  };

  const metaLine = [
    bot ? (bot.personal && bot.visibility !== 'workspace' ? t('general.personal') : t('general.team')) : null,
    bot?.personal ? t('general.ownedByYou') : null,
    isPrimaryAgent(draft.behavior ?? {})
      ? counts.peopleCount !== undefined && bot?.visibility !== 'workspace'
        ? t('general.inSidebarFor', { count: counts.peopleCount })
        : t('general.inSidebar')
      : null,
    config.default_agent === agent.name ? t('general.defaultAgent') : null,
    draft.enabled === false ? t('general.off') : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // ── Focus: a link that names a section scrolls it into view ────────────
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!location.focus) return;
    const target = paneRef.current?.querySelector(`[data-editor-focus="${location.focus}"]`);
    target?.scrollIntoView({ block: 'start' });
  }, [location.row, location.focus]);

  // ── Rows ───────────────────────────────────────────────────────────────
  // A link from the dialog to the full page leaves the chat: unsaved edits ask first.
  const leaveTo = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (host !== 'dialog' || !dirty || !confirmLeave) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    confirmLeave(() => router.push(href));
  };
  const linkOut = (row: AgentEditorRow, focus: AgentEditorFocus | undefined, body: string, action: string) => {
    const href = agentEditorHref(pageHref, row, focus);
    return (
      <SettingsRowGroup>
        <SettingsRow label={rowLabel(row)} description={body}>
          <Button asChild variant="secondary">
            <Link href={href} onClick={leaveTo(href)}>
              {action}
            </Link>
          </Button>
        </SettingsRow>
      </SettingsRowGroup>
    );
  };

  const pane = (): ReactNode => {
    switch (location.row) {
      case 'general':
        return (
          <AgentGeneral
            projectId={projectId}
            agent={agent}
            config={config}
            block={draft}
            name={name}
            editor={editor}
            canEditIdentity={writes}
            canEditSettings={mode === 'config'}
            builtin={builtin}
            meta={metaLine}
            showSpace={spacesOn}
            sourcePath={sourcePath}
          />
        );
      case 'instructions':
        return (
          <div className="mx-auto w-full max-w-3xl space-y-3">
            <AgentInstructions
              value={prompt}
              onChange={writes && !instructionsLocked ? (next) => editor.setOc('prompt', next) : undefined}
              onAskMyKortix={
                host === 'page' && mode === 'config'
                  ? () => configure.compose(editConfigPrompt('agent', agent.name, agent.path))
                  : undefined
              }
              autoFocus={dialogLocation === undefined && params.get('tab') === 'instructions'}
            />
            {instructionsLocked ? <p className="text-muted-foreground text-xs text-pretty">{t('general.instructionsUnavailable')}</p> : null}
          </div>
        );
      case 'model':
        if (mode === 'read') {
          return (
            <EditorSectionStyleProvider value="panel">
              <div className="mx-auto w-full max-w-3xl space-y-3">
                <AgentModel projectId={projectId} agentName={agent.name} />
              </div>
            </EditorSectionStyleProvider>
          );
        }
        return (
          <AgentModelView
            oc={editor.oc}
            setOc={editor.setOc}
            pinOnly={mode === 'bot'}
            footer={<ProjectModelsLink projectId={projectId} />}
            program={
              mode === 'config' && programAgentsOn && typeof draft.run === 'string'
                ? {
                    command: draft.run,
                    onChange: (next) => set('run', next),
                    timeout: draft.timeout,
                    onTimeoutChange: (next) => set('timeout', next),
                  }
                : undefined
            }
          />
        );
      case 'people':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <AgentPeople projectId={projectId} agentName={agent.name} agentLabel={name} bot={bot} peopleCount={counts.peopleCount} />
          </div>
        );
      case 'channels':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <AgentChannels projectId={projectId} agentName={agent.name} agentLabel={name} />
          </div>
        );
      case 'triggers':
        // Drawn whole-height by `body` below; unreachable here.
        return null;
      case 'connections':
        return (
          <div className="mx-auto w-full max-w-3xl space-y-5">
            <AgentConnections
              projectId={projectId}
              agentName={agent.name}
              agentLabel={name}
              kortixHref={agentEditorHref(host === 'page' ? pathname : pageHref, 'rules', 'actions')}
              onSaved={onConnectionsSaved}
            />
          </div>
        );
      case 'apps':
        if (!appsView) return linkOut('apps', undefined, t('linkOut.apps', { name }), t('linkOut.open'));
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
              {appsView({
                agentName: agent.name,
                grant: appsGrant,
                needsAppRead: !grantsAppRead(draft.kortix_permissions ?? draft.kortix_cli),
              })}
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'files':
        return (
          <div className="mx-auto w-full max-w-3xl space-y-10">
            {bot ? (
              <AgentFolderRows projectId={projectId} bot={bot} readOnly={!bot.access.configure} />
            ) : null}
            {drivesOn && mode === 'config' ? (
              <section data-editor-focus="drives" className="scroll-mt-6">
                <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
                  <AgentDrivesSection projectId={projectId} agentName={agent.name} />
                </CapabilityShellEmbedProvider>
              </section>
            ) : null}
          </div>
        );
      case 'secrets':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
              <SecretsPage projectId={projectId} surface={{ kind: 'agent', agentName: agent.name }} grant={secretsGrant} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'identity':
        return bot ? (
          <div className="mx-auto w-full max-w-3xl">
            <AgentIdentity projectId={projectId} bot={bot} readOnly={!bot.access.configure} />
          </div>
        ) : null;
      case 'kortix':
      case 'rules':
        return (
          <EditorSectionStyleProvider value="panel">
            <div className="mx-auto w-full max-w-3xl">
              <AgentKortixView
                key={location.row}
                projectId={projectId}
                agentName={agent.name}
                agentLabel={name}
                kortixPermissions={draft.kortix_permissions ?? draft.kortix_cli}
                onKortixChange={mode === 'config' ? (on) => set('kortix_permissions', on ? 'all' : 'none') : undefined}
                canManageRole={mode === 'config' && canManageMembers}
                canEditRules={mode === 'config'}
                part={location.row === 'kortix' ? 'access' : 'rules'}
                onDraft={mode === 'config' && location.row === 'rules' ? onRulesDraft : undefined}
              />
            </div>
          </EditorSectionStyleProvider>
        );
      case 'skills':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
              <SkillsPage projectId={projectId} agent={{ name: agent.name, editor }} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'tools':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
              <ToolsPage
                projectId={projectId}
                agent={{ name: agent.name, editor }}
                footer={
                  <AgentApprovalRules
                    projectId={projectId}
                    editor={editor}
                    rules={
                      <EditorSectionStyleProvider value="panel">
                        <ToolsSection
                          permission={editor.oc.permission}
                          onChange={(next) => editor.setOc('permission', next)}
                          title={tCapabilities('rulesTitle')}
                        />
                      </EditorSectionStyleProvider>
                    }
                  />
                }
              />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'extensions':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name, className: STACKED_EMBED, titled: true }}>
              <ExtensionsPage projectId={projectId} agent={{ name: agent.name, editor }} />
            </CapabilityShellEmbedProvider>
          </div>
        );
      case 'commands':
      case 'workspace':
        return (
          <div className="mx-auto w-full max-w-3xl">
            <CapabilityShellEmbedProvider value={{ agentName: agent.name }}>
              <AgentConfigSections
                section={location.row}
                editor={editor}
                options={options}
                skillsOptions={skillsOptions}
                registryOptions={registryOptions}
                apps={null}
                sectionStyle="panel"
              />
            </CapabilityShellEmbedProvider>
          </div>
        );
    }
  };

  // Triggers is the agent's own Triggers screen, on the page and in the dialog: its list and detail need the whole height.
  const fullHeight = location.row === 'triggers';
  const readBanner =
    mode === 'read' && !builtin ? (
      <Alert variant="default" className="mx-auto mb-8 max-w-3xl">
        <AlertMedia>
          <LockSimpleIcon />
        </AlertMedia>
        <AlertTitle>{tTabs('readOnlyTitle')}</AlertTitle>
        <AlertDescription>{tTabs.rich('readOnlyBody', { code: (chunks) => <span className="font-mono">{chunks}</span> })}</AlertDescription>
      </Alert>
    ) : null;
  const configBanner =
    configError && configBackedRow(location.row, bot) ? (
      <Alert variant="destructive" className="mx-auto mb-8 max-w-3xl">
        <AlertTitle>{t('dialog.loadError', { name })}</AlertTitle>
        <AlertActions>
          <Button variant="outline" onClick={configError.retry}>
            {t('dialog.retry')}
          </Button>
        </AlertActions>
      </Alert>
    ) : null;
  const body = fullHeight ? (
    <Embedded agentName={agent.name}>
      <TriggersPage projectId={projectId} surface={{ kind: 'agent', agentName: agent.name }} defaultAgent={config.default_agent} />
    </Embedded>
  ) : (
    <div ref={paneRef} className="min-h-0 flex-1 overflow-y-auto" data-testid={`agent-editor-pane-${location.row}`}>
      {/* Bottom room for the floating Save bar, so it never covers the last row. */}
      <div className={cn('w-full px-4 pb-28 md:px-8', host === 'page' ? 'pt-8 lg:pt-12' : 'pt-2')}>
        {readBanner}
        {configBanner}
        {pane()}
      </div>
    </div>
  );

  const nav = (
    <AgentEditorNav
      host={host}
      rows={rows}
      active={location.row}
      dirty={dirtyRows}
      meta={meta}
      label={rowLabel}
      hrefOf={(row) => agentEditorHref(pathname, row)}
      onSelect={host === 'dialog' ? (row) => go(row) : undefined}
      heading={
        host === 'dialog' ? (
          <div className="flex h-8 min-w-0 items-center gap-2 px-2.5">
            <BotMarkTile bot={{ bot_id: agent.name, color: editor.oc.color ?? null, builtin }} />
            <span className="text-foreground min-w-0 truncate text-sm font-medium">{name}</span>
          </div>
        ) : null
      }
    />
  );

  const saveBar = (
    <SaveBar dirty={dirty} pending={pending} changed={changed} onDiscard={() => setConfirmDiscard(true)} onSave={saveNow} />
  );
  const discardDialog = (
    <ConfirmDialog
      open={confirmDiscard}
      onOpenChange={setConfirmDiscard}
      title={t('dialog.discardTitle')}
      description={t('dialog.discardDescription', { name })}
      confirmLabel={t('dialog.discard')}
      confirmVariant="destructive"
      onConfirm={() => {
        setConfirmDiscard(false);
        discard();
      }}
    />
  );

  if (host === 'dialog') {
    // ⌘S and ⌘Enter save inside the dialog: the page shortcut skips dialogs.
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== 's' && event.key !== 'Enter') return;
      if (!dirty) return;
      event.preventDefault();
      saveNow();
    };
    return (
      <LeaveGuardProvider value={confirmLeave ?? null}>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row" onKeyDown={onKeyDown}>
          {nav}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Room for the dialog's own close button. */}
            <div aria-hidden className="h-12 shrink-0" />
            {body}
            {saveBar}
          </div>
        </div>
        {discardDialog}
      </LeaveGuardProvider>
    );
  }

  return (
    // Embedded screens leave through the router too (a configure session):
    // they ask the same question as a link click.
    <LeaveGuardProvider value={leaveGuard.confirmLeave}>
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
        {header?.(draft)}
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {nav}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
        </div>
        {saveBar}
        {discardDialog}
        <LeaveDialog
          open={leaveGuard.asking}
          changed={changed}
          pending={pending}
          onStay={leaveGuard.stay}
          onLeave={leaveGuard.leave}
          onSaveAndLeave={async () => {
            if (await onSave()) leaveGuard.leave();
          }}
        />
        {configure.composer}
      </div>
    </LeaveGuardProvider>
  );
}

/**
 * The editor's nav, in the Settings rail's dialect: rows under four group
 * labels, Advanced last with no label. A row carries a dot while it holds an
 * unsaved edit, and a quiet value on the right when the editor already knows
 * it. On the page a row is a link (`?tab=<row>`); in the dialog a button.
 * Below `md` the rows are one horizontal row of pills.
 */
function AgentEditorNav({
  host,
  rows,
  active,
  dirty,
  meta,
  label,
  hrefOf,
  onSelect,
  heading,
}: {
  host: AgentEditorHost;
  rows: readonly AgentEditorRow[];
  active: AgentEditorRow;
  dirty: readonly AgentEditorRow[];
  meta: Partial<Record<AgentEditorRow, string>>;
  label: (row: AgentEditorRow) => string;
  hrefOf: (row: AgentEditorRow) => string;
  onSelect?: (row: AgentEditorRow) => void;
  heading?: ReactNode;
}) {
  const t = useTranslations('agentSettings.nav');
  const tTabs = useTranslations('agentEditor.tabs');
  const inPage = useInPageNavigate();
  const groups = AGENT_EDITOR_GROUPS.map((group) => ({
    key: group.key,
    rows: (group.rows as readonly AgentEditorRow[]).filter((row) => rows.includes(row)),
  })).filter((group) => group.rows.length > 0);

  const item = (row: AgentEditorRow, pill: boolean) => {
    const on = row === active;
    const Icon = ROW_ICON[row];
    const className = pill
      ? cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm whitespace-nowrap transition-colors duration-fast',
          on ? 'bg-active text-foreground font-medium' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
        )
      : cn(
          'flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-sm transition-colors duration-fast',
          'text-foreground hover:bg-hover',
          on && 'bg-active font-medium',
          on ? '[&>svg]:text-foreground' : '[&>svg]:text-muted-foreground',
        );
    const content = (
      <>
        {pill ? null : <Icon className="size-4 shrink-0" />}
        <span className={cn('min-w-0', !pill && 'flex-1 truncate')}>{label(row)}</span>
        {dirty.includes(row) ? (
          <span role="img" aria-label={tTabs('unsavedTab')} className="bg-foreground size-1.5 shrink-0 rounded-full" />
        ) : null}
        {!pill && meta[row] ? (
          <span className="text-muted-foreground max-w-[45%] shrink-0 truncate text-xs font-normal tabular-nums">{meta[row]}</span>
        ) : null}
      </>
    );
    const testId = `agent-editor-${pill ? 'pill-' : 'row-'}${row}`;
    if (onSelect) {
      return (
        <button key={row} type="button" onClick={() => onSelect(row)} aria-current={on ? 'page' : undefined} data-testid={testId} className={className}>
          {content}
        </button>
      );
    }
    const href = hrefOf(row);
    return (
      <Link
        key={row}
        href={href}
        prefetch={false}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => inPage(event, href)}
        aria-current={on ? 'page' : undefined}
        data-testid={testId}
        className={className}
      >
        {content}
      </Link>
    );
  };

  return (
    <>
      <nav aria-label={t('label')} className="shrink-0 border-b md:hidden">
        {heading ? <div className="px-2 pt-3">{heading}</div> : null}
        <FadedScrollArea orientation="horizontal" fadeColor="from-background">
          <div className="flex w-max items-center gap-1 px-2 py-2">{groups.flatMap((group) => group.rows.map((row) => item(row, true)))}</div>
        </FadedScrollArea>
      </nav>
      <aside
        className={cn('hidden min-h-0 shrink-0 flex-col border-r md:flex', host === 'dialog' && 'bg-sidebar w-64')}
        style={host === 'page' ? { width: SETTINGS_SIDEBAR_WIDTH_PX } : undefined}
      >
        <nav
          aria-label={t('label')}
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pt-3 pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {heading}
          {groups.map((group) => (
            <div key={group.key} role="group" aria-label={t(`groups.${group.key}`)}>
              {(
                <div className="text-muted-foreground flex h-7 items-center px-2.5 text-xs font-medium">{t(`groups.${group.key}`)}</div>
              )}
              <div className="flex flex-col gap-px">{group.rows.map((row) => item(row, false))}</div>
            </div>
          ))}
        </nav>
      </aside>
    </>
  );
}
