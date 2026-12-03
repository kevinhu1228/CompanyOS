'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import type { Agent, UsePromptAttachmentsResult, useRuntimeSessions } from '@kortix/sdk/react';
import type { PastedContent } from '@kortix/shared';
import { WarningIcon } from '@phosphor-icons/react';
import type { JSONContent } from '@tiptap/core';
import type {
  ChangeEventHandler,
  Dispatch,
  DragEventHandler,
  RefObject,
  SetStateAction,
} from 'react';
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { SpaceMentionContext } from './menus/space-mentions';
import type { DriveMentionSource } from './menus/mention-menu';
import { useFeatureFlag, useProjectConfig } from '@kortix/sdk/react';
import { useIsMobile } from '../../internal/hooks';

import { ModelConnectionLayoutContext } from '../models/model-connection-layout';
import { ImagesUnsupportedBar, ModelConnectionBar } from '../models/model-connection-gate';
import { AnimatedComposerPlaceholder } from './animated-placeholder';
import { AttachmentTiles } from './attachment-tiles';
import { DictationBar } from './dictation/dictation-bar';
import { DictationControl } from './dictation/dictation-control';
import { DictationGlow } from './dictation/dictation-glow';
import { useComposerDictation } from './dictation/use-composer-dictation';
import {
  COMPOSER_DOCK_TRAY_BOTTOM_CLASS,
  EMPTY_AGENTS,
  EMPTY_COMMANDS,
  EMPTY_MODELS,
  EMPTY_SLASH_FILES,
  EMPTY_VARIANTS,
  type SessionChatInputProps,
} from './composer';
import { shouldFocusEditorFromPadding } from './composer-logic';
import { ComposerToolbar } from './composer-toolbar';
import { ComposerUnderbar, type ComposerUnderbarProps } from './composer-underbar';
import { ChatInputOverridesProvider } from './chat-input/chat-input-overrides';
import type { ComposerEditorHandle } from './editor/composer-editor';
import { controlToOpenFor, type SlashAction } from './menus/slash-actions';
import type { AttachedFile } from './types';
import { resolveProgramAgent } from './agent-selector';
import { availableMentionCategories, categoryTrigger, type MentionCategoryId } from './menus/mention-categories';
import { useUiHostConfig } from '../../providers/ui-provider';

/** What the attach picker offers when the host names no list. */
const DEFAULT_ATTACH_ACCEPT =
  'image/*,.pdf,.txt,.md,.json,.csv,.xml,.yaml,.yml,.toml,.js,.ts,.jsx,.tsx,.py,.rb,.go,.rs,.java,.c,.cpp,.h,.css,.html,.vue,.svelte,.log,.sql,.zip,.tar,.gz,.rar';

const ComposerEditorLazy = lazy(() =>
  import('./editor/composer-editor').then((mod) => ({ default: mod.ComposerEditor })),
);

function ComposerEditorFallback() {
  return <div className="min-h-[1.5em]" aria-hidden />;
}

/**
 * The composer card and everything docked to it: the card shell (drag
 * overlay, attachment tiles, `/` refusal, editor, toolbar), the model-gate
 * bars under it, the below-card underbar row and the `'below'` `/` dock
 * anchor. `ComposerImpl` owns the state and effects and passes them in; this
 * renders exactly the subtree `ComposerImpl` used to inline (KRTX-373
 * phase 1).
 */
