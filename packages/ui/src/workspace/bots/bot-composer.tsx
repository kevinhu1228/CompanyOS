'use client';

import type { SessionLogMessage } from '@kortix/sdk';
import type { UseSessionResult } from '@kortix/sdk/react';
import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

import { useTranslations } from '../../i18n';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { Button } from '../../primitives/button';
import { errorToast } from '../../primitives/toast';
import { useSteerSession } from '../../session/agents/steer-session';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { COMPOSER_EDITOR_SELECTOR } from '../../session/composer/esc-to-stop';
import { promptFileParts } from '../../session/composer/uploaded-file-refs';
import { QuestionPrompt, type QuestionAction, type QuestionPromptHandle } from '../../session/prompts/question-prompt';
import { SessionApprovalPrompt } from '../../session/prompts/session-approval-prompt';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';
import { withReply } from './bot-conversation-items';
import { Close } from '../../icons/close';

/** A message the composer handed over: its text, with mention refs appended. */
export interface BotOutgoing {
  text: string;
  /** The files sent with it, by name and type: the bubble draws them while they upload. */
  files?: Array<{ filename: string; mime: string }>;
  /**
   * Set when files came with it: waits for the uploads, then posts the text
   * and the files. Rejects (after a toast) when an upload or the post failed.
   * Absent for a text-only message, which the host sends itself.
   */
  deliver?: () => Promise<void>;
}

/** A composer file's name and type: what a sent bubble draws while the file uploads. */
function attachedFileMeta(file: AttachedFile): { filename: string; mime: string } {
  if (file.kind === 'local') return { filename: file.file.name, mime: file.file.type || 'application/octet-stream' };
  return { filename: file.filename, mime: file.mime };
}

/** The message a reply answers, as the composer's reply chip shows it. */
export interface BotReplyTarget {
  /** The conversation item's key: a new key replaces the chip. */
  key: string;
  /** Who wrote it: the Bot's name, or null for the person's own message. */
  author: string | null;
  /** The quote the reply carries: plain text, already an excerpt (`replyExcerpt`). */
  quote: string;
}

/** The composer's own focus request (`useComposerFocus`). */
export function focusBotComposer(): void {
  window.dispatchEvent(new CustomEvent('focus-session-textarea'));
}

/**
 * The Bot chat's composer: the session composer itself (`SessionChatInput`),
 * the same card, editor, attachment tiles, paste, drop, dictation and
 * send/stop control as the session page, with the session-only chrome off:
 * no agent, model or effort picker, no `/` commands, no context ring. The
 * attach button sits in the card's footer row (`underbarPlacement="inline"`),
 * so the card reads as one prompt-input: the text on top, attach on the left,
 * send on the right. The draft is kept per Bot session (`draftScope`).
 *
 * While the Bot waits on the person (a question, a permission or a connector
 * approval), the ask docks above the card the way the session page docks it,
 * and the person answers in place.
 *
 * A reply shows as a muted row directly above the card, outside it, so the
 * card keeps its size and shape: who it answers and one line of the message. The send carries the quote as a leading
 * `<reply_context>` block (`withReply`) and clears the chip; a send that
 * fails puts it back.
 *
 * Esc in an empty field cancels a reply first; otherwise Esc stops a running
 * turn. Text typed with nothing focused goes to the field (the composer's own
 * `useComposerFocus`).
 */
