'use client';

import {
  ArrowRightIcon,
  UserIcon,
} from '@phosphor-icons/react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import { AuthCardForm } from '@/app/[locale]/(auth)/auth/auth-card-form';
import { useTranslations } from '@/i18n/use-translations';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { sanitizeAuthReturnUrl } from '@/lib/auth/return-url';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { AuthLegalFooter } from '@kortix/ui/internal/auth/auth-card-shell';
import { AuthFrameContext, StepNav } from '@kortix/ui/internal/auth/auth-primitives';
import { MicrosoftTeams } from '@kortix/ui/internal/icons/microsoft-teams';
import { Slack } from '@kortix/ui/internal/icons/slack';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import {
  OnboardingArt,
  type OnboardingArtKind,
  type OnboardingArtLabels,
} from '@kortix/ui/workspace/home/onboarding-art';
import {
  forgetSignupChannel,
  rememberSignupChannel,
  type SignupChannel,
} from '@kortix/ui/workspace/home/workspace-onboarding-steps';

import { signupAuthHref } from './signup-handoff';

const STEPS = ['team', 'alone', 'together', 'tools', 'work', 'memory', 'finish'] as const;
type Step = (typeof STEPS)[number];

/** The product shot each step draws. The first step draws none: it is a
 *  question. The account step draws none either: the form stands alone. */
const ART: Partial<Record<Step, OnboardingArtKind>> = {
  alone: 'alone',
  together: 'workspace',
  tools: 'tools',
  work: 'work',
  memory: 'framework',
};

const ART_LABELS = [
  'workspace', 'chat', 'pasted', 'sessions', 'agents', 'skills', 'memory', 'launch',
  'slackAsk', 'toolsTitle', 'toolsAsk', 'apps', 'changeTitle', 'changeMeta', 'review',
  'approve', 'aloneReply', 'launchReply', 'toolGmail', 'toolHubspot', 'toolSlack', 'toolsDone',
  'working', 'openInKortix', 'changeLeads', 'mailToAgent', 'teamsPosts', 'teamsFiles',
] as const satisfies ReadonlyArray<keyof OnboardingArtLabels>;

/**
 * `/signup`: what Kortix is, one idea per screen, then the account itself.
 *
 * The first screen asks where the team works (the channels claims.md lists:
 * Slack, Teams, email). The browser keeps that answer, and the workspace setup
 * offers to connect that one channel, so nobody is asked twice. The last
 * screen is the sign-up: the `/auth` form itself (`auth-card-form.tsx`),
 * so the account is made here, with the return URL `/auth` would use.
 *
 * One action per screen: the first screen advances on a pick, every other on
 * Continue, with Skip under it. Back sits with the progress bar above the
 * heading; "Sign in" in the corner is the way out from any screen.
 */
