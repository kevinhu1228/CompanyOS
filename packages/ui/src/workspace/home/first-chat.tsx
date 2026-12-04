'use client';

import type { OnboardingUseCase } from '@kortix/sdk';
import { useId, type ReactNode } from 'react';

import { useUiViewer } from '../../providers/ui-provider';
import {
  ModelConnectionLayoutContext,
  SubscriptionOfferContext,
} from '../../session/models/model-connection-layout';
import { SESSION_TRANSCRIPT_CLASS } from '../../session/thread/session-transcript-class';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Skeleton } from '../../primitives/skeleton';

import { firstNameOf } from './first-chat-name';

/** The first tasks of one use case. Keys under `firstChat.starters.<use case>`. */
const TASKS = ['first', 'second', 'third'] as const;

/**
 * One leading slot for every row, so all the messages start on one x.
 * `mt-0.5` centres a `size-4` glyph in a `text-sm` line.
 */
const LEAD = 'mt-0.5 flex w-5 shrink-0 justify-center';

/**
 * "Your first chat with Kortix": what project home shows a new person instead
 * of its usual greeting, until they send their first message.
 *
 * It is laid out as a chat, not as the home hero. The composer is docked at
 * the bottom, where a session keeps it, so sending opens a real session and
 * nothing jumps. The welcome sits at the top of the page, in the transcript's
 * centred column, where the first message of a session appears.
 *
 * The welcome is static, and it stays: it is never replaced by a session.
 * Every send from here starts a new session and opens it; coming back to
 * project home shows this welcome again.
 *
 * It reads as one short message: a greeting, one line, then the first
 * messages a person can send. Each row is the exact message; pressing it puts
 * that message in the composer, unsent, for the person to edit or send. The
 * first row is the kickoff a new project's composer already holds
 * (`project-home.tsx`): the agent's guided setup (the `kortix-onboarding`
 * skill, whose stages the hint names). The other three are tasks for the use
 * case the person chose in the workspace setup; with no answer they are the
 * tasks of "Something else". Kortix itself is explained by the guided setup's
 * first reply, not here.
 *
 * The "Connect ChatGPT" and "Connect Claude" tiles sit directly above the
 * composer (`ModelConnectionLayoutContext`). The composer's `ModelConnectionBar`
 * owns them: with no model the undismissible rows, with a model the
 * dismissible `SubscriptionOffer` (`SubscriptionOfferContext`). Every other
 * composer keeps them below.
 *
 * The welcome fades in once, over 300ms. It is opacity only, so reduced motion
 * needs no other variant.
 */
export function FirstChat({
  projectId,
  composer,
  useCase,
  profileLoading = false,
  onPickStarter,
}: {
  projectId: string;
  composer: ReactNode;
  /** The use case saved by the workspace setup. None: the tasks of "Something else". */
  useCase?: OnboardingUseCase;
  /** The workspace row is still loading, so the use case is not known yet. */
  profileLoading?: boolean;
  /** Puts a row's message in the composer. */
  onPickStarter: (text: string) => void;
}) {
  const t = useTranslations('firstChat');
  const user = useUiViewer();
  const name = firstNameOf(user?.metadata);
  const headingId = useId();

  return (
    <ModelConnectionLayoutContext.Provider value="above">
      {/* Capped at the screen height: the app shell above sizes to its content
          (`min-h-svh`), so without the cap a short window grew the page and
          cut the composer off. With it the welcome scrolls and the composer
          stays whole. */}
      <div className="relative z-10 flex max-h-svh min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <section
            aria-labelledby={headingId}
            className={cn(
              SESSION_TRANSCRIPT_CLASS,
              // `pt-16` clears the floating sidebar toggle.
              'flex flex-col gap-6 pt-16 pb-6 md:pt-24',
              'transition-opacity duration-(--duration-slow) ease-out starting:opacity-0',
            )}
          >
            <div className="flex flex-col gap-2">
              <h1
                id={headingId}
                className="text-foreground text-2xl font-medium tracking-tight text-balance"
              >
                {name ? t('greeting', { name }) : t('greetingNoName')}
              </h1>
              <p className="text-muted-foreground text-base text-pretty">{t('intro')}</p>
            </div>

            {/* `-mx-3` puts the rows' glyphs on the heading's x and lets the
                  hover fill run past the text on both sides. */}
            <ul
              aria-label={t('startersLabel')}
              aria-busy={profileLoading}
              className="-mx-3 flex flex-col"
            >
              <Starter text={t('kickoff')} hint={t('setupHint')} onPick={onPickStarter} />
              {TASKS.map((task) =>
                profileLoading ? (
                  <li key={task} className="flex h-11 items-center gap-3 px-3">
                    <span className="w-5 shrink-0" />
                    <Skeleton className="h-3 w-56 py-0" />
                  </li>
                ) : (
                  <Starter
                    key={task}
                    text={t(`starters.${useCase ?? 'other'}.${task}`)}
                    onPick={onPickStarter}
                  />
                ),
              )}
            </ul>
          </section>
        </div>

        <SubscriptionOfferContext.Provider value={projectId}>
          {composer}
        </SubscriptionOfferContext.Provider>
      </div>
    </ModelConnectionLayoutContext.Provider>
  );
}

/**
 * One message a person can start with. The row's name is the message itself,
 * in name ink, so the four rows read as things to press and the line above
 * them as a sentence. The hint says what sending the message starts; it is the
 * button's description, not part of its name.
 */
function Starter({
  text,
  hint,
  onPick,
}: {
  text: string;
  hint?: string;
  onPick: (text: string) => void;
}) {
  const hintId = useId();
  return (
    <li>
      <button
        type="button"
        onClick={() => onPick(text)}
        aria-label={hint ? text : undefined}
        aria-describedby={hint ? hintId : undefined}
        className="hover:bg-hover active:bg-active focus-visible:ring-ring duration-fast flex min-h-11 w-full items-center rounded-md px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2"
      >
        {/* The button centres this line in the row; the line keeps the glyph
            on the first words when the message wraps. */}
        <span className="flex min-w-0 items-start gap-3">
          <span className={LEAD}>
            <ReplyArrowIcon className="text-muted-foreground size-4" />
          </span>
          {/* `text-sm` here sets one line height for the name and the smaller
              hint, so a wrapped hint keeps the row's rhythm. */}
          <span className="text-foreground min-w-0 text-sm text-pretty">
            {text}
            {hint ? (
              <>
                <span aria-hidden className="text-muted-foreground px-1.5">
                  ·
                </span>
                <span id={hintId} className="text-muted-foreground text-xs">
                  {hint}
                </span>
              </>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  );
}

/** The row's glyph: a line down, then an arrow right, as a reply hangs off a message. */
function ReplyArrowIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      <path d="M13.25 19.25L16.75 15.75L13.25 12.25" />
      <path d="M16.75 15.75H10.75C8.54086 15.75 6.75 13.9591 6.75 11.75V4.75" />
    </svg>
  );
}
