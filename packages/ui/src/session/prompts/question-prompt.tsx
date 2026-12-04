'use client';

import { useTranslations } from '../../i18n';
/**
 * QuestionPrompt — the question card docked on top of the chat input card.
 *
 * - Header: the question, an `n of N` pager, minimize and dismiss
 * - Lettered option rows (A, B, …); checkbox rows for multi-select
 * - Single-question immediate submit on pick
 * - Multi-select toggle + Next/Confirm flow
 * - Explicit custom answer and clarification controls; composer answers remain supported
 */

import { cn } from '../../lib/utils';
import type { QuestionAnswer, QuestionInfo, QuestionRequest } from '../../internal/session-types';
import { CaretLeftIcon, CaretRightIcon, CaretUpIcon, MinusIcon } from '@phosphor-icons/react';
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '../../primitives/button';
import { Textarea } from '../../primitives/textarea';
import Loading from '../../primitives/loading';
import { Close } from '../../icons/close';
import { useIsPhone } from '../../hooks/use-mobile';
import { confirmRowLabels, questionPlainLine } from './question-labels';

// ---------------------------------------------------------------------------
// Lightweight markdown renderer for question text (no Shiki/KaTeX/Mermaid)
// ---------------------------------------------------------------------------

function QuestionMarkdown({ content, className }: { content: string; className?: string }) {
  return (
    <div className={cn('question-md', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // `pre-line`: a single newline is a line break. A question's lines (a workflow's
          // title, phases and agent count) would otherwise run together as one paragraph.
          p: ({ children }) => (
            <p className="my-1 leading-relaxed whitespace-pre-line">{children}</p>
          ),
          strong: ({ children }) => (
            <strong className="text-foreground font-semibold">{children}</strong>
          ),
          em: ({ children }) => <em className="text-muted-foreground">{children}</em>,
          ul: ({ children }) => <ul className="my-0.5 list-disc pl-4">{children}</ul>,
          ol: ({ children }) => <ol className="my-0.5 list-decimal pl-4">{children}</ol>,
          li: ({ children }) => <li className="my-0">{children}</li>,
          code: ({ children }) => (
            <code className="bg-muted rounded-sm px-1 py-0.5 font-mono text-xs">{children}</code>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:text-primary/80 underline underline-offset-2"
            >
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

/** The action the main send button should perform when a question is active. */
export type QuestionAction = 'send' | 'next' | 'submit' | 'add';

/** Methods exposed via ref for parent-driven interaction. */
export interface QuestionPromptHandle {
  /** Submit a custom answer (typed in the main chat textarea) for the current question. */
  submitCustomAnswer: (text: string) => void;
  /** Whether the current question accepts a custom text answer. */
  acceptsCustom: boolean;
  /** What action the main send button should show/perform. */
  action: QuestionAction;
  /** Whether the action can be performed right now (e.g. multi-select has selections). */
  canAct: boolean;
  /** Perform the current action (next/submit). Called by the main send button. */
  performAction: () => void;
}

interface QuestionPromptProps {
  request: QuestionRequest;
  onReply: (requestId: string, answers: QuestionAnswer[]) => void | Promise<void>;
  onReject: (requestId: string) => void;
  onDiscuss?: (text: string) => Promise<unknown>;
  /** Called whenever the question's action state changes (for syncing to the send button). */
  /** `acceptsCustom`: the current step takes a typed answer (a host may say so in its composer). */
  onActionChange?: (action: QuestionAction, canAct: boolean, acceptsCustom: boolean) => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const QuestionPrompt = React.forwardRef<QuestionPromptHandle, QuestionPromptProps>(
  function QuestionPrompt(
    { request, onReply, onReject, onActionChange, onDiscuss },
    ref,
  ) {
    const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
    const tCommon = useTranslations('common');
    const tQuestion = useTranslations('questionPrompt');
    const questions = request.questions;
    const isSingle = questions.length === 1 && !questions[0].multiple;

    const isPhone = useIsPhone();
    const [tab, setTab] = useState(0);
    // The question and its options share one scroll region: each question
    // starts at its top, never at the last one's offset.
    const panelRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      panelRef.current?.scrollTo?.({ top: 0 });
    }, [tab]);
    const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => []));
    const [replying, setReplying] = useState(false);
    const submitting = useRef(false);
    const [error, setError] = useState<string | null>(null);
    const [custom, setCustom] = useState('');
    const [discussion, setDiscussion] = useState<string | null>(null);
    const [discussing, setDiscussing] = useState(false);
    const discussingRef = useRef(false);
    /**
     * A composer host (`onActionChange`) that also takes discussion
     * (`onDiscuss`): its composer is always for asking about the question,
     * and answers, typed ones included, are given in this card.
     */
    const clarifyInComposer = Boolean(onActionChange) && Boolean(onDiscuss);
    const [answered, setAnswered] = useState(false);
    const reply = useCallback(
      async (values: QuestionAnswer[]) => {
        if (submitting.current) return;
        submitting.current = true;
        setReplying(true);
        setError(null);
        try {
          await onReply(request.id, values);
          setAnswered(true);
        } catch {
          setError(tQuestion('submitFailed'));
        } finally {
          submitting.current = false;
          setReplying(false);
        }
      },
      [onReply, request.id, tQuestion],
    );
    // Collapsed hides the body so the transcript gets the height back.
    const [collapsed, setCollapsed] = useState(false);

    const isConfirm = tab === questions.length;
    const currentQuestion = questions[tab] as QuestionInfo | undefined;
    const isMulti = currentQuestion?.multiple ?? false;
    const options = currentQuestion?.options ?? [];
    const currentAnswers = answers[tab] ?? [];
    const currentAnswerSet = new Set(currentAnswers);
    const showCustom = currentQuestion?.custom !== false;

    // -----------------------------------------------------------------------
    // Handlers
    // -----------------------------------------------------------------------

    const pick = useCallback(
      (answer: string) => {
        const next = [...answers];
        next[tab] = [answer];
        setAnswers(next);

        if (isSingle) {
          void reply([[answer]]);
          return;
        }

        // Advance to next tab
        setTab(tab + 1);
      },
      [answers, tab, isSingle, reply],
    );

    const toggle = useCallback(
      (answer: string) => {
        const existing = answers[tab] ?? [];
        const next = [...existing];
        const idx = next.indexOf(answer);
        if (idx === -1) next.push(answer);
        else next.splice(idx, 1);

        const updated = [...answers];
        updated[tab] = next;
        setAnswers(updated);
      },
      [answers, tab],
    );

    const selectOption = useCallback(
      (optIndex: number) => {
        const opts = currentQuestion?.options ?? [];
        const opt = opts[optIndex];
        if (!opt) return;

        if (isMulti) {
          toggle(opt.label);
        } else {
          pick(opt.label);
        }
      },
      [currentQuestion?.options, isMulti, toggle, pick],
    );

    /** Send a clarification request: discussion, never an answer. True when it was sent. */
    const discuss = useCallback(
      async (text: string): Promise<boolean> => {
        if (!onDiscuss || !text.trim() || discussingRef.current) return false;
        discussingRef.current = true;
        setDiscussing(true);
        setError(null);
        try {
          await onDiscuss(
            `Please clarify this question (this is not my answer):\n${currentQuestion?.question ?? questions.map((q) => q.question).join('\n')}\n\n${text}`,
          );
          return true;
        } catch {
          setError(tQuestion('clarificationFailed'));
          return false;
        } finally {
          discussingRef.current = false;
          setDiscussing(false);
        }
      },
      [onDiscuss, currentQuestion?.question, questions, tQuestion],
    );

    /** A typed answer to the current step: from the card's answer row, or a host's composer. */
    const answerCustom = useCallback(
      (value: string) => {
        const trimmed = value.trim();
        if (!trimmed || submitting.current || answered || (!isConfirm && !showCustom)) return;

        // On the Confirm tab there is no "current question" to answer. Treat a
        // typed message as the user's intent to submit: send all collected
        // answers and carry the typed text along as an extra note on the last
        // question (the per-question reply contract has no separate channel for
        // a free-form message, and an answer list already accepts custom text).
        if (isConfirm) {
          const finalAnswers = questions.map((_, i) => answers[i] ?? []);
          const lastIdx = questions.length - 1;
          if (lastIdx >= 0) {
            finalAnswers[lastIdx] = [...finalAnswers[lastIdx], trimmed];
          }
          void reply(finalAnswers);
          return;
        }

        if (isMulti) {
          const existing = answers[tab] ?? [];
          if (!existing.includes(trimmed)) {
            const next = [...existing, trimmed];
            const updated = [...answers];
            updated[tab] = next;
            setAnswers(updated);
          }
          return;
        }

        pick(trimmed);
      },
      [isConfirm, isMulti, answers, tab, pick, questions, reply, answered, showCustom],
    );

    /** Called by the parent (via ref) with the composer's text: a clarification, or a typed answer. */
    const handleCustomSubmit = useCallback(
      (value: string) => {
        if (clarifyInComposer) {
          void discuss(value);
          return;
        }
        answerCustom(value);
      },
      [clarifyInComposer, discuss, answerCustom],
    );

    const advanceToNext = useCallback(() => {
      if (currentAnswers.length > 0) {
        setTab(tab + 1);
      }
    }, [currentAnswers.length, tab]);

    // Derive what action the main send button should represent
    const action: QuestionAction = (() => {
      if (isSingle) return 'send';
      if (isConfirm) return 'submit';
      // Any non-confirm tab in a multi-question flow shows "Next"
      return 'next';
    })();

    const canAct = (() => {
      if (replying || answered) return false;
      if (action === 'submit') return answers.every((answer) => answer.length > 0);
      if (action === 'next') return currentAnswers.length > 0;
      // 'send' with an empty composer: a discussion host has nothing to send.
      return !clarifyInComposer;
    })();

    const submit = useCallback(() => {
      if (answers.some((answer) => answer.length === 0)) return;
      const finalAnswers = questions.map((_, i) => answers[i] ?? []);
      void reply(finalAnswers);
    }, [answers, questions, reply]);

    const performAction = useCallback(() => {
      if (action === 'submit') {
        submit();
      } else if (action === 'next') {
        advanceToNext();
      }
      // 'send' is handled by SessionChatInput directly (custom answer)
    }, [action, submit, advanceToNext]);

    // Notify parent of action state changes
    const acceptsCustom = clarifyInComposer || (showCustom && !isConfirm);
    useEffect(() => {
      onActionChange?.(action, canAct, acceptsCustom);
    }, [action, canAct, acceptsCustom, onActionChange]);

    // Expose imperative handle for parent-driven interaction
    useImperativeHandle(
      ref,
      () => ({
        submitCustomAnswer: handleCustomSubmit,
        acceptsCustom,
        action,
        canAct,
        performAction,
      }),
      [handleCustomSubmit, acceptsCustom, action, canAct, performAction],
    );

    const reject = useCallback(() => {
      setReplying(true);
      onReject(request.id);
    }, [request.id, onReject]);

    // -----------------------------------------------------------------------
    // Acknowledgement and pending states stay visible until the host removes the request.
    // -----------------------------------------------------------------------

    if (answered)
      return (
        <p role="status" className="px-3 py-2 text-sm">
          {tQuestion('submitted')}
        </p>
      );
    if (replying)
      return (
        <p role="status" className="flex items-center gap-2 px-3 py-2 text-sm">
          <Loading className="size-4 shrink-0" />
          {tQuestion('submitting')}
        </p>
      );

    // -----------------------------------------------------------------------
    // Render — the question docks onto the composer card as one surface:
    // the question as the title (pager and minimize on the right), then one
    // row per option. A single-choice row carries its letter and answers on
    // click; a multi-choice row carries a checkbox and Next steps on.
    // -----------------------------------------------------------------------

    const total = questions.length;
    const title = isConfirm
      ? tQuestion('review')
      : questionPlainLine(currentQuestion?.question ?? '') || currentQuestion?.header?.trim() || '';
    const confirmRows = isConfirm ? confirmRowLabels(questions) : null;
    // Typed answers go in the card's answer row, unless a composer host takes
    // them in its composer (one without discussion, the inbox deck).
    const composerHost = Boolean(onActionChange);
    const inlineCustom = showCustom && !isConfirm && (!composerHost || clarifyInComposer);
    const customExtras = isMulti
      ? currentAnswers.filter((answer) => !options.some((option) => option.label === answer))
      : [];
    // A composer host's send button already says Next / Submit answers.
    const stepButtons = !composerHost && (isConfirm || isMulti);
    // The inline discussion form is for a host without a composer.
    const showFooter = stepButtons || (Boolean(onDiscuss) && !composerHost);

    // Two groups, apart: the pager, then the card's own controls. No
    // enlarged hit areas here: on neighbours they overlap, and a click meant
    // for minimize landed on dismiss. A phone gets bigger buttons instead.
    const controls = (
      <div className="flex shrink-0 items-center gap-3">
        {!isSingle && (
          <div
            className={cn(
              'text-muted-foreground flex items-center text-xs tabular-nums',
              collapsed && 'opacity-50',
            )}
          >
            <button
              type="button"
              onClick={() => setTab(tab - 1)}
              disabled={tab === 0 || collapsed}
              aria-label={tCommon('back')}
              className={ICON_BUTTON}
            >
              <CaretLeftIcon className="size-3.5" />
            </button>
            <span className="px-0.5">
              {tQuestion('position', { current: Math.min(tab + 1, total), total })}
            </span>
            <button
              type="button"
              onClick={advanceToNext}
              disabled={isConfirm || currentAnswers.length === 0 || collapsed}
              aria-label={tCommon('next')}
              className={ICON_BUTTON}
            >
              <CaretRightIcon className="size-3.5" />
            </button>
          </div>
        )}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            aria-controls={`${request.id}-panel`}
            aria-label={collapsed ? tQuestion('expand') : tQuestion('minimize')}
            className={ICON_BUTTON}
          >
            {collapsed ? <CaretUpIcon className="size-3.5" /> : <MinusIcon className="size-3.5" />}
          </button>
          {/* A real <button>: Enter AND Space activate it natively, and Space no
              longer scrolls the transcript out from under the question. */}
          <button
            type="button"
            onClick={reject}
            aria-label={tI18nComplete.raw('text31d11513a187')}
            className={ICON_BUTTON}
          >
            <Close className="size-3.5" />
          </button>
        </div>
      </div>
    );

    return (
      // `wrap-anywhere`: the agent writes the question and its options; a long
      // unbroken string wraps instead of scrolling the card sideways.
      <div className="relative isolate z-10 w-full wrap-anywhere">
        {collapsed ? (
          <div className="flex w-full items-start gap-2 pt-0.5 pr-1 pl-3">
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              aria-expanded={false}
              aria-controls={`${request.id}-panel`}
              className="text-muted-foreground hover:text-foreground min-h-7 min-w-0 flex-1 cursor-pointer truncate text-left text-sm transition-colors"
            >
              {title}
            </button>
            {controls}
          </div>
        ) : isPhone ? (
          // A phone: the controls get a row of their own above the scroll
          // region, clear of its scroll bar, and stay put while it scrolls.
          <div className="flex justify-end pr-1">{controls}</div>
        ) : null}

        {/* One scroll region for the question and its answers: a long question
            never gets a scroll box of its own inside the card. Minimized, it
            stays mounted (hidden) so `aria-controls` resolves. */}
        <div
          ref={panelRef}
          id={`${request.id}-panel`}
          hidden={collapsed}
          aria-label={isSingle ? undefined : tI18nComplete.raw('text9a72221a2747')}
          className="scrollbar-minimal max-h-[min(420px,60dvh)] min-h-0 overflow-y-auto overscroll-contain pb-0.5"
        >
          {/* The controls float top-right: the question wraps beside them,
              then takes the card's full width below them. */}
          <div className="flow-root pt-0.5 pr-1 pl-3">
            {collapsed || isPhone ? null : <div className="float-right ml-2">{controls}</div>}
            <div className="text-foreground min-h-7 py-1 text-sm leading-5">
              {isConfirm || !currentQuestion ? (
                title
              ) : (
                <QuestionMarkdown
                  className="[&_p]:my-0 [&_p+p]:mt-1"
                  content={
                    currentQuestion.question +
                    (isMulti ? ` ${tI18nComplete.raw('text79139c621384')}` : '')
                  }
                />
              )}
            </div>
          </div>

          {error && (
            <p role="alert" className="text-destructive px-3 pb-1 text-sm">
              {error}
            </p>
          )}

            {confirmRows ? (
              <div className="flex flex-col">
                {questions.map((_, i) => {
                  const ans = answers[i] ?? [];
                  const done = ans.length > 0;
                  const label = confirmRows.labels[i];
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setTab(i)}
                      className={cn(
                        ROW,
                        confirmRows.stacked ? 'flex-col gap-0.5' : 'items-baseline gap-4',
                      )}
                    >
                      <span
                        title={label}
                        className={cn(
                          'text-muted-foreground truncate text-xs',
                          confirmRows.stacked ? 'w-full' : 'w-28 shrink-0',
                        )}
                      >
                        {label}
                      </span>
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate',
                          done ? 'text-foreground' : 'text-muted-foreground',
                        )}
                      >
                        {done ? ans.join(', ') : '—'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : currentQuestion ? (
              <div className="flex flex-col">
                {options.map((opt, i) => {
                  const isPicked = currentAnswerSet.has(opt.label);
                  const { title: optTitle, recommended } = splitRecommended(opt.label);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      aria-pressed={isPicked}
                      onClick={() => selectOption(i)}
                      className={cn(ROW, 'items-start gap-3', isPicked && !isMulti && 'bg-muted')}
                    >
                      <OptionMarker multi={isMulti} picked={isPicked} index={i} />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="text-foreground">{optTitle}</span>
                          {recommended && (
                            <span className="text-muted-foreground shrink-0 text-xs">
                              {recommended}
                            </span>
                          )}
                        </span>
                        {opt.description && (
                          <span className="text-muted-foreground text-xs leading-relaxed">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
                {/* Custom answers added to a multi-choice question: checked rows, a click removes one. */}
                {customExtras.map((answer) => (
                  <button
                    key={answer}
                    type="button"
                    onClick={() => toggle(answer)}
                    aria-pressed
                    aria-label={tQuestion('removeCustom', { answer })}
                    className={cn(ROW, 'items-start gap-3')}
                  >
                    <OptionMarker multi picked index={0} />
                    <span className="text-foreground min-w-0 break-words">{answer}</span>
                  </button>
                ))}
                {inlineCustom && (
                  <form
                    className="flex items-center gap-3 rounded-lg px-3 py-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!custom.trim()) return;
                      answerCustom(custom);
                      if (!isSingle) setCustom('');
                    }}
                  >
                    {isMulti ? (
                      <span aria-hidden="true" className="size-[18px] shrink-0" />
                    ) : (
                      <OptionMarker multi={false} picked={false} index={options.length} />
                    )}
                    <input
                      id={`${request.id}-custom`}
                      value={custom}
                      onChange={(event) => setCustom(event.target.value)}
                      placeholder={tQuestion('customPlaceholder')}
                      aria-label={tQuestion('customAnswer')}
                      className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent py-0.5 text-sm outline-none"
                    />
                    <Button type="submit" size="xs" variant="outline" disabled={!custom.trim()}>
                      {isSingle
                        ? tQuestion('submitAnswer')
                        : isMulti
                          ? tQuestion('addAnswer')
                          : tQuestion('nextQuestion')}
                    </Button>
                  </form>
                )}
              </div>
            ) : null}

            {onDiscuss && !composerHost && discussion !== null && (
              <form
                className="flex flex-col gap-1.5 px-3 pt-1.5"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (await discuss(discussion)) setDiscussion(null);
                }}
              >
                <label htmlFor={`${request.id}-discussion`} className="text-muted-foreground text-xs">
                  {tQuestion('discussionLabel')}
                </label>
                <Textarea
                  id={`${request.id}-discussion`}
                  value={discussion}
                  onChange={(event) => setDiscussion(event.target.value)}
                  disabled={discussing}
                  className="bg-background min-h-16"
                />
                <div className="flex justify-end gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setDiscussion(null)}
                    disabled={discussing}
                  >
                    {tCommon('cancel')}
                  </Button>
                  <Button type="submit" size="xs" disabled={discussing || !discussion.trim()}>
                    {tQuestion('sendClarification')}
                  </Button>
                </div>
              </form>
            )}

            {showFooter && (
              <div className="flex items-center gap-2 px-1.5 pt-0.5">
                {onDiscuss && !composerHost && discussion === null && (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground"
                    onClick={() => setDiscussion('')}
                  >
                    {tQuestion('askClarification')}
                  </Button>
                )}
                {!stepButtons ? null : isConfirm ? (
                  <Button size="xs" className="ml-auto" onClick={submit} disabled={!canAct}>
                    {tQuestion('submitAnswers')}
                  </Button>
                ) : isMulti && !isSingle ? (
                  <Button
                    size="xs"
                    variant="outline"
                    className="ml-auto"
                    onClick={advanceToNext}
                    disabled={currentAnswers.length === 0}
                  >
                    {tCommon('next')}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
      </div>
    );
  },
);

const ICON_BUTTON =
  'text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 max-sm:size-12 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40';

const ROW =
  'hover:bg-muted/70 flex w-full cursor-pointer rounded-lg px-3 py-1.5 text-left text-sm transition-colors';

/** The row's leading mark: its letter (A, B, …) for one choice, a checkbox for many. */
function OptionMarker({ multi, picked, index }: { multi: boolean; picked: boolean; index: number }) {
  if (multi) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'mt-px flex size-[18px] shrink-0 items-center justify-center rounded-sm border-[length:calc(var(--border-width,1px)*1.5)] transition-colors',
          picked ? 'border-kortix-blue bg-kortix-blue text-background' : 'border-border bg-background',
        )}
      >
        {picked && (
          <svg viewBox="0 0 16 16" fill="none" className="size-3">
            <path
              d="M3.5 8.5l3 3 6-7"
              stroke="currentColor"
              strokeWidth={2.25}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="text-muted-foreground min-w-3 shrink-0 text-xs leading-5">
      {optionLetter(index)}
    </span>
  );
}

/** A, B, … Z, then AA, AB, … for the rare list longer than 26. */
export function optionLetter(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** Agents mark the suggested option by suffixing its label with
 *  "(Recommended)". Show that as a quiet tag; the reply keeps the raw label. */
function splitRecommended(label: string): { title: string; recommended: string | null } {
  // Same result as `/^(.*?)\s*\((Recommended)\)\s*$/i`, whose `.*?` and `\s*`
  // backtrack quadratically on a long space run (CodeQL js/polynomial-redos):
  // the title is the text before the tag, trimmed, on one line.
  const match = /\((Recommended)\)\s*$/i.exec(label);
  const title = match ? label.slice(0, match.index).trimEnd() : '';
  return match && !/[\n\r\u2028\u2029]/.test(title)
    ? { title, recommended: match[1] }
    : { title: label, recommended: null };
}