export interface ComposerCardDerived {
  /** The commands the `/` menu lists: the `commands` prop, or none when the host hides the runtime's (`runtimeSlashEnabled`). */
  commands: NonNullable<SessionChatInputProps['commands']>;
  tHardcodedUi: ReturnType<typeof useTranslations>;
  isDragOver: boolean;
  /** Unset inside a `ComposerDropZone`: the zone owns every file drag. */
  handleDragEnter?: DragEventHandler<HTMLElement>;
  handleDragOver?: DragEventHandler<HTMLElement>;
  handleDragLeave?: DragEventHandler<HTMLElement>;
  handleDropFiles?: DragEventHandler<HTMLElement>;
  attachedFiles: AttachedFile[];
  promptAttachmentItems: UsePromptAttachmentsResult['attachments'];
  removeAttachedFile: (index: number) => void;
  /** The project's Drive files in the `@` menu; null where Drive is off. */
  driveMentions: DriveMentionSource | null;
  /** The project whose artifacts and Apps the `@` menu lists; null lists neither. */
  mentionProjectId: string | null;
  retryAttachedFile: (id: string) => void;
  pastes: PastedContent[];
  removePaste: (id: string) => void;
  commandAttachmentPlan: ReturnType<typeof import('./command-attachments').planCommandAttachments>;
  editorDisabled: boolean;
  editorRef: RefObject<ComposerEditorHandle | null>;
  setEditorRef: (handle: ComposerEditorHandle | null) => void;
  editorPlaceholder: string;
  animatePlaceholder: boolean;
  handleSubmit: (placement?: 'transcript' | 'composer') => Promise<void>;
  handleArrowUpAtStart: () => boolean;
  handleArrowDownAtEnd: () => boolean;
  /** The recalled prompt on screen, 1-based, oldest first; `null` for the draft. */
  historyPosition: { index: number; total: number } | null;
  setIsEmpty: Dispatch<SetStateAction<boolean>>;
  handleDocChange: (doc: JSONContent, isEmpty: boolean) => void;
  allSessions: ReturnType<typeof useRuntimeSessions>['data'];
  slashActions: SlashAction[];
  handleSelectAction: (action: SlashAction) => void;
  dockId: string;
  setMenuOpen: Dispatch<SetStateAction<boolean>>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleFileSelect: ChangeEventHandler<HTMLInputElement>;
  handleAttachClick: () => void;
  primaryAgents: Agent[];
  availableSelectedModel: { providerID: string; modelID: string } | null;
  agentMenuOpen: boolean;
  setAgentMenuOpen: Dispatch<SetStateAction<boolean>>;
  modelMenuOpen: boolean;
  setModelMenuOpen: Dispatch<SetStateAction<boolean>>;
  reasoningMenuOpen: boolean;
  setReasoningMenuOpen: Dispatch<SetStateAction<boolean>>;
  isEmpty: boolean;
  canSubmit: boolean;
  submitDisabled: boolean;
  attachmentFailed: boolean;
  modelRejectingImages: string | null;
  imagesUnsupportedReason: string | null;
  modelUnavailable: boolean;
  agentUnavailable: boolean;
  noModelsConnected: boolean;
}

export type ComposerCardProps = SessionChatInputProps & ComposerCardDerived;