export function BotComposer({
  session,
  placeholder,
  onSend,
  onStop,
  prefill,
  replyTo = null,
  onReplyChange,
  messages,
}: {
  session: UseSessionResult;
  /** The chat's messages: Up and Down in an empty field walk back through what the person sent. */
  messages?: SessionLogMessage[];
  placeholder: string;
  /** Draw the message in the chat and deliver it. Throw to give the draft back. */
  onSend: (outgoing: BotOutgoing) => void | Promise<void>;
  /** Set while a turn runs that this viewer may stop. */
  onStop?: () => void;
  /** A text to put in the field (an example the person picked); a new `id` replaces the draft once. */
  prefill?: { id: number; text: string } | null;
  /** The message the next send replies to, or null. */
  replyTo?: BotReplyTarget | null;
  /** Set or clear the reply (the chip's X, Esc, a send). */
  onReplyChange?: (target: BotReplyTarget | null) => void;
}) {
  const t = useTranslations('botPage');
  const tQuestion = useTranslations('questionPrompt');
  const { projectId, sessionId, runtimeSessionId } = session;
  // Files go out through the prompt route, the same path a sub-agent message takes:
  // the upload handles, then the words. It needs no runtime, so a file sent while
  // the Bot's computer starts is not held back.
  const steer = useSteerSession(projectId);

  // The words and the files as one post: a text-only message the host sends itself.
  const post = useCallback(
    async (message: string, files?: AttachedFile[], attachments?: AttachmentSubmission) => {
      if (!files?.length) {
        await onSend({ text: message });
        attachments?.release();
        return;
      }
      await onSend({
        text: message,
        files: files.map(attachedFileMeta),
        deliver: async () => {
          try {
            const parts = promptFileParts(files, attachments ? await attachments.whenReady() : []);
            await steer.mutateAsync({ sessionId, text: message, files: parts });
            attachments?.release();
          } catch (error) {
            errorToast(t('chat.sendFailed'), { description: error instanceof Error ? error.message : undefined });
            throw error;
          }
        },
      });
    },
    [onSend, steer, sessionId, t],
  );

  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
      const own = appendMentionRefs(text.trim(), mentions);
      if (!replyTo) return post(own, files, attachments);
      // The chip goes with the send; a send that fails gives it back with the draft.
      onReplyChange?.(null);
      try {
        await post(withReply(replyTo.quote, own), files, attachments);
      } catch (error) {
        onReplyChange?.(replyTo);
        throw error;
      }
    },
    [post, replyTo, onReplyChange],
  );

  // The ask the Bot waits on, docked above the card as on the session page.
  const question = session.questions[0] ?? null;
  const questionRef = useRef<QuestionPromptHandle>(null);
  const [questionAction, setQuestionAction] = useState<{ label: string | null; canAct: boolean }>({ label: null, canAct: true });
  const onActionChange = useCallback(
    (action: QuestionAction, canAct: boolean) =>
      setQuestionAction({
        label: action === 'next' ? tQuestion('nextQuestion') : action === 'submit' ? tQuestion('submitAnswers') : null,
        canAct,
      }),
    [tQuestion],
  );
  const [approvalDocked, setApprovalDocked] = useState(false);
  const permissions = session.permissions;
  const { answerQuestion, rejectQuestion, answerPermission, cancel } = session;

  const inputSlot = (
    <>
      <SessionApprovalPrompt onDockedChange={setApprovalDocked} />
      {runtimeSessionId ? (
        <SessionPermissionPrompt
          sessionId={runtimeSessionId}
          permissions={permissions}
          onReply={(requestId, reply) => answerPermission(requestId, reply)}
        />
      ) : null}
      {question ? (
        <div className="w-full">
          <QuestionPrompt
            key={question.id}
            ref={questionRef}
            request={question}
            onReply={(requestId, answers) => answerQuestion(requestId, answers)}
            onReject={(requestId) => {
              // Dismissing a question ends the turn it holds, as on the session page.
              void rejectQuestion(requestId)
                .catch(() => undefined)
                .finally(() => void cancel());
            }}
            onDiscuss={(text) => steer.mutateAsync({ sessionId, text })}
            onActionChange={onActionChange}
          />
        </div>
      ) : null}
    </>
  );

  const draftScope = useMemo(() => ({ kind: 'session' as const, sessionId }), [sessionId]);
  const docked = !!question || approvalDocked || permissions.length > 0;

  // Esc in an empty field cancels a reply first. ProseMirror marks every Esc in the
  // editor handled, so this reads the field, not `defaultPrevented`: an open `@` menu
  // means the field has text. Otherwise Esc stops a running turn; a menu that takes
  // the Esc marks it handled.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    if (replyTo && onReplyChange && isEmptyField(event.target)) {
      event.preventDefault();
      onReplyChange(null);
      return;
    }
    if (event.defaultPrevented || !onStop) return;
    event.preventDefault();
    onStop();
  };

  return (
    <div onKeyDown={onKeyDown}>
      {/* Outside the composer: a reply never moves, narrows or reshapes the card. */}
      {replyTo && onReplyChange ? <ReplyChip key={replyTo.key} target={replyTo} onCancel={() => onReplyChange(null)} /> : null}
      <SessionChatInput
        // One row (attach, field, mic, send) that grows into a card as text wraps.
        inline
        cardClassName={docked ? BOT_CARD_DOCKED_CLASS : BOT_CARD_CLASS}
        projectId={projectId}
        sessionId={sessionId}
        draftScope={draftScope}
        hideAgentPicker
        hideModelPicker
        hideContextMeter
        messages={messages}
        underbarPlacement="inline"
        slashMenuPlacement="above"
        // The message column already carries the gutter: the card's edges are its edges.
        parentClassName="max-w-none px-0"
        placeholder={placeholder}
        // Static: the rotating tips (⌘K, `/` commands) are for the session page.
        hint={placeholder}
        prefill={prefill ?? null}
        isBusy={session.isBusy}
        onStop={onStop}
        canStop={!!onStop}
        isSending={steer.isPending}
        onSend={handleSend}
        inputSlot={inputSlot}
        questionActive={docked}
        lockForQuestion={!!question}
        lockForApproval={permissions.length > 0 && session.isBusy}
        onCustomAnswer={(text) => questionRef.current?.submitCustomAnswer(text)}
        questionButtonLabel={question ? questionAction.label : null}
        questionCanAct={questionAction.canAct}
        onQuestionAction={() => questionRef.current?.performAction()}
      />
    </div>
  );
}