export function SignupWizard({ params }: { params: URLSearchParams }) {
  const t = useTranslations('signup');
  const [index, setIndex] = useState(0);
  const [channel, setChannel] = useState<SignupChannel | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authHref = signupAuthHref(params);
  const step: Step = STEPS[index];
  const art = ART[step];

  // A step change moves focus to the new heading, so a screen reader reads the
  // screen that replaced the old one. Not on first paint: the page just loaded.
  // The account step's heading belongs to the sign-in form, so it is found in
  // `main`; no scroll, so the art above it stays in view.
  const moved = useRef(false);
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!moved.current) return;
    const heading = headingRef.current ?? mainRef.current?.querySelector('h1');
    if (!heading) return;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  }, [index]);

  const go = (next: number) => {
    moved.current = true;
    setIndex(Math.max(0, Math.min(STEPS.length - 1, next)));
  };

  const pickChannel = (value: SignupChannel) => {
    setChannel(value);
    rememberSignupChannel(value);
    go(index + 1);
  };

  // Progress sits centred in the header; a step already passed is a segment
  // that returns to it, so the page needs no Back control.
  const progress = (current: number) => t('progress', { current: current + 1, total: STEPS.length });
  const nav = (
    <StepNav
      current={index}
      total={STEPS.length}
      label={progress(index)}
      stepLabel={progress}
      onSelect={go}
      className="w-40 sm:w-64"
    />
  );

  const channelName = channel === 'slack' ? 'Slack' : channel === 'teams' ? t('team.teams') : null;
  // A team that named its chat app reads about that app, not the generic list.
  const description =
    (step === 'tools' || step === 'together') && channelName
      ? t(`${step}.channel`, { channel: channelName })
      : t(`${step}.description`);

  return (
    <div className="bg-background flex min-h-svh flex-col">
      <header className="grid h-16 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-4 sm:px-6">
        <Link href="/" aria-label={t('home')} className="hit-area-y-3 inline-flex justify-self-start px-1">
          <KortixLogo variant="icon" size={24} className="text-foreground" />
        </Link>
        {nav}
        <Button asChild variant="ghost" size="sm" className="hit-area-y-2 justify-self-end">
          <Link href={authHref}>{t('signIn')}</Link>
        </Button>
      </header>

      <main ref={mainRef} className="flex flex-1 flex-col items-center justify-center px-4 pb-16 sm:px-6">
        <div className="flex w-full flex-col items-center">
          {art ? (
            <OnboardingArt
              kind={art}
              channel={channel === 'solo' ? null : channel}
              labels={
                Object.fromEntries(
                  ART_LABELS.map((key) => [key, t(`art.${key}`)]),
                ) as OnboardingArtLabels
              }
            />
          ) : null}

          {step === 'finish' ? (
            <div className="flex w-full justify-center">
              <div className="w-full max-w-sm">
                <AccountStep params={params} />
              </div>
            </div>
          ) : (
            <div className={cn('w-full max-w-md sm:max-w-lg', art && 'mt-6')}>
              <h1
                ref={headingRef}
                tabIndex={-1}
                // A phone wraps some titles: two lines held, so Continue stays put.
                className={cn(
                  'text-foreground text-2xl font-medium tracking-tight text-balance outline-none',
                  art && 'max-sm:min-h-[2lh]',
                )}
              >
                {t(`${step}.title`)}
              </h1>
              {/* Every art step holds the longest description's lines, so
                  Continue sits at the same spot on each step and a repeated
                  click lands on it. */}
              <p className={cn('text-muted-foreground mt-3 text-base text-pretty', art && 'min-h-[2lh] max-sm:min-h-[4lh]')}>
                {description}
              </p>

              {step === 'team' ? (
                <>
                  <ChannelPicker value={channel} onPick={pickChannel} />
                  {/* No answer needed to make an account: setup then offers no
                      chat, so an answer picked before (then Back) is dropped. */}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground mt-4 w-full"
                    onClick={() => {
                      setChannel(null);
                      forgetSignupChannel();
                      go(STEPS.length - 1);
                    }}
                  >
                    {t('skipIntro')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    size="lg"
                    className="hit-area-y-1 relative mt-6 w-full"
                    onClick={() => go(index + 1)}
                  >
                    {t('continue')}
                    <ArrowRightIcon weight="bold" className="absolute right-4 size-4" />
                  </Button>
                  {/* The explanation is optional: one click to the account. */}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground mt-2 w-full"
                    onClick={() => go(STEPS.length - 1)}
                  >
                    {t('skipIntro')}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      </main>

      <AuthLegalFooter centered />
    </div>
  );
}

/**
 * The last screen is the sign-up itself: the same form `/auth` renders, on
 * this page, so the explanation never ends on a link to another form. Google
 * sits under the email field where this deployment enables it, with the
 * sanitized return URL `/auth` would use; Continue resolves sign-up or
 * sign-in for the address typed.
 */
function AccountStep({ params }: { params: URLSearchParams }) {
  const t = useTranslations('signup');
  const returnUrl = sanitizeAuthReturnUrl(params.get('returnUrl') || params.get('redirect'));

  return (
    <div className="w-full max-w-sm">
      <AuthFrameContext.Provider value={{ centered: true, noMark: true }}>
        <AuthCardForm
          title={t('finish.title')}
          description={t('finish.description')}
          returnUrl={returnUrl}
          callbackError={false}
          sessionEnded={false}
          mobileCallbackState={null}
          mobileSsoEmail={null}
          onStart={trackCtaSignup}
          googleFirst
          focusEmail={false}
        />
      </AuthFrameContext.Provider>
    </div>
  );
}

function ChannelPicker({
  value,
  onPick,
}: {
  value: SignupChannel | null;
  onPick: (value: SignupChannel) => void;
}) {
  const t = useTranslations('signup');
  const options: Array<{ id: SignupChannel; label: string; mark: React.ReactNode }> = [
    { id: 'slack', label: 'Slack', mark: <Slack className="size-5" /> },
    { id: 'teams', label: t('team.teams'), mark: <MicrosoftTeams className="size-5" /> },
    {
      id: 'email',
      label: t('team.email'),
      mark: <MailIcon className="text-muted-foreground size-5" />,
    },
    {
      id: 'solo',
      label: t('team.solo'),
      mark: <UserIcon className="text-muted-foreground size-5" />,
    },
  ];
  return (
    <div
      role="group"
      aria-label={t('team.title')}
      className="mt-8 grid grid-cols-1 gap-2 sm:grid-cols-2"
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onPick(option.id)}
          className={cn(
            'bg-popover text-foreground hover:bg-accent duration-fast flex h-12 items-center gap-3 rounded-md border px-4 text-left text-sm transition-colors',
            'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none',
            value === option.id && 'border-foreground',
          )}
        >
          <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
            {option.mark}
          </span>
          <span className="min-w-0 truncate">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

/** The email option's mark: a closed envelope. */
function MailIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      aria-hidden
      className={className}
    >
      <path d="M7 9L12 12.5L17 9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 17V7C2 5.89543 2.89543 5 4 5H20C21.1046 5 22 5.89543 22 7V17C22 18.1046 21.1046 19 20 19H4C2.89543 19 2 18.1046 2 17Z" />
    </svg>
  );
}