export function ComposerCard({
  tHardcodedUi,
  isDragOver,
  handleDragEnter,
  handleDragOver,
  handleDragLeave,
  handleDropFiles,
  attachedFiles,
  promptAttachmentItems,
  removeAttachedFile,
  driveMentions,
  mentionProjectId,
  retryAttachedFile,
  pastes,
  removePaste,
  onOpenPastedContent,
  commandAttachmentPlan,
  editorDisabled,
  editorRef,
  setEditorRef,
  editorPlaceholder,
  animatePlaceholder,
  handleSubmit,
  handleArrowUpAtStart,
  handleArrowDownAtEnd,
  historyPosition,
  setIsEmpty,
  handleDocChange,
  allSessions,
  slashActions,
  handleSelectAction,
  dockId,
  setMenuOpen,
  fileInputRef,
  handleFileSelect,
  sessionId,
  handleAttachClick,
  primaryAgents,
  availableSelectedModel,
  agentMenuOpen,
  setAgentMenuOpen,
  modelMenuOpen,
  setModelMenuOpen,
  reasoningMenuOpen,
  setReasoningMenuOpen,
  isEmpty,
  canSubmit,
  submitDisabled,
  attachmentFailed,
  modelRejectingImages,
  imagesUnsupportedReason,
  modelUnavailable,
  agentUnavailable,
  noModelsConnected,
  // Raw props the moved JSX reads; `{...props}` carries the rest. These
  // defaults mirror `ComposerImpl`'s, because the spread passes the raw
  // values, not the component's defaulted locals.
  agents = EMPTY_AGENTS,
  commands = EMPTY_COMMANDS,
  slashFiles = EMPTY_SLASH_FILES,
  models = EMPTY_MODELS,
  notice = null,
  disabled = false,
  lockForQuestion = false,
  lockForApproval = false,
  questionButtonLabel = null,
  questionActive = false,
  submitLabel = null,
  questionCanAct = true,
  escCount = 0,
  isBusy = false,
  isSending = false,
  onStop,
  stopDisabled = false,
  canStop = true,
  modelsLoading = false,
  modelRequired = false,
  onModelChange,
  modelDefaultControls,
  inheritedModel,
  providers,
  variants = EMPTY_VARIANTS,
  selectedVariant = null,
  onVariantChange,
  projectId,
  toolbarSlot,
  underbarSlot,
  rewind,
  selectedAgent = null,
  onAgentChange,
  noAccessibleAgents = false,
  agentLocked = false,
  onContextClick,
  messages,
  underbarPlacement = 'below',
  agentPickerCompact = false,
  slashMenuPlacement = 'above',
  cardClassName,
  call,
  inline = false,
  hideAgentPicker = false,
  hideContextMeter = false,
}: ComposerCardProps) {
  const connectionsAbove = useContext(ModelConnectionLayoutContext) === 'above';
  const cardRef = useRef<HTMLDivElement>(null);
  const { attachAccept, modelPickerEnabled } = useUiHostConfig();
  const inlineUnderbar = underbarPlacement === 'inline';

  // `inline`: one row while the text fits a line. Once it wraps, or anything is
  // attached, the card opens to its two rows and stays open until the box is
  // empty again: closing on width alone would flicker, since the one-row editor
  // is narrower than the card's and wraps sooner.
  const editorBoxRef = useRef<HTMLDivElement>(null);
  const [wrapped, setWrapped] = useState(false);
  useEffect(() => {
    if (!inline) return;
    if (isEmpty) {
      setWrapped(false);
      return;
    }
    const box = editorBoxRef.current;
    const editable = box?.querySelector<HTMLElement>('[contenteditable]');
    if (!editable) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(editable).lineHeight) || 20;
      if (editable.scrollHeight > lineHeight * 1.5) setWrapped(true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(editable);
    return () => observer.disconnect();
  }, [inline, isEmpty]);
  const dictation = useComposerDictation({ projectId, editorRef });
  // A take in progress: the toolbar row becomes `DictationBar` and the card glows with the voice.
  const recording = !!dictation && (dictation.phase === 'recording' || dictation.phase === 'transcribing');
  // The pickers are not on screen during a take: a `/` command that opens one
  // must not leave it to pop up when the toolbar returns.
  useEffect(() => {
    if (!recording || !(agentMenuOpen || modelMenuOpen || reasoningMenuOpen)) return;
    setAgentMenuOpen(false);
    setModelMenuOpen(false);
    setReasoningMenuOpen(false);
  }, [recording, agentMenuOpen, modelMenuOpen, reasoningMenuOpen, setAgentMenuOpen, setModelMenuOpen, setReasoningMenuOpen]);
  // A held Enter that ended a take (in the editor, or on a focused Done) must
  // not send the words it inserts: from the moment the take ends, Enter's
  // auto-repeat is dropped until the key comes up or a fresh press lands.
  const dropRepeatEnterRef = useRef(false);
  const dictationPhase = dictation?.phase;
  useEffect(() => {
    if (dictationPhase === 'transcribing') dropRepeatEnterRef.current = true;
  }, [dictationPhase]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return;
      if (!event.repeat) {
        dropRepeatEnterRef.current = false;
        return;
      }
      if (!dropRepeatEnterRef.current) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Enter') dropRepeatEnterRef.current = false;
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);
  // Tab cycles the agent from the editor (`composer.tsx`). The agent is off
  // screen during a take, so Tab keeps its usual job: moving focus to the
  // bar's controls. Capture on the card stops it before the editor sees it.
  useEffect(() => {
    const card = cardRef.current;
    if (!recording || !card) return;
    const keepTab = (event: KeyboardEvent) => {
      if (event.key === 'Tab') event.stopPropagation();
    };
    card.addEventListener('keydown', keepTab, true);
    return () => card.removeEventListener('keydown', keepTab, true);
  }, [recording, cardRef]);
  // Browsing prompt history opens the card too: its "x of y" line needs the two-row layout.
  const collapsed =
    !recording &&
    inline &&
    !wrapped &&
    !historyPosition &&
    attachedFiles.length === 0 &&
    pastes.length === 0 &&
    commandAttachmentPlan.kind !== 'refuse';

  /*
    `chat_input` on: one control under the card for the agent, model, effort
    and every session override (`chat-input/chat-input-control.tsx`). The
    toolbar then draws no model or effort picker, and the overrides gear the
    host puts in `toolbarSlot` publishes its rows to the control instead of
    drawing itself (`ChatInputOverridesProvider`). Off, nothing here changes.
  */
  const chatInputEnabled = useFeatureFlag(projectId ?? null, 'chat_input').enabled;
  // The agent rail (`agent_rail`, desktop): the agent is the one picked on the rail, whose
  // sidebar is open, so the composer offers no second way to change it.
  const agentRailOn = useFeatureFlag(projectId ?? null, 'agent_rail').enabled;
  const isMobile = useIsMobile();
  const noAgentPicker = hideAgentPicker || (agentRailOn && !isMobile);
  // Inside a space the `@` menu is its people and agents (`menus/space-mentions.ts`).
  const spaceMentions = useContext(SpaceMentionContext);
  // The `+` menu's categories: the same list a bare `@` shows.
  const mentionCategories = useMemo(
    () => availableMentionCategories({ space: !!spaceMentions, drive: !!driveMentions, project: !!mentionProjectId }),
    [spaceMentions, driveMentions, mentionProjectId],
  );
  const handleMentionCategory = useCallback(
    (id: MentionCategoryId) => editorRef.current?.typeTrigger?.(categoryTrigger(id)),
    [editorRef],
  );
  const chatInputOpen = agentMenuOpen || modelMenuOpen || reasoningMenuOpen;
  // A program agent (`run` in kortix.yaml) has no model: its listing names provider `program`.
  const programAgent = resolveProgramAgent(primaryAgents, selectedAgent);
  const defaultAgent = useProjectConfig(projectId ?? null)?.default_agent ?? null;
  const chatInput = useMemo<ComposerUnderbarProps['chatInput']>(() => {
    if (!chatInputEnabled) return undefined;
    return {
      // The `/` palette's "Switch agent", "Switch model" and "Set reasoning
      // effort" rows all open this one control, on the row they name.
      open: chatInputOpen,
      onOpenChange: (next: boolean) => {
        setAgentMenuOpen(next);
        if (!next) {
          setModelMenuOpen(false);
          setReasoningMenuOpen(false);
        }
      },
      initialRow: modelMenuOpen ? 'model' : reasoningMenuOpen ? 'effort' : null,
      // The same predicates the toolbar's pickers render on.
      showModel: modelPickerEnabled && (models.length > 0 || modelRequired) && !!onModelChange,
      models,
      modelsLoading,
      selectedModel: availableSelectedModel,
      inheritedModel,
      onModelChange,
      providers,
      modelDefaultControls,
      projectId,
      variants,
      selectedVariant,
      onVariantChange: modelPickerEnabled ? onVariantChange : undefined,
    };
  }, [
    chatInputEnabled,
    chatInputOpen,
    modelMenuOpen,
    reasoningMenuOpen,
    setAgentMenuOpen,
    setModelMenuOpen,
    setReasoningMenuOpen,
    modelPickerEnabled,
    models,
    modelRequired,
    onModelChange,
    modelsLoading,
    availableSelectedModel,
    inheritedModel,
    providers,
    modelDefaultControls,
    projectId,
    variants,
    selectedVariant,
    onVariantChange,
  ]);

  return (
    <ChatInputOverridesProvider enabled={chatInputEnabled}>
    {connectionsAbove ? <ModelConnectionBar show={noModelsConnected} /> : null}
    {/* Docked ask: the bottom of the muted tray, around the card only, so the
        underbar stays outside it. Always this one wrapper, so docking never
        remounts the card (and its editor); without an ask it is `display: contents`. */}
    <div className={questionActive ? COMPOSER_DOCK_TRAY_BOTTOM_CLASS : 'contents'}>
    <div
      ref={cardRef}
      // `inline` only: the card is one row (attach, text, send). A host styles the
      // two shapes through `cardClassName` (`data-[composer-collapsed]:…`).
      data-composer-collapsed={collapsed ? '' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDropFiles}
      className={cn(
        // The global border (`border`: 0.8px `border-border`), like every other
        // surface; not `border-strong` (Jay, 2026-11-26). No shadow: it sits in
        // the page, flat.
        'bg-background relative isolate z-10 w-full rounded-xl border',
        // `inline` draws its own even inset (below); the full composer keeps its top band,
        // and so does `inline` while tiles sit above the text.
        collapsed || (inline && attachedFiles.length === 0 && pastes.length === 0) ? 'pt-0' : 'pt-3',
        // The drag border swaps colour AND gains a ring. Without this it
        // snapped: a hard flash the moment a file crossed the card.
        'duration-normal ease-default transition-[border-color]',
        'motion-reduce:transition-none',
        cardClassName,
        // `border-ring!`: the drag colour must beat any border colour a host
        // passes in `cardClassName`.
        isDragOver && 'border-ring! ring-ring/15 ring',
        // A layer above (`ComposerAboveCard`) owns the top corners: a notice,
        // or a visible strip (known only to CSS, through `data-composer-stack`).
        !questionActive && notice && 'rounded-t-none',
        !questionActive &&
          '[[data-composer-stack]:has(>[data-composer-strip]:not(:empty))+&]:rounded-t-none',
        // Docked ask: the card sits inset on the muted tray
        // (`COMPOSER_DOCK_TRAY_CLASS`), fully rounded, concentric with it.
        questionActive && 'rounded-lg',
      )}
    >
      {/* What the dimmed card is asking for. Without it the drag state said
          only "something is happening" — it never named the action or its
          result. `pointer-events-none` so it can never eat the drop. */}
      {isDragOver && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center"
        >
          <span className="text-foreground bg-sidebar/80 rounded-md px-3 py-1.5 text-sm font-medium">
            {tHardcodedUi.raw('i18nComplete.text1ab1b095c1ed')}
          </span>
        </div>
      )}

      {dictation && (
        <DictationGlow
          active={dictation.phase === 'recording'}
          level={dictation.level}
          radiusClassName={questionActive ? 'rounded-lg' : 'rounded-xl'}
        />
      )}

      <div
        className={cn(
          'relative z-[1] flex w-full flex-col overflow-visible',
          'transition-opacity duration-(--duration-normal) ease-[cubic-bezier(0.23,1,0.32,1)]',
          'motion-reduce:transition-none',
          isDragOver && 'opacity-30',
        )}
      >
        {/* Inline chips: thread context, todos, queue — unified spacing */}

        {historyPosition && (
          <div
            aria-live="polite"
            className={cn(
              'text-muted-foreground text-xs tabular-nums select-none',
              // Inline: on the typed text's left edge (card p-1.5 + editor px-1.5), above it.
              inline ? 'px-3 pt-2.5' : 'px-4 pb-1',
            )}
          >
            {tHardcodedUi('promptHistory', historyPosition)}
          </div>
        )}

        <AttachmentTiles
          files={attachedFiles}
          uploads={promptAttachmentItems}
          onRemove={removeAttachedFile}
          onRetry={retryAttachedFile}
          pastes={pastes}
          onRemovePaste={removePaste}
          onOpenPaste={
            onOpenPastedContent ? (paste) => onOpenPastedContent(paste.id, paste.text) : undefined
          }
        />

        {/*
          The `/` command + attachments refusal. Directly under the tiles it
          refers to, and above the editor, so the files, the reason, and the
          two ways out are all in one glance.

          `role="alert"`: this appears in response to the user's own edit but
          it also DISABLES the send button, and a control that goes dead with
          no announcement is the exact "indistinguishable from broken" state
          the notice bar above the card exists to prevent.
        */}
        {commandAttachmentPlan.kind === 'refuse' && (
          <div
            role="alert"
            className="text-muted-foreground flex items-start gap-2 px-4 pt-3 text-xs"
          >
            <WarningIcon className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 text-balance">
              <span className="text-foreground font-medium">
                {commandAttachmentPlan.message}.
              </span>{' '}
              {commandAttachmentPlan.description}
            </span>
          </div>
        )}

        <div
          className={cn(
            // Collapsed: attach | text | send in one row. The toolbar's two halves
            // take the outer columns (`ComposerToolbar collapsed`); the editor the middle.
            collapsed
              ? 'grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-0 p-1.5'
              : inline
                ? // Open: the same inset as one row on every side, and a shorter scroll (70% of the full composer's).
                  'flex min-w-0 flex-col p-1.5 [&_[contenteditable]]:max-h-[31vh] sm:[&_[contenteditable]]:max-h-[28vh]'
                : 'flex min-w-0 flex-col px-2 pb-2',
            lockForApproval && 'composer-locked-approval',
            (attachedFiles.length > 0 || pastes.length > 0) && 'pt-3',
          )}
        >
          {/*
            This padding is part of the input, so it has to behave like it.
            `px-1 pb-9` lives on THIS element, not on the contenteditable
            inside it, so the band under the last line and the strip down
            each side were dead: a press landed on the div, the editor
            never took focus, and nothing happened. That band is exactly
            where you click to resume typing, which made the composer read as
            broken. `cursor-text` matches the affordance to the behaviour.

            The guard is in `shouldFocusEditorFromPadding` — see it for why
            only a press that TERMINATES here may be forwarded.
          */}
          <div
            ref={editorBoxRef}
            className={cn(
              'relative min-w-0 cursor-text',
              // Inline, the text starts where the paperclip's glyph starts: one left edge in both states.
              collapsed
                ? // One line, centred on the buttons: no empty min-height under it, and the paperclip's own inset as the gap.
                  // Up 1px: the line box centres the descenders too, so the letters sat ~1.5px under the icons' centre.
                  'col-start-2 row-start-1 -translate-y-px py-1 pr-1 pl-0 [&_[contenteditable]]:min-h-0' : inline ? 'px-1.5 pt-2 pb-3' : 'px-1 pb-9',
            )}
            onMouseDown={(e) => {
              if (
                !shouldFocusEditorFromPadding({
                  onWrapperItself: e.target === e.currentTarget,
                  disabled: editorDisabled,
                })
              ) {
                return;
              }
              // Before focusing, or the browser starts its own selection on
              // the div and immediately fights the caret we are placing.
              e.preventDefault();
              editorRef.current?.focus();
            }}
          >
            <AnimatedComposerPlaceholder
              placeholder={editorPlaceholder}
              active={animatePlaceholder && !recording}
            />
            <Suspense fallback={<ComposerEditorFallback />}>
              <ComposerEditorLazy
                ref={setEditorRef}
                placeholder={animatePlaceholder && !recording ? '' : editorPlaceholder}
                disabled={editorDisabled}
                // During a take Enter means Done (Escape means Discard); Send is not on screen.
                onSubmit={recording && dictation ? dictation.finish : handleSubmit}
                onArrowUpAtStart={handleArrowUpAtStart}
                onArrowDownAtEnd={handleArrowDownAtEnd}
                onEmptyChange={setIsEmpty}
                onDocChange={handleDocChange}
                agents={agents}
                sessions={allSessions ?? []}
                currentSessionId={sessionId}
                spaceMentions={spaceMentions}
                driveMentions={driveMentions}
                mentionProjectId={mentionProjectId}
                commands={commands}
                // The pickers are off screen during a take: no palette row may open one.
                actions={recording ? slashActions.filter((action) => !controlToOpenFor(action.id)) : slashActions}
                files={slashFiles}
                onSelectAction={handleSelectAction}
                slashDockSelector={`#${dockId}`}
                onMenuOpenChange={setMenuOpen}
              />
            </Suspense>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept={attachAccept ?? DEFAULT_ATTACH_ACCEPT}
            multiple
            className="hidden"
            onChange={handleFileSelect}
          />
          <ComposerToolbar
            collapsed={collapsed}
            noModel={programAgent}
            leading={
              inlineUnderbar ? (
                <ComposerUnderbar
                  hideAgentPicker={noAgentPicker}
                  variant="inline"
                  agentPickerCompact={agentPickerCompact}
                  onAttachClick={handleAttachClick}
                  mentionCategories={mentionCategories}
                  onMentionCategory={handleMentionCategory}
                  agents={primaryAgents}
                  selectedAgent={selectedAgent}
                  defaultAgent={defaultAgent}
                  onAgentChange={onAgentChange}
                  agentMenuOpen={agentMenuOpen}
                  onAgentMenuOpenChange={setAgentMenuOpen}
                  noAccessibleAgents={noAccessibleAgents}
                  agentLocked={agentLocked}
                  messages={hideContextMeter ? undefined : messages}
                  models={models}
                  selectedModel={availableSelectedModel}
                  onContextClick={hideContextMeter ? undefined : onContextClick}
                  agentsSlot={underbarSlot}
                  chatInput={chatInput}
                />
              ) : null
            }
            pickersInChatInput={chatInputEnabled}
            modelsLoading={modelsLoading}
            models={models}
            selectedModel={availableSelectedModel}
            onModelChange={onModelChange}
            modelDefaultControls={modelDefaultControls}
            providers={providers}
            modelRequired={modelRequired}
            modelMenuOpen={modelMenuOpen}
            onModelMenuOpenChange={setModelMenuOpen}
            reasoningMenuOpen={reasoningMenuOpen}
            onReasoningMenuOpenChange={setReasoningMenuOpen}
            variants={variants}
            selectedVariant={selectedVariant}
            onVariantChange={onVariantChange}
            projectId={projectId}
            // Inline placement has no under-row, so the slot (the session
            // overrides gear, meta indicator) rides the toolbar itself. With
            // the 'below' placement the ComposerUnderbar further down renders
            // it — passing it here as well would show the gear twice.
            toolbarSlot={inlineUnderbar ? toolbarSlot : undefined}
            rewind={rewind}
            isSending={isSending}
            isBusy={isBusy}
            onStop={onStop}
            stopDisabled={stopDisabled}
            canStop={canStop}
            escCount={escCount}
            lockForQuestion={lockForQuestion}
            questionButtonLabel={questionButtonLabel}
            submitLabel={submitLabel}
            questionCanAct={questionCanAct}
            hasText={!isEmpty}
            canSubmit={canSubmit}
            submitDisabled={
              submitDisabled ||
              attachmentFailed ||
              modelRejectingImages !== null ||
              commandAttachmentPlan.kind === 'refuse'
            }
            attachmentFailed={attachmentFailed}
            attachmentUnsupported={imagesUnsupportedReason}
            disabled={disabled}
            modelUnavailable={modelUnavailable}
            agentUnavailable={agentUnavailable}
            call={call}
            dictation={dictation ? <DictationControl dictation={dictation} disabled={disabled} /> : undefined}
            recordingBar={recording && dictation ? <DictationBar dictation={dictation} /> : undefined}
            onSubmit={() => handleSubmit()}
          />
        </div>
      </div>
    </div>
    </div>

    {/*
      Directly under the card, and BEFORE the underbar — the bar is a tray
      that hangs off the card's bottom edge (see `ComposerTray` for the
      overlap), so it has to be the card's next sibling.

      The card is `isolate z-10` and this is `z-0`, so the card paints over
      the overlap and only the tray's exposed strip shows.
    */}
    <ImagesUnsupportedBar modelName={noModelsConnected ? null : modelRejectingImages} />

    {/*
      Attach + agent + context ring, in a row UNDER the card — not in the
      toolbar inside it. The card carries the message and the controls that
      shape the reply; this row carries what you bring to the message and
      what it costs. See `composer-underbar.tsx` for the layout rationale.
    */}
    {/* A take hides the toolbar row INSIDE the card (`DictationBar` takes it,
        which also takes the inline underbar on the project home). This row
        under the card stays: attach, agent and the context ring keep working
        while you dictate on a session page. */}
    {inlineUnderbar ? null : (
      <ComposerUnderbar
        hideAgentPicker={noAgentPicker}
        onAttachClick={handleAttachClick}
        mentionCategories={mentionCategories}
        onMentionCategory={handleMentionCategory}
        agents={primaryAgents}
        selectedAgent={selectedAgent}
        defaultAgent={defaultAgent}
        onAgentChange={onAgentChange}
        agentMenuOpen={agentMenuOpen}
        onAgentMenuOpenChange={setAgentMenuOpen}
        noAccessibleAgents={noAccessibleAgents}
        agentLocked={agentLocked}
        messages={hideContextMeter ? undefined : messages}
        models={models}
        selectedModel={availableSelectedModel}
        onContextClick={hideContextMeter ? undefined : onContextClick}
        toolbarSlot={toolbarSlot}
        agentsSlot={underbarSlot}
        chatInput={chatInput}
      />
    )}

    {/*
      The connect prompt is NOT a tray: it is the next step, so it sits a gap
      below everything the composer owns (card and underbar) as a row of its
      own. See `ModelConnectionBar`.
    */}
    {connectionsAbove ? null : <ModelConnectionBar show={noModelsConnected} />}

    {/*
      The `'below'` dock. Absolute, not in flow: `top-full` hangs it off the
      shell's bottom edge so an opening menu paints OVER whatever sits under
      the composer (starter chips, empty page) instead of pushing it down.
      `mt-2.5` is the same gap the menu's own `mb-2.5` gives the `'above'`
      dock — there the margin faces the card, here it faces away, so the
      gap moves to the dock. The horizontal inset mirrors the shell's
      `px-4` gutter so the menu stays flush with the card edges.
      Empty (menu closed) it has zero height and intercepts nothing.

      `z-99` only beats siblings inside THIS shell (the card is
      `isolate z-10`). The shell itself is raised to `z-50` when placement
      is `'below'` so this whole stacking context sits above later siblings
      (starter suggestions). A z-index on those siblings that exceeds `z-50`
      would cover the menu again — they must stay unstacked.
    */}
    {slashMenuPlacement === 'below' && (
      <div id={dockId} className="absolute top-full right-4 left-4 z-99 mt-3.5" />
    )}
    </ChatInputOverridesProvider>
  );
}
