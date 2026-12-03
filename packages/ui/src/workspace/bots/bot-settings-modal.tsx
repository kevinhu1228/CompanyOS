'use client';

import type { Bot } from '@kortix/sdk';
import { useUpdateBot } from '@kortix/sdk/react';
import {
  BrainIcon,
  GearSixIcon,
  HashIcon,
  PencilSimpleIcon,
  RobotIcon,
  SquaresFourIcon,
  UsersThreeIcon,
  XIcon,
} from '@phosphor-icons/react';
import { type ComponentType, type KeyboardEvent, type ReactNode, useId, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { cn } from '../../lib/utils';
import { ActionBar, ActionBarDock } from '../../primitives/action-bar';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import Hint from '../../primitives/hint';
import { Input } from '../../primitives/input';
import { Modal, ModalClose, ModalContent, ModalTitle } from '../../primitives/modal';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { BotApps } from './bot-apps';
import { detailsChanges } from './bot-edit-details-dialog';
import { BotAgentCard, BotArchiveCard, BotChannelsPane, BotInstructionsField } from './bot-settings';
import { BotSettingsMemory } from './bot-settings-memory';
import { BotSettingsPeople } from './bot-settings-people';
import { BotMarkTile, botMarkSlug } from './bot-status';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

export const BOT_SETTINGS_PANES = ['general', 'people', 'channels', 'agent', 'apps', 'memory'] as const;
export type BotSettingsPane = (typeof BOT_SETTINGS_PANES)[number];

/** The panes a viewer may open: every pane with `configure`; People alone with `share` but not `configure`; none otherwise. */
export function botSettingsPanes(access: Pick<Bot['access'], 'configure' | 'share'>): BotSettingsPane[] {
  if (access.configure) return [...BOT_SETTINGS_PANES];
  return access.share ? ['people'] : [];
}

/**
 * One rail row: the workspace Settings rail's recipe (32px, `px-2`, medium
 * label, `bg-hover` / `bg-active`), as Space settings draws it.
 */
const RAIL_ROW =
  'h-8 flex-none gap-2 rounded-md border-0 px-2 has-[>svg]:px-2 text-sm font-medium transition-none max-lg:w-auto lg:w-full lg:justify-start ' +
  'data-[state=inactive]:text-sidebar-foreground data-[state=active]:bg-active data-[state=active]:text-foreground hover:data-[state=inactive]:bg-hover [&_svg]:size-4';
/** A rail group's name: the workspace Settings rail's group label. Hidden below `lg`, where the rail is one scrolling row. */
const RAIL_GROUP_LABEL = 'text-sidebar-foreground/70 flex h-8 items-center px-2 text-xs font-medium max-lg:hidden';

type Icon = ComponentType<{ className?: string }>;

/**
 * Bot settings: a rail of panes on the left, the open pane on the right.
 * General: the Bot's mark, name and description (each edited in place, saved
 * at once), its instructions, and Archive. Access: People (who uses its one
 * chat) and Channels. Behavior: Agent, Apps, Memory. The instructions draft
 * lives here, above the panes, so a pane switch keeps it; while it differs
 * from the saved Bot, a floating bar offers Discard and Save (⌘Enter in the
 * field saves too), and closing asks before the draft is lost.
 */
export function BotSettingsModal({
  projectId,
  bot,
  pane,
  onPaneChange,
  onOpenChange,
}: {
  projectId: string;
  bot: Bot;
  /** The open pane; null: the dialog is closed. */
  pane: BotSettingsPane | null;
  onPaneChange: (pane: BotSettingsPane) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('botPage.modal');
  const tPanel = useTranslations('botPage.panel');
  const update = useUpdateBot(projectId);
  const instructionsId = useId();
  const open = pane !== null;
  const allowed = botSettingsPanes(bot.access);
  const shown: BotSettingsPane = pane && allowed.includes(pane) ? pane : (allowed[0] ?? 'general');

  // The draft belongs to one Bot and one opening: a fresh draft each time the dialog opens.
  const [draft, setDraft] = useState<{ botId: string; value: string } | null>(null);
  const [openedFor, setOpenedFor] = useState<[boolean, string]>([open, bot.bot_id]);
  if (openedFor[0] !== open || openedFor[1] !== bot.bot_id) {
    setOpenedFor([open, bot.bot_id]);
    setDraft(null);
  }
  const instructions = draft?.botId === bot.bot_id ? draft.value : bot.instructions;
  const dirty = instructions !== bot.instructions;
  const saving = update.isPending;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // An inline field (name, description) is open: Escape cancels it, not the dialog.
  const inlineEditing = useRef(false);

  const save = () => {
    if (!dirty || saving) return;
    update.mutate(
      { botId: bot.bot_id, input: { instructions } },
      { onSuccess: () => setDraft(null), onError: () => errorToast(tPanel('saveFailed')) },
    );
  };
  // Every way out (the close button, Escape, a click outside) asks before an unsaved draft is lost.
  const requestClose = () => {
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else onOpenChange(false);
  };

  type RailGroup = { label: string | null; panes: Array<{ id: BotSettingsPane; label: string; icon: Icon }> };
  const allGroups: RailGroup[] = [
    { label: null, panes: [{ id: 'general', label: t('navGeneral'), icon: GearSixIcon }] },
    {
      label: t('groupAccess'),
      panes: [
        { id: 'people', label: t('navPeople'), icon: UsersThreeIcon },
        { id: 'channels', label: t('navChannels'), icon: HashIcon },
      ],
    },
    {
      label: t('groupBehavior'),
      panes: [
        { id: 'agent', label: t('navAgent'), icon: RobotIcon },
        { id: 'apps', label: t('navApps'), icon: SquaresFourIcon },
        { id: 'memory', label: t('navMemory'), icon: BrainIcon },
      ],
    },
  ];
  const groups = allGroups
    .map((group) => ({ ...group, panes: group.panes.filter((entry) => allowed.includes(entry.id)) }))
    .filter((group) => group.panes.length > 0);

  const paneTitle = groups.flatMap((group) => group.panes).find((entry) => entry.id === shown)?.label ?? t('navGeneral');
  const subtitles: Partial<Record<BotSettingsPane, string>> = {
    people: t('peopleSubtitle', { name: bot.name }),
    channels: t('channelsSubtitle', { name: bot.name }),
    apps: t('appsSubtitle', { name: bot.name }),
  };
  const subtitle = subtitles[shown];
  // Focus lands on the pane's title when the dialog opens, not on the first rail row.
  const titleRef = useRef<HTMLHeadingElement>(null);

  return (
    <>
      <Modal open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <ModalContent
          variant="base"
          showCloseButton={false}
          aria-describedby={undefined}
          onEscapeKeyDown={(event: { preventDefault: () => void }) => {
            if (hasOpenFloatingLayer() || inlineEditing.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event: Event) => {
            event.preventDefault();
            titleRef.current?.focus();
          }}
          className={cn(
            'flex flex-col space-y-0 overflow-hidden p-0',
            'max-lg:h-[92dvh] lg:h-[min(40rem,85vh)] lg:max-w-4xl',
            'lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:grid-rows-1',
          )}
        >
          <Tabs value={shown} onValueChange={(next) => onPaneChange(next as BotSettingsPane)} orientation="vertical" className="contents">
            {/* The rail: whose settings these are, then the panes in their groups. */}
            {/* One left edge for everything in the rail: the Bot row, the group labels and every row's icon sit at px-2 inside a px-3 column, and the Bot row's centre lines up with the pane title. */}
            <aside className="bg-sidebar flex min-w-0 shrink-0 flex-col gap-4 border-b px-3 pt-5 pb-3 lg:border-r lg:border-b-0">
              <div className="flex h-8 shrink-0 items-center gap-2 px-2">
                <BotMarkTile bot={bot} />
                <ModalTitle className="text-foreground min-w-0 truncate text-sm font-medium">{bot.name}</ModalTitle>
              </div>
              <nav
                aria-label={t('title')}
                className="flex min-h-0 flex-row gap-0.5 overflow-x-auto lg:flex-1 lg:flex-col lg:gap-4 lg:overflow-y-auto"
              >
                {groups.map((group) => (
                  <div key={group.label ?? 'general'} className="flex shrink-0 max-lg:items-center">
                    <div className="w-full">
                      {group.label ? <div className={RAIL_GROUP_LABEL}>{group.label}</div> : null}
                      <TabsList orientation="vertical" className="gap-px max-lg:w-auto max-lg:flex-row">
                        {group.panes.map(({ id, label, icon: PaneIcon }) => (
                          <TabsTrigger key={id} value={id} className={RAIL_ROW}>
                            <PaneIcon className="text-muted-foreground" />
                            {label}
                          </TabsTrigger>
                        ))}
                      </TabsList>
                    </div>
                  </div>
                ))}
              </nav>
            </aside>

            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              {/* One header over every pane: its name, one line of fact when it has one, then close. */}
              <header className="flex shrink-0 items-start gap-3 px-6 pt-6 pb-4">
                <div className="min-w-0 flex-1">
                  <h2 ref={titleRef} tabIndex={-1} className="text-foreground truncate text-lg font-medium outline-none">
                    {paneTitle}
                  </h2>
                  {subtitle ? <p className="text-muted-foreground mt-1 text-sm text-pretty">{subtitle}</p> : null}
                </div>
                <Hint label={t('close')}>
                  <ModalClose asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-foreground -mt-1 -mr-2 shrink-0"
                      aria-label={t('close')}
                      disabled={saving}
                    >
                      <XIcon className="size-4" />
                    </Button>
                  </ModalClose>
                </Hint>
              </header>

              {allowed.includes('general') ? (
                <TabsContent value="general" className="min-h-0 flex-1 overflow-y-auto">
                  {/* Bottom room for the floating Save bar, so it never covers the last row. */}
                  <div className="space-y-6 px-6 pb-24">
                    <IdentityHero projectId={projectId} bot={bot} onEditingChange={(editing) => (inlineEditing.current = editing)} />
                    <section className="space-y-2" aria-labelledby={`${instructionsId}-label`}>
                      <h3 id={`${instructionsId}-label`} className="text-foreground text-sm font-medium">
                        {t('instructions')}
                      </h3>
                      <BotInstructionsField
                        id={instructionsId}
                        labelledBy={`${instructionsId}-label`}
                        value={instructions}
                        onChange={(value) => setDraft({ botId: bot.bot_id, value })}
                        onSave={save}
                        disabled={saving}
                      />
                    </section>
                    <BotArchiveCard projectId={projectId} bot={bot} />
                  </div>
                </TabsContent>
              ) : null}
              <PaneContent value="people">
                <BotSettingsPeople projectId={projectId} bot={bot} />
              </PaneContent>
              {allowed.includes('channels') ? (
                <PaneContent value="channels">
                  <BotChannelsPane projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}
              {allowed.includes('agent') ? (
                <PaneContent value="agent">
                  <BotAgentCard projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}
              {allowed.includes('apps') ? (
                <PaneContent value="apps">
                  <BotApps projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}
              {allowed.includes('memory') ? (
                <TabsContent value="memory" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                  <BotSettingsMemory projectId={projectId} bot={bot} />
                </TabsContent>
              ) : null}

              {/* Save shows only while there is something to save, over whichever pane is open. */}
              {dirty ? (
                <ActionBarDock>
                  <ActionBar
                    title={tPanel('unsaved')}
                    busy={saving}
                    actions={[
                      { id: 'discard', label: tPanel('discard'), onSelect: () => setDraft(null) },
                      { id: 'save', label: tPanel('save'), emphasis: 'primary', kbd: ['mod', 'Enter'], loading: saving, onSelect: save },
                    ]}
                  />
                </ActionBarDock>
              ) : null}
            </div>
          </Tabs>
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t('discardTitle')}
        description={t('discardDescription')}
        confirmLabel={tPanel('discard')}
        confirmVariant="destructive"
        onConfirm={() => {
          setConfirmDiscard(false);
          setDraft(null);
          onOpenChange(false);
        }}
      />
    </>
  );
}

/** A pane that scrolls on its own, on the header's inset. */
function PaneContent({ value, children }: { value: BotSettingsPane; children: ReactNode }) {
  return (
    <TabsContent value={value} className="min-h-0 flex-1 overflow-y-auto">
      <div className="px-6 pb-8">{children}</div>
    </TabsContent>
  );
}

/**
 * The Bot's face: its mark large on a soft fill, then its name and its one-line
 * description. Each opens in place as a field on click (or the pencil):
 * Enter or leaving the field saves at once, Escape cancels.
 */
function IdentityHero({ projectId, bot, onEditingChange }: { projectId: string; bot: Bot; onEditingChange: (editing: boolean) => void }) {
  const t = useTranslations('botPage.modal');
  const tDetails = useTranslations('botPage.details');
  const update = useUpdateBot(projectId);
  const [editing, setEditingState] = useState<'name' | 'description' | null>(null);
  const archived = !!bot.archived_at;
  const setEditing = (next: 'name' | 'description' | null) => {
    setEditingState(next);
    onEditingChange(next !== null);
  };

  const commit = (field: 'name' | 'description', value: string) => {
    setEditing(null);
    if (field === 'name' && !value.trim()) {
      errorToast(tDetails('nameRequired'));
      return;
    }
    const changes = detailsChanges(bot, {
      name: field === 'name' ? value : bot.name,
      description: field === 'description' ? value : bot.description,
    });
    if (Object.keys(changes).length === 0) return;
    update.mutate({ botId: bot.bot_id, input: changes }, { onError: () => errorToast(tDetails('failed')) });
  };

  return (
    <div className="bg-muted flex flex-col items-center gap-3 rounded-md px-6 pt-10 pb-8 text-center">
      <AgentMark slug={botMarkSlug(bot)} size={56} label={bot.name} />
      <div className="flex w-full max-w-md min-w-0 flex-col items-center gap-1">
        {editing === 'name' ? (
          <InlineField
            initial={bot.name}
            maxLength={NAME_MAX}
            label={tDetails('nameLabel')}
            className="h-9 text-center text-xl font-medium"
            onCommit={(value) => commit('name', value)}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <InlineText
            label={t('editName')}
            disabled={archived || update.isPending}
            className="text-foreground h-9 text-xl font-medium"
            onEdit={() => setEditing('name')}
          >
            {bot.name}
          </InlineText>
        )}
        {editing === 'description' ? (
          <InlineField
            initial={bot.description}
            maxLength={DESCRIPTION_MAX}
            label={tDetails('descriptionLabel')}
            placeholder={tDetails('descriptionPlaceholder')}
            className="h-8 text-center text-sm"
            onCommit={(value) => commit('description', value)}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <InlineText
            label={t('editDescription')}
            disabled={archived || update.isPending}
            className="text-muted-foreground h-8 text-sm"
            onEdit={() => setEditing('description')}
          >
            {bot.description || t('addDescription')}
          </InlineText>
        )}
      </div>
    </div>
  );
}

/** A value that turns into a field on click: the text, then a pencil that says so. */
function InlineText({
  label,
  disabled,
  className,
  onEdit,
  children,
}: {
  label: string;
  disabled?: boolean;
  className?: string;
  onEdit: () => void;
  children: ReactNode;
}) {
  if (disabled) {
    return <p className={cn('flex max-w-full min-w-0 items-center px-2', className)}><span className="truncate">{children}</span></p>;
  }
  return (
    <Hint label={label} side="bottom">
      <button
        type="button"
        aria-label={label}
        onClick={onEdit}
        className={cn(
          'hover:bg-hover focus-visible:ring-ring duration-fast flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 transition-colors outline-none focus-visible:ring-2',
          className,
        )}
      >
        <span className="truncate">{children}</span>
        <PencilSimpleIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
      </button>
    </Hint>
  );
}

/** The field an `InlineText` turns into. Enter or blur commits; Escape cancels. */
function InlineField({
  initial,
  maxLength,
  label,
  placeholder,
  className,
  onCommit,
  onCancel,
}: {
  initial: string;
  maxLength: number;
  label: string;
  placeholder?: string;
  className?: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  // Escape cancels, and the blur that follows must not save.
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) onCommit(value);
    else onCancel();
  };
  return (
    <Input
      autoFocus
      autoComplete="off"
      aria-label={label}
      value={value}
      maxLength={maxLength}
      placeholder={placeholder}
      className={cn('w-full', className)}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          // The field's Escape, not the dialog's.
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}
