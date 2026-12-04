'use client';

/**
 * Unified auth — ONE flow for login and registration (email → link or
 * password). There is no sign-in/sign-up toggle: the visitor types an email,
 * Continue resolves whether that address already has an account, and the
 * password step renders in the mode the flow already knows — "Welcome back"
 * for existing accounts, "Create your account" for new ones. A wrong password
 * says wrong password; a new email is never told "Invalid login credentials".
 *
 * Identical in local and cloud. The only mode-dependent piece is whether
 * Supabase requires email confirmation (Supabase config, not a billing flag).
 * Email auth methods and social providers render only when listed in
 * `NEXT_PUBLIC_AUTH_METHODS` / `NEXT_PUBLIC_AUTH_PROVIDERS` — never as a
 * hardcoded surface.
 */
import { useTranslations } from '@/i18n/use-translations';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { ProjectPendingScreen } from '@/components/projects/project-pending-screen';
import { errorToast } from '@kortix/ui/toast';
import { AuthFrame } from '@kortix/ui/internal/auth/auth-card-shell';
import { useKortixAuthFrame } from '@/features/auth/kortix-auth-frame';
import { useAuth } from '@/features/providers/auth-provider';
import { buildMobileSessionHandoffUrl } from '@/lib/auth/mobile-handoff';
import {
  armPkceResumeGuard,
  consumePkceResumeGuard,
  seedPkceVerifierForResume,
} from '@/lib/auth/pkce-resume';
import { sanitizeAuthReturnUrl } from '@/lib/auth/return-url';
import { takeSignOutNotice } from '@/lib/auth/sign-out-notice';
import { isSessionExpired, SESSION_ENDED_REASON } from '@/lib/auth/session-expiry';
import { AuthCardForm, isSsoIdentityOf } from './auth-card-form';

// dead end with no form, spinner, or escape hatch.
const STALE_SESSION_FALLBACK_MS = 2500;