/** The event came from the composer's editor and the editor holds no text. */
function isEmptyField(target: EventTarget): boolean {
  if (!(target instanceof Element)) return false;
  const editor = target.closest(COMPOSER_EDITOR_SELECTOR);
  return !!editor && !editor.textContent?.trim();
}

/**
 * The Bot card: a pill while it is one row, the card's own `rounded-xl` once
 * the text wraps (`data-composer-collapsed` is the shared card's one-row
 * state). The attach button takes the round shape of the mic and send
 * buttons beside it: three `size-8` circles with `size-4` glyphs on one line.
 */
const BOT_CARD_CLASS =
  'data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full';
/** A docked ask keeps the tray's inset `rounded-lg` card: no pill inside it. */
const BOT_CARD_DOCKED_CLASS = '[&_.kortix-composer-underbar_button]:rounded-full';

/**
 * The reply waiting to go out, directly above the card: who it answers, one
 * line of the message, and an X. A keyboard press on the X sends focus to
 * the field, since the X unmounts with the chip; a pointer press leaves
 * focus alone.
 */
function ReplyChip({ target, onCancel }: { target: BotReplyTarget; onCancel: () => void }) {
  const t = useTranslations('botPage');
  const cancel = (event: MouseEvent<HTMLButtonElement>) => {
    onCancel();
    if (event.detail === 0) focusBotComposer();
  };
  // A muted pill the card's width (`bg-muted`, the chat bubbles' fill), no border, no rule.
  return (
    <div className="bg-muted mb-1.5 flex w-full items-center gap-2 rounded-full py-1 pr-1 pl-4" title={target.quote}>
      <p className="min-w-0 flex-1 truncate text-sm leading-5">
        <span className="text-foreground">
          {target.author ? t('chat.replyingTo', { name: target.author }) : t('chat.replyingToYourself')}
        </span>
        <span className="text-muted-foreground">{` ${target.quote.replace(/\s+/g, ' ')}`}</span>
      </p>
      <button type="button" className={REPLY_ICON_BUTTON} aria-label={t('chat.cancelReply')} onClick={cancel}>
        <Close className="size-3.5" />
      </button>
    </div>
  );
}

/** The question tray's icon button, round to sit concentric in the pill. */
const REPLY_ICON_BUTTON =
  'text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors';