function AuthContent() {
  const t = useTranslations('auth.unified');
  const frame = useKortixAuthFrame();
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const router = useRouter();
  const searchParams = useSearchParams();
  const { supabase, user, session, isLoading, bootstrapError } = useAuth();
  const returnUrl = sanitizeAuthReturnUrl(
    searchParams.get('returnUrl') || searchParams.get('redirect'),
  );
  const mobileCallbackState =
    searchParams.get('mobile_callback') === '1' ? searchParams.get('state') : null;
  const mobileSsoEmail =
    mobileCallbackState && searchParams.get('sso') === '1'
      ? searchParams.get('email')?.trim() || null
      : null;
  const hasStartedMobileHandoff = useRef(false);
  const hasResumedPkceCode = useRef(false);

  // A bounced-back PKCE code: the server-side exchange in /auth/callback failed
  // because this browser's verifier cookie did not survive the mailbox detour,
  // and the code is still fresh and unconsumed. Re-seed the verifier this tab
  // snapshotted when the send ran and re-enter the callback, whose normal
  // exchange and success path (return-URL demotion, terms stamp, billing-aware
  // landing) then run unchanged. One shot: a re-seeded exchange that still
  // bounces goes to the resend screen, never a loop. The params are stripped
  // first so a refresh cannot re-arm a spent resume.
  const pkceResumeCode = searchParams.get('pkce_code');
  useEffect(() => {
    if (!pkceResumeCode || hasResumedPkceCode.current || isLoading) return;
    hasResumedPkceCode.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete('pkce_code');
    window.history.replaceState(null, '', url.toString());
    const resendUrl = new URL('/auth', window.location.origin);
    resendUrl.searchParams.set('expired', 'true');
    if (returnUrl) resendUrl.searchParams.set('returnUrl', returnUrl);
    if (consumePkceResumeGuard(pkceResumeCode) || !seedPkceVerifierForResume()) {
      // The re-seeded exchange already bounced once, or this tab holds no
      // snapshot (the link was opened elsewhere) and no cookie. The exchange
      // cannot complete here either way — the resend screen is the honest
      // landing, with the return URL preserved for the next attempt.
      window.location.assign(resendUrl.toString());
      return;
    }
    armPkceResumeGuard(pkceResumeCode);
    const target = new URL('/auth/callback', window.location.origin);
    target.searchParams.set('code', pkceResumeCode);
    if (returnUrl) target.searchParams.set('returnUrl', returnUrl);
    window.location.assign(target.toString());
  }, [pkceResumeCode, isLoading, returnUrl]);

  // `useAuth()`'s `user` can be stale: it's seeded from whatever session the
  // client already had cached, and only gets corrected once something
  // (an ambient refresh timer, another API call) happens to notice it died.
  // Landing on /auth with a `redirect`/`returnUrl` param is itself a strong
  // signal the session just failed server-side validation — so the moment we
  // can locally prove the cached session is dead (its own `expires_at` is
  // already in the past), stop trusting it immediately instead of waiting for
  // that ambient correction, which can take seconds in production and leaves
  // this component committed to the placeholder below with nothing on screen.
  const sessionExpired = isSessionExpired(session);

  const [forceForm, setForceForm] = useState(false);
  // The app asked for SSO (`sso=1`), usually after the API refused its session
  // with `sso_required` (KRTX-1716). Any session here other than this person's
  // SSO identity is that refused one: handing it back looped the app. It is
  // signed out on this browser, and SSO starts once that has finished — a
  // sign-out also clears the PKCE verifier SSO stores.
  const refusedForMobileSso = !!mobileSsoEmail && !!user && !isSsoIdentityOf(user, mobileSsoEmail);
  const [mobileSsoCleared, setMobileSsoCleared] = useState(false);
  const hasClearedForMobileSso = useRef(false);
  const trustedUser = !!user && !sessionExpired && !forceForm && !refusedForMobileSso;

  // A failed sign-out says so, ONCE, on the document it lands on. The
  // sign-out ends on a document load to `/auth`, so `runSignOut` cannot raise
  // a toast in the document it is leaving — it stashes the notice instead
  // (`sign-out-notice.ts`), and this effect reads and clears it. Read-and-
  // clear keeps every later `/auth` visit in the same tab silent.
  useEffect(() => {
    if (takeSignOutNotice()) {
      errorToast(tI18nComplete.raw('text6c4af31cd4ab'));
    }
  }, [tI18nComplete]);

  // A web session may already exist when the mobile user returns to this page.
  // Preserve the native handoff instead of routing that browser session to the
  // web dashboard and stranding the mobile app on its auth screen.
  useEffect(() => {
    if (isLoading) return;

    if (user && sessionExpired) {
      // Dead session, proven locally — clear it now and fall through to the
      // real form on this same render pass rather than the placeholder.
      //
      // NOT `performSignOut()`, which every logout CONTROL goes through. This
      // is session repair, not a logout: the user is already on `/auth`, and
      // the document navigation a logout performs would reload this page
      // without its `redirect`/`returnUrl` query — discarding the destination
      // the middleware bounce carried here. `scope: 'local'` is the whole job,
      // because the session is already dead server-side and there is nothing
      // left to revoke.
      setForceForm(true);
      void supabase.auth.signOut({ scope: 'local' });
      return;
    }

    if (refusedForMobileSso) {
      if (hasClearedForMobileSso.current) return;
      hasClearedForMobileSso.current = true;
      void supabase.auth.signOut({ scope: 'local' }).finally(() => setMobileSsoCleared(true));
      return;
    }

    if (!trustedUser) return;

    if (mobileCallbackState) {
      // Strict Mode re-runs effects after the deep-link navigation begins.
      // Do not fall through to the web dashboard on that second pass: it can
      // cancel the native handoff before the OS claims the app link.
      if (hasStartedMobileHandoff.current) return;
      if (!session?.access_token || !session.refresh_token) return;

      const handoffUrl = buildMobileSessionHandoffUrl({
        origin: window.location.origin,
        state: mobileCallbackState,
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
      });
      if (handoffUrl) {
        hasStartedMobileHandoff.current = true;
        window.location.assign(handoffUrl);
        return;
      }
    }

    router.replace(returnUrl);
  }, [
    isLoading,
    mobileCallbackState,
    refusedForMobileSso,
    returnUrl,
    router,
    session,
    sessionExpired,
    supabase,
    trustedUser,
    user,
  ]);

  // Safety net for staleness the local expiry check can't see (a refresh
  // token invalidated server-side while the access token's own `exp` is still
  // in the future): if we're still showing the placeholder after a beat, stop
  // trusting the cached session and render the form instead of leaving the
  // visitor on a dead screen.
  useEffect(() => {
    if (!trustedUser) return;
    const timer = setTimeout(() => setForceForm(true), STALE_SESSION_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [trustedUser]);

  // A session is already established — the effect above is redirecting (or
  // handing off to mobile). This is a hand-off, not a screen, so it shows the
  // SAME frame the destination shows: `/workspaces/start` and the project access
  // boundary both render `ProjectPendingScreen`, so the redirect produces no
  // visual change at all.
  //
  // It used to render `<AuthFrame footerVariant="default">` with the entry
  // step's own "Welcome to Kortix CompanyOS" / "Your AI Command Center" header. That is
  // the headline a signed-OUT visitor is greeted with, so replaying it the
  // instant a password is accepted read as the form bouncing backwards — and
  // the legal footer it pinned then vanished one navigation later. Three
  // different frames in a row is what made signing in look glitchy.
  if (trustedUser) {
    return <ProjectPendingScreen />;
  }

  // Render the form immediately — even while the session check is still in
  // flight. Signed-out visitors (the common case) get an instantly usable
  // page; a signed-in visitor sees the form for a beat before the redirect.
  // A stale/invalidated session (sessionExpired, or forceForm from the
  // safety-net timeout) also lands here — never a dead shell.
  return (
    <AuthFrame {...frame}>
      <AuthCardForm
        callbackError={searchParams.get('expired') === 'true' || searchParams.has('error') || searchParams.has('error_code')}
        returnUrl={returnUrl}
        // Only once the session check settled with a verdict: until then the
        // session may still refresh and carry the user back without a word.
        sessionEnded={
          !isLoading && !bootstrapError && searchParams.get('reason') === SESSION_ENDED_REASON
        }
        mobileCallbackState={mobileCallbackState}
        // Wait for the session check: an existing session goes to the app
        // through the handoff effect above, not through a fresh SSO round trip.
        mobileSsoEmail={
          isLoading || (refusedForMobileSso && !mobileSsoCleared) ? null : mobileSsoEmail
        }
      />
    </AuthFrame>
  );
}

export default function AuthPage() {
  return (
    <Suspense fallback={<div className="bg-background min-h-svh" />}>
      <AuthContent />
    </Suspense>
  );
}
