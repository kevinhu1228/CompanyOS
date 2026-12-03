'use client';

/**
 * The sign-in and sign-up form: one email field, Continue, Google under an
 * "or" where the deployment enables it, then the password, link or SSO step
 * the address needs. `/auth` renders it in its frame; `/signup` renders it on
 * its last screen, so the person never leaves the page to make an account.
 */


import { useTranslations } from '@/i18n/use-translations';
import {
  EyeIcon as Eye,
  EyeSlashIcon as EyeOff,
  PencilSimpleIcon,
} from '@phosphor-icons/react';
import { m } from 'motion/react';
import Link from 'next/link';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { EmailLinkStep } from './email-link-step';
import { resolveAuthMode } from './actions';
import {
  AUTH_NETWORK_MESSAGE,
  AUTH_TIMEOUT_MESSAGE,
  AUTH_UNEXPECTED_MESSAGE,
  submitAuthForm,
} from '@/lib/auth/submit-auth';
import { Button } from '@kortix/ui/button';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import { useBrandName } from '@kortix/ui/internal/branding/branding-provider';
import {
  FieldError,
  FieldLabel,
  InfoStrip,
  OrDivider,
  QuietLinks,
  StepHeader,
} from '@kortix/ui/internal/auth/auth-primitives';
import { useAuth } from '@/features/providers/auth-provider';
import { invalidateTokenCache, setBootstrapAuthToken } from '@/lib/auth-token';
import { ENTRY_EMAIL_STASH_KEY, ENTRY_SUBMIT_FLAG_KEY } from '@/lib/auth/entry-hydration-guard';
import { buildMobileSessionHandoffUrl } from '@/lib/auth/mobile-handoff';
import {
  seedBrowserPkceVerifier,
  stashBrowserPkceVerifier,
} from '@/lib/auth/pkce-resume';
import { resolveNewAccountReturnUrl, sanitizeAuthReturnUrl } from '@/lib/auth/return-url';
import {
  AUTH_EMAIL_COOLDOWN_SECONDS,
  type CredentialsMode,
  type EmailFlowMode,
  credentialsCopy,
  parseAuthMethods,
  passwordFailureCopy,
} from '@/lib/auth/unified-auth-flow';
import { authRedirectUrl } from '@kortix/ui/internal/lib/desktop';
// Static, not lazy: the server renders the button, and a lazy chunk that is
// still loading when the page hydrates makes React delete that button and
// render it again once the chunk arrives (a blink of up to ~360 ms).
import GoogleSignIn from '@/features/auth/google-signin';
import { getEnv } from '@/lib/env-config';
import { emailDomain, isWorkEmail } from '@/lib/personal-email';
import {
  createClient as createBrowserSupabaseClient,
  fetchSamlEnabled,
} from '@/lib/supabase/client';

type Step = 'entry' | 'sso' | 'credentials' | 'link';

// The API's per-address window (apps/api/src/auth/email-cooldown.ts): a resend
// offered sooner would only be answered "already sent".
const RESEND_COOLDOWN_SECONDS = AUTH_EMAIL_COOLDOWN_SECONDS;

// sessionStorage key holding the address a stale-bundle recovery is handing
// back to the form with. Consumed by the prefill effect on the next mount.
const STALE_BUNDLE_EMAIL_KEY = 'kortix:stale-bundle-email';

// Browser-wide method preference only; never store the address or credentials.
const AUTH_METHOD_KEY = 'kortix:auth-method';
function prefersPassword(): boolean {
  try {
    return window.localStorage.getItem(AUTH_METHOD_KEY) === 'password';
  } catch {
    return false;
  }
}
function rememberAuthMethod(method: 'password' | 'magic') {
  try {
    window.localStorage.setItem(AUTH_METHOD_KEY, method);
  } catch {
    // Sign-in still works when browser storage is unavailable.
  }
}

// How long an intent recorded by the pre-hydration entry-submit guard
// (lib/auth/entry-hydration-guard.ts) stays worth replaying.
const ENTRY_SUBMIT_TTL_MS = 60_000;

// The guard stashes the typed address as `{ t, v }`; an unparseable or stale
// entry is no recovery at all.
function parseEntryStash(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { t, v } = parsed as { t?: unknown; v?: unknown };
    if (typeof t !== 'number' || typeof v !== 'string') return null;
    if (!v || Date.now() - t > ENTRY_SUBMIT_TTL_MS) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * Next 16 rejects a server-action call whose id the running server does not
 * know by throwing `UnrecognizedActionError` (the 404 response carries
 * `x-nextjs-action-not-found: 1`). A browser holding the previous build's
 * client bundle hits this whenever a deploy rolls underneath it: the HTML it
 * rendered references action ids the new build no longer registers. The class
 * name is the stable contract; the class itself is not exported from `next`.
 */
function isUnrecognizedActionError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'UnrecognizedActionError'
  );
}

/**
 * Recover a stale client bundle: reload the document once, so the browser
 * re-fetches the build the server is actually running and the same submit
 * succeeds. A soft refresh cannot do this — the stale action ids are baked
 * into the already-loaded chunks. One shot per document: if the skew outlives
 * the reload (e.g. an edge still serving the old page), the caller surfaces
 * the error instead of looping. Returns true when it took over.
 */
let reloadedForStaleBundle = false;
function recoverStaleBundle(email: string): boolean {
  if (reloadedForStaleBundle || typeof window === 'undefined') return false;
  reloadedForStaleBundle = true;
  try {
    if (email) window.sessionStorage.setItem(STALE_BUNDLE_EMAIL_KEY, email);
  } catch {
    // Storage full or disabled: reload without the prefill.
  }
  window.location.reload();
  return true;
}

/**
 * Whether a session is `email`'s SAML identity. Mirrors the API's
 * `nonSsoIdentitySql` (apps/api/src/shared/auth-identity.ts): `is_sso_user`, an
 * explicit `sso_provider_id`/`provider_id`, or an `sso:<id>` provider tag.
 */
export function isSsoIdentityOf(
  user: { email?: string | null; is_sso_user?: boolean; app_metadata?: Record<string, unknown> },
  email: string,
): boolean {
  if ((user.email ?? '').trim().toLowerCase() !== email.trim().toLowerCase()) return false;
  if (user.is_sso_user) return true;
  const meta = user.app_metadata ?? {};
  if (meta.sso_provider_id || meta.provider_id) return true;
  const tags = [meta.provider, ...(Array.isArray(meta.providers) ? meta.providers : [])];
  return tags.some((tag) => typeof tag === 'string' && tag.startsWith('sso:'));
}

/* ─── Small shared pieces ──────────────────────────────────────────────── */

function PasswordInput({
  id,
  name,
  placeholder,
  autoComplete,
  autoFocus,
  invalid,
  describedBy,
}: {
  id: string;
  name: string;
  placeholder: string;
  autoComplete: string;
  autoFocus?: boolean;
  invalid?: boolean;
  describedBy?: string;
}) {
  const t = useTranslations('auth.unified');
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input
        id={id}
        name={name}
        type={show ? 'text' : 'password'}
        size="md"
        placeholder={placeholder}
        required
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className="pr-10"
      />
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setShow((s) => !s)}
        aria-label={show ? t('hidePassword') : t('showPassword')}
        className="text-muted-foreground hover:text-foreground absolute inset-y-0 right-0 flex w-10 items-center justify-center transition-colors"
      >
        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </button>
    </div>
  );
}

/* ─── The staged auth flow ─────────────────────────────────────────────── */

export function AuthCardForm({
  returnUrl,
  mobileCallbackState,
  mobileSsoEmail,
  callbackError,
  sessionEnded,
  title,
  description,
  onStart,
  googleFirst = false,
  focusEmail = true,
}: {
  /** The email field takes focus on load. Off where the form sits under other
   *  content, so the page does not open scrolled past it. */
  focusEmail?: boolean;
  /** Google above the email field, for a sign-up page that leads with it. */
  googleFirst?: boolean;
  /** Runs when the person submits their email or starts Google sign-in. */
  onStart?: () => void;
  /** The entry step's heading. `/auth` greets with "Welcome to {brand}". */
  title?: string;
  description?: string;
  callbackError: boolean;
  /** A bounce of an ended session, and this page found no live one to resume. */
  sessionEnded: boolean;
  returnUrl: string;
  mobileCallbackState: string | null;
  /** Address the mobile app sent with `sso=1`: SSO starts for it on mount. */
  mobileSsoEmail: string | null;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('auth.unified');
  const brandName = useBrandName();
  const enabledMethods = useMemo(() => parseAuthMethods(getEnv().AUTH_METHODS), []);
  const magicLinkEnabled = enabledMethods.includes('magic');
  const passwordEnabled = enabledMethods.includes('password');

  const [step, setStep] = useState<Step>('entry');
  const [email, setEmail] = useState('');
  // What the flow knows about the address by the time the password step shows:
  // 'signin' (account exists), 'signup' (new), or 'unknown' (the existence
  // check couldn't answer — the adaptive signup action covers both).
  const [credMode, setCredMode] = useState<CredentialsMode>('unknown');
  // True when "Use a password" opened the password step before any address was
  // typed: the step then asks for the address itself and resolves the mode on
  // submit, instead of bouncing the visitor back to fill the entry field first.
  const [credEmailEditable, setCredEmailEditable] = useState(false);
  const credEmailRef = useRef<HTMLInputElement>(null);
  // SSO interstitial state: the IdP redirect URL from the signInWithSSO probe,
  // plus what the existence check said the escape hatches should do.
  const [ssoUrl, setSsoUrl] = useState<string | null>(null);
  const ssoFallbackMode = useRef<EmailFlowMode>('unknown');
  // Which button kicked off the in-flight request — every action button
  // disables while anything is pending, but only the clicked one spins.
  const [pendingAction, setPendingAction] = useState<
    'continue' | 'link' | 'resend' | 'password' | 'sso' | null
  >(null);
  const pending = pendingAction !== null;
  // Ref, not state: the double-submit guard must hold even for the click that
  // races the re-render (state alone still reads stale `pending`).
  const submitInFlight = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(callbackError ? tI18nComplete.raw('text301fe0058472') : null);
  const [code, setCode] = useState('');
  const emailCodeReturnUrl = useRef<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [sentEmail, setSentEmail] = useState<string | null>(null);
  // The flow mode the send action resolved — which email GoTrue minted: the
  // signup confirmation for a new address, the sign-in link otherwise. Drives
  // the link step's copy so it names the mail the mailbox receives (KRTX-2195).
  const [linkMode, setLinkMode] = useState<EmailFlowMode>('unknown');
  const [resendIn, setResendIn] = useState(0);
  const emailRef = useRef<HTMLInputElement>(null);

  // The form column holds still: the story pane beside it carries the motion,
  // and a sign-in form is the task, not a show. Each step paints in place.
  const rise = (_delay = 0) => ({ initial: false as const });

  useEffect(() => {
    // The cooldown ticks on every step, not just the link step: a rate-limited
    // send cools the button that fired it (the password form's and the SSO
    // interstitial's "Email me a code" — KRTX-1882), so the countdown
    // must keep running wherever the visitor is.
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((prev) => prev - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // A stale-bundle recovery reloaded the document mid-submit; put the address
  // back so the retried submit is one click away. The controlled field
  // repaints from state.
  useEffect(() => {
    try {
      const stashed = window.sessionStorage.getItem(STALE_BUNDLE_EMAIL_KEY);
      if (stashed) {
        window.sessionStorage.removeItem(STALE_BUNDLE_EMAIL_KEY);
        setEmail(stashed);
      }
    } catch {
      // sessionStorage unavailable (privacy mode): no prefill.
    }
  }, []);

  const enabledProviders = useMemo(() => {
    const raw = getEnv().AUTH_PROVIDERS || '';
    return raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }, []);
  const googleEnabled = enabledProviders.includes('google');

  // Only probe SSO when the Supabase instance actually has SAML enabled. A fresh
  // self-hosted deployment has it off, so probing every work-email Continue would
  // just surface a scary `saml_provider_disabled` 404. Gate on the live setting so
  // SSO stays an opt-in path that lights up once an operator configures a provider.
  const [samlEnabled, setSamlEnabled] = useState(false);
  useEffect(() => {
    let active = true;
    void fetchSamlEnabled().then((enabled) => {
      if (active) setSamlEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  const clearNotices = () => {
    setErrorMessage(null);
    setInfo(null);
  };

  // Sign-in failures render inline under the field, never as a banner or
  // toast. Clearing the message before each attempt lets the field shake replay.
  const failWith = (msg: string) => {
    setErrorMessage(msg);
  };

  // The bounded layers answer with submit-auth's English sentinel messages
  // (a 20 s GoTrue bound inside an action, the route's 25 s fallback, a
  // 403/500 body) — map each sentinel back to its translated key so the
  // visitor reads the notice in their language whichever layer fired.
  const sentinelKeyFor = (message: string): string | null => {
    if (message === AUTH_TIMEOUT_MESSAGE) return t('errors.submitTimedOut');
    if (message === AUTH_NETWORK_MESSAGE) return t('errors.networkFailed');
    if (message === AUTH_UNEXPECTED_MESSAGE) return t('errors.unexpected');
    return null;
  };

  // A bounded submit's failure notice: server-provided copy for server
  // rejections, translated copy for the local failure modes.
  const noticeFor = (failure: { reason: string; message: string }) => {
    if (failure.reason === 'timeout') return t('errors.submitTimedOut');
    if (failure.reason === 'network') return t('errors.networkFailed');
    return sentinelKeyFor(failure.message) ?? failure.message;
  };

  const goToEntry = () => {
    clearNotices();
    setSentEmail(null);
    setCode('');
    setSsoUrl(null);
    ssoFallbackMode.current = 'unknown';
    setCredEmailEditable(false);
    setStep('entry');
  };

  const establishSessionAndRedirect = async (result: any) => {
    const mobileHandoffUrl = result?.mobileHandoffUrl as string | null | undefined;
    if (mobileHandoffUrl) {
      window.location.assign(mobileHandoffUrl);
      return;
    }

    // Establish the session on the CLIENT immediately so useAuth() sees the
    // user synchronously and the redirect is instant — without this the
    // client waits for a background refresh and bounces back to /auth.
    const tokens = result as { accessToken?: string | null; refreshToken?: string | null };
    if (tokens.accessToken && tokens.refreshToken) {
      try {
        const supabase = createBrowserSupabaseClient();
        await supabase.auth.setSession({
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
        });
        setBootstrapAuthToken(tokens.accessToken);
        invalidateTokenCache();
      } catch {
        // Server cookies still carry the session; fall through to redirect.
      }
    }

    // A HARD navigation, deliberately, NOT `router.push`.
    //
    // `dest` is the destination the server action resolved, which is the only
    // one that has been through the identity gate: it drops a return URL the
    // middleware bounced here for a DIFFERENT account (see
    // `shouldDemoteReturnUrl`). `setSession` above fires `onAuthStateChange`,
    // which re-renders `AuthContent` with `trustedUser === true` and runs its
    // redirect effect — `router.replace(returnUrl)` on the RAW query param,
    // ungated. A soft push loses that race: the later `replace` supersedes it
    // and lands this user on the previous one's project. A document navigation
    // is already in flight by the time that effect runs and a history swap
    // cannot supersede it.
    //
    // It also discards the Next client cache, which an identity change must
    // never carry across.
    const dest = result?.redirectTo || returnUrl;
    window.location.assign(dest);
  };

  const buildBaseFormData = (target: string) => {
    const formData = new FormData();
    formData.set('email', target);
    formData.set('returnUrl', returnUrl);
    formData.set('origin', window.location.origin);
    if (mobileCallbackState) {
      formData.set('mobileCallback', 'true');
      formData.set('mobileCallbackState', mobileCallbackState);
    }
    return formData;
  };

  const sendMagic = async (to?: string, source: 'continue' | 'link' | 'resend' = 'link') => {
    if (submitInFlight.current) return;
    const target = (to ?? email).trim();
    if (!target) return;
    submitInFlight.current = true;
    clearNotices();
    setPendingAction(source);
    if (source === 'link') rememberAuthMethod('magic');

    try {
      const formData = buildBaseFormData(target);
      // One flow: continuing IS the agreement (the legal footer says so), and
      // the email link signs in existing accounts and registers new ones alike.
      formData.set('acceptedTerms', 'true');

      // Bounded, abortable POST (see submit-auth): a hung submit surfaces as a
      // retryable error instead of a button that never comes back, and a retry
      // is a fresh fetch rather than a call queued behind the hung one.
      const outcome = await submitAuthForm('/api/auth/send-code', formData);
      if (!outcome.ok) {
        // A refused send is rate-limited, not broken: re-firing it seconds
        // later fails the same way (the dogfood run clicked through five
        // doomed attempts — KRTX-1882). Arm the same cooldown the link step
        // already shows, so the button that fired this send sits out the
        // window instead of hammering the refused action.
        if (outcome.status === 429) setResendIn(RESEND_COOLDOWN_SECONDS);
        failWith(noticeFor(outcome));
        return;
      }
      const result = outcome.result as {
        success?: boolean;
        redirectTo?: string;
        email?: string;
        message?: string;
        mode?: EmailFlowMode;
        alreadySent?: boolean;
        retryAfterSeconds?: number;
      };

      if (result.success) {
        setCode('');
        emailCodeReturnUrl.current = result.redirectTo
          ? sanitizeAuthReturnUrl(result.redirectTo)
          : resolveNewAccountReturnUrl(returnUrl);
        setSentEmail(result.email || target);
        setLinkMode(result.mode ?? 'unknown');
        // The server owns the window: inside it the action answers "already
        // sent" with the seconds left, so a reload or a second tab cannot
        // restart the countdown and mail the address again.
        setResendIn(result.retryAfterSeconds ?? RESEND_COOLDOWN_SECONDS);
        if (result.alreadySent && result.message) setInfo(result.message);
        setStep('link');
        // The action's Set-Cookie does not always reach this browser (on the
        // prod edge deployment a successful send left the cookie jar empty —
        // KRTX-2095), so seed the cookie from the value the action returned;
        // the same pattern signInWithPassword uses for the session tokens.
        // Then snapshot it: if the cookie does not survive the mailbox detour,
        // the callback bounces the code back here and the resume effect
        // completes the exchange from this snapshot instead of leaving the
        // visitor on a false "expired" screen.
        const codeVerifier = (result as { codeVerifier?: string | null }).codeVerifier;
        if (codeVerifier) seedBrowserPkceVerifier(codeVerifier);
        stashBrowserPkceVerifier();
      } else if ('message' in result) {
        // A 200 body can still carry a bounded layer's sentinel (the action's
        // 20 s bound answers through the route as {message}) — translate it.
        failWith(sentinelKeyFor(result.message as string) ?? (result.message as string));
      }
    } catch (err: any) {
      failWith(err?.message || t('errors.unexpected'));
    } finally {
      submitInFlight.current = false;
      setPendingAction(null);
    }
  };

  /**
   * Probe the address's domain for a registered SAML provider and hand the
   * browser to the IdP (or the SSO interstitial) when one exists. Shared by
   * the silent home-realm discovery in handleEntryContinue and the explicit
   * "Use single sign-on" action — one redirect/callback construction, two
   * entry points. Returns 'handled' when navigation/step change happened,
   * 'none' when the domain has no provider (callers decide whether that is a
   * silent fall-through or a user-facing error).
   */
  const attemptSsoRedirect = async (address: string): Promise<'handled' | 'none'> => {
    const domain = emailDomain(address);
    if (!domain) return 'none';
    try {
      const supabase = createBrowserSupabaseClient();
      const callbackParams = new URLSearchParams();
      if (returnUrl) callbackParams.set('returnUrl', returnUrl);
      if (mobileCallbackState) {
        callbackParams.set('mobile_callback', '1');
        callbackParams.set('state', mobileCallbackState);
      }
      const callbackPath = `${mobileCallbackState ? '/auth/mobile/callback' : '/auth/callback'}${
        callbackParams.size ? `?${callbackParams.toString()}` : ''
      }`;
      const { data, error } = await supabase.auth.signInWithSSO({
        domain,
        // We own the redirect (below) so authRedirectUrl's desktop `?desktop=true`
        // bounce stays authoritative; without skipBrowserRedirect, auth-js also
        // calls window.location.assign(data.url) — a redundant double-navigation.
        options: { redirectTo: authRedirectUrl(callbackPath), skipBrowserRedirect: true },
      });
      if (!error && data?.url) {
        // The domain is bound to a SAML provider. Ask the flow how strict
        // the org is: enforced SSO redirects straight to the IdP (no
        // password door), everything else lands on an interstitial that
        // defaults to SSO but keeps the password/email escapes visible —
        // a pre-SSO password account must never dead-end here.
        const { mode: resolved } = await resolveAuthMode(address);
        if (resolved === 'sso') {
          // Full navigation to the IdP; the callback route exchanges the
          // code on return (same PKCE path as Google OAuth).
          window.location.href = data.url;
          return 'handled';
        }
        ssoFallbackMode.current = resolved;
        setSsoUrl(data.url);
        setStep('sso');
        return 'handled';
      }
      // Work domain with no SAML provider.
    } catch (err) {
      // A stale bundle's action-id failure must reach the recovery, not read as "no SAML provider".
      if (isUnrecognizedActionError(err)) throw err;
      // SAML not enabled on this Supabase, or a transient error.
    }
    return 'none';
  };

  /**
   * Explicit "Use single sign-on" — the discoverable counterpart of the
   * silent home-realm discovery above. Two deliberate differences: it skips
   * the isWorkEmail consumer-domain gate (typing the button IS the intent),
   * and a domain with no provider surfaces a real error instead of silently
   * falling through to magic link — an invisible fall-through here reads as
   * "SSO is broken".
   */
  const handleSsoContinue = async (address: string = email) => {
    const trimmed = address.trim();
    if (!trimmed) {
      clearNotices();
      setInfo(t('sso.enterWorkEmail'));
      emailRef.current?.focus();
      return;
    }
    clearNotices();
    setPendingAction('sso');
    try {
      const outcome = await attemptSsoRedirect(trimmed);
      if (outcome === 'none') {
        const domain = emailDomain(trimmed) ?? trimmed;
        failWith(t('sso.notConfigured', { domain }));
      }
    } catch (err) {
      if (isUnrecognizedActionError(err) && recoverStaleBundle(trimmed)) return;
      failWith(t('errors.unexpected'));
    } finally {
      setPendingAction(null);
    }
  };

  // The mobile app collected the address natively and opened this page with
  // `sso=1&email=…`: prefill it and run the explicit SSO action once, so the
  // user does not retype it. The ref keeps Strict Mode's effect re-run from
  // starting a second IdP navigation.
  const hasStartedMobileSso = useRef(false);
  useEffect(() => {
    if (!mobileSsoEmail || hasStartedMobileSso.current) return;
    hasStartedMobileSso.current = true;
    setEmail(mobileSsoEmail);
    void handleSsoContinue(mobileSsoEmail);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot on the handoff address
  }, [mobileSsoEmail]);

  const runEntrySubmit = async () => {
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    // The entry field is controlled (value={email} below): what the visitor
    // typed before React attached was wiped by the hydration reset — React 19
    // sets the field back to the rendered value the moment hydration lands —
    // and the mount effect above has just restored it into state. Read the
    // DOM value first so a last-keystroke race (onChange scheduled, not yet
    // committed) never drops a character, and fall back to state — including
    // environments without a DOM (unit tests).
    const domValue = emailRef.current?.value;
    const typed = typeof domValue === 'string' ? domValue : email;
    if (typed !== email) setEmail(typed);
    const trimmed = typed.trim();
    if (!trimmed) {
      submitInFlight.current = false;
      return;
    }
    clearNotices();
    setPendingAction('continue');

    // Enterprise home-realm discovery — zero-config. When the address is a WORK
    // email (isWorkEmail skiplists gmail/outlook/… in-memory, so consumer logins
    // never reach the network) whose domain is bound to a SAML provider, hand off
    // to the IdP instead of magic-link/password. signInWithSSO returns
    // { data: { url } } for a matching domain and an error otherwise, so a work
    // domain with no provider — or a Supabase without SAML enabled — falls
    // straight through to the email flow below. Runs in both sign-in and sign-up
    // (an SSO user is JIT-provisioned on first login). `emailDomain` mirrors the
    // parser isWorkEmail used, so we probe exactly the domain it validated.
    // "SSO required" enforcement is a server-side concern; this is opportunistic
    // routing with the email flow as the always-present fallback.
    try {
      const domain = emailDomain(trimmed);
      if (samlEnabled && domain && isWorkEmail(trimmed)) {
        if ((await attemptSsoRedirect(trimmed)) === 'handled') return;
        // Work domain with no SAML provider → fall through to magic/password.
      }

      // Keep email-first unless this browser explicitly chose password.
      // The remembered choice still passes the server's SSO/signup gates.
      if (magicLinkEnabled && !(passwordEnabled && prefersPassword())) {
        // sendMagic re-acquires the in-flight guard itself; release here first
        // or the hand-off would deadlock (this function already holds it).
        submitInFlight.current = false;
        await sendMagic(trimmed, 'continue');
        return;
      }
      const { mode: resolved } = await resolveAuthMode(trimmed);
      if (resolved === 'sso') {
        // Enforced-SSO domain that slipped past the probe above (e.g. SAML
        // temporarily unreachable) — never open the password door.
        failWith(t('errors.ssoRequired'));
        return;
      }
      // 'closed' renders the neutral sign-in credentials step: whoever holds
      // an account signs in, a new visitor is told signups are shut (KRTX-3504:
      // the endpoint cannot say which, and it must not try).
      setCredMode(resolved);
      setStep('credentials');
    } catch (err) {
      if (isUnrecognizedActionError(err) && recoverStaleBundle(trimmed)) return;
      failWith(t('errors.unexpected'));
    } finally {
      submitInFlight.current = false;
      setPendingAction(null);
    }
  };

  const handleEntryContinue = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onStart?.();
    void runEntrySubmit();
  };

  // An Enter (or a Continue click) pressed while the page was still hydrating
  // never reached React: the inline pre-hydration guard prevented the native
  // GET and recorded the intent in sessionStorage. And React 19 resets the
  // entry field to its defaultValue when it hydrates, so typing that happened
  // during the gap vanishes from the DOM even without a submit. This effect
  // runs exactly when React is live, so it is both the guard's disarm point
  // and the recovery point: restore the guarded typing (the guard stashed
  // every keystroke — after a mid-gap reload the DOM field starts empty too)
  // and, when the guard recorded a submit intent, replay it through the real
  // handler — so the one press the visitor made lands in the app's submit
  // path. A stale intent is dropped; one recorded while the entry form is not
  // on screen yet stays for the effect's next run on the step change that
  // reveals it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the replay must run only on hydration and on the step change that reveals the entry form — it reads the live DOM value through the ref, and re-running on every prefill would double-fire the submit.
  useEffect(() => {
    // The guard disarms itself when the app's own effects start running;
    // environments without DOM events (unit tests) have no guard to disarm.
    try {
      window.dispatchEvent(new CustomEvent('kortix:auth-hydrated'));
    } catch {}
    try {
      const stashRaw = window.sessionStorage.getItem(ENTRY_EMAIL_STASH_KEY);
      const stash = parseEntryStash(stashRaw);
      const flaggedAt = Number(window.sessionStorage.getItem(ENTRY_SUBMIT_FLAG_KEY));
      if (!flaggedAt || Date.now() - flaggedAt > ENTRY_SUBMIT_TTL_MS || !stash) {
        window.sessionStorage.removeItem(ENTRY_SUBMIT_FLAG_KEY);
        window.sessionStorage.removeItem(ENTRY_EMAIL_STASH_KEY);
        // Typing without a submit: hand the typed address to React so the
        // visitor's next Enter or click submits it. React state is set even
        // when the field still shows the typing: the field is controlled, and
        // after hydration React clears it to `email` (still '') once this
        // effect has run. The DOM write covers a field that was already
        // wiped, so a submit in the same task cannot read an empty field.
        if (stash && step === 'entry' && emailRef.current) {
          if (!emailRef.current.value) emailRef.current.value = stash;
          setEmail(stash);
        }
        return;
      }
      // The mobile handoff owns this page's address and its own submit; a
      // stale intent from an earlier visit must not double-fire under it.
      if (step !== 'entry' || !emailRef.current || mobileSsoEmail) return;
      window.sessionStorage.removeItem(ENTRY_SUBMIT_FLAG_KEY);
      window.sessionStorage.removeItem(ENTRY_EMAIL_STASH_KEY);
      const domValue = emailRef.current.value;
      const value = domValue || stash;
      if (value && !domValue) emailRef.current.value = value;
      if (value) setEmail(value);
      if (value.trim()) void runEntrySubmit();
    } catch {
      // sessionStorage unavailable — the guard had nothing to hand over.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- replay on hydration and when the entry step appears; the submit path reads refs, not stale state
  }, [step]);
  // Password entry from either the entry or link step, without sending email.
  // The address can live in either field depending on how the step was reached,
  // and the credentials step renders it read-only from `email` — so settle on
  // one before switching, and bounce focus back if we somehow have neither.
  // Resolves existence on the way so the step opens in the right mode.
  const goToPassword = async () => {
    const target = (emailRef.current?.value || email || sentEmail || '').trim();
    if (!target) {
      // No address yet: open the password step with its own address field.
      // The mode resolves when the visitor submits both. The password choice is
      // not remembered here: "Email me a code" must lead straight back to the
      // email-first entry step, and a remembered choice would reroute Continue.
      clearNotices();
      setCredMode('unknown');
      setCredEmailEditable(true);
      setStep('credentials');
      return;
    }
    if (step === 'entry' && emailRef.current && !emailRef.current.reportValidity()) return;
    setCredEmailEditable(false);
    if (email !== target) setEmail(target);
    clearNotices();
    setPendingAction('password');
    try {
      const { mode: resolved } = await resolveAuthMode(target);
      if (resolved === 'sso') {
        failWith(t('errors.ssoRequired'));
        return;
      }
      // 'closed' renders the neutral sign-in credentials step (KRTX-3504).
      rememberAuthMethod('password');
      setCredMode(resolved);
      setStep('credentials');
    } catch (err) {
      if (isUnrecognizedActionError(err) && recoverStaleBundle(target)) return;
      failWith(t('errors.unexpected'));
    } finally {
      setPendingAction(null);
    }
  };

  const handleCredentialsSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    clearNotices();
    setPendingAction('continue');

    const formData = new FormData(e.currentTarget);
    // An editable address is read from the field itself: a password manager
    // can fill it without React seeing an onChange.
    const target = (credEmailEditable ? credEmailRef.current?.value || email : email).trim();
    formData.set('email', target);
    formData.set('returnUrl', returnUrl);
    formData.set('origin', window.location.origin);
    if (mobileCallbackState) {
      formData.set('mobileCallback', 'true');
      formData.set('mobileCallbackState', mobileCallbackState);
    }
    let mode = credMode;
    try {
      // The address was typed on this step, so its mode is not known yet.
      // Resolve it on every submit: the address can change between attempts.
      if (credEmailEditable) {
        let resolved: EmailFlowMode;
        try {
          resolved = (await resolveAuthMode(target)).mode;
        } catch (err) {
          if (isUnrecognizedActionError(err) && recoverStaleBundle(target)) return;
          failWith(t('errors.unexpected'));
          return;
        }
        if (resolved === 'sso') {
          // The SSO action lives on the entry step: send the visitor there
          // with the address kept, and say why.
          setEmail(target);
          setCredEmailEditable(false);
          setStep('entry');
          failWith(t('errors.ssoRequired'));
          return;
        }
        mode = resolved;
        setCredMode(resolved);
        if (email !== target) setEmail(target);
      }
      const copy = credentialsCopy(mode, tI18nComplete);
      if (copy.submitsAs === 'signup') {
        // Single password field (with reveal toggle) — the server still expects
        // a confirmation value, so mirror it.
        formData.set('confirmPassword', (formData.get('password') as string) || '');
        formData.set('acceptedTerms', 'true');
      }

      // Bounded, abortable POST (see submit-auth): same rationale as the
      // email-code submit — the visitor must always get an error they can
      // retry, never a button that never comes back.
      const intent = copy.submitsAs === 'signup' ? 'signup' : 'signin';
      const outcome = await submitAuthForm(`/api/auth/password?intent=${intent}`, formData);
      if (!outcome.ok) {
        failWith(noticeFor(outcome));
        return;
      }
      const result = outcome.result as Record<string, unknown>;

      if (
        result &&
        typeof result === 'object' &&
        'message' in result &&
        (!('success' in result) || !result.success) &&
        !result.requiresEmailConfirmation
      ) {
        const failureCode = (result.code as string | null) ?? null;
        const failure = passwordFailureCopy(
          {
            mode,
            code: failureCode,
            fallback: sentinelKeyFor(result.message as string) ?? (result.message as string),
          },
          tI18nComplete,
        );
        // The attempt itself proved the account exists (e.g. the existence
        // check was degraded, or it raced an account created elsewhere) —
        // relabel the step so the retry reads as the sign-in it really is.
        if (failure.switchToSignin) setCredMode('signin');
        const localizedFailure =
          failureCode === 'invalid_credentials' && (mode === 'signin' || mode === 'closed')
            ? t('errors.incorrectPassword')
            : failureCode === 'existing_account_wrong_password' && mode === 'signup'
              ? t('errors.existingAccountWrongPassword')
              : failureCode === 'existing_account_wrong_password'
                ? t('errors.incorrectPassword')
                : failure.message;
        failWith(localizedFailure);
        return;
      }

      if (result.requiresEmailConfirmation) {
        // The confirmation email is in the mailbox: show the check-your-inbox
        // step with its resend countdown. Staying on the password form left
        // "Continue" live, and every click mailed the address again.
        setSentEmail((result.email as string) || email);
        setLinkMode('signup');
        setCode('');
        setResendIn(
          typeof result.retryAfterSeconds === 'number'
            ? result.retryAfterSeconds
            : RESEND_COOLDOWN_SECONDS,
        );
        if (result.alreadySent) setInfo((result.message as string) || t('errors.confirmAccount'));
        setStep('link');
        return;
      }

      await establishSessionAndRedirect(result);
    } catch (err: any) {
      failWith(err?.message || t('errors.unexpected'));
    } finally {
      submitInFlight.current = false;
      setPendingAction(null);
    }
  };

  // The six-box input completes before React commits `code`, so it passes the
  // finished value; the submit button reads state.
  const handleVerifyCode = async (value: string = code) => {
    if (submitInFlight.current || !sentEmail || !/^\d{6}$/.test(value)) return;
    submitInFlight.current = true;
    clearNotices();
    setPendingAction('continue');
    try {
      const { data, error } = await createBrowserSupabaseClient().auth.verifyOtp({
        email: sentEmail,
        token: value,
        type: 'email',
      });
      if (error || !data.session?.access_token || !data.session.refresh_token) {
        // A rejected code is cleared: the next six digits are a fresh attempt,
        // never a correction that verifies on every keystroke.
        setCode('');
        failWith(t('errors.invalidCode'));
        return;
      }
      // The send action resolves the httpOnly bounce owner before sending.
      // Never reconstruct that policy from the raw query in the browser.
      await establishSessionAndRedirect({
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        redirectTo: emailCodeReturnUrl.current ?? resolveNewAccountReturnUrl(returnUrl),
        mobileHandoffUrl: mobileCallbackState
          ? buildMobileSessionHandoffUrl({
              origin: window.location.origin,
              state: mobileCallbackState,
              accessToken: data.session.access_token,
              refreshToken: data.session.refresh_token,
            })
          : null,
      });
    } catch {
      setCode('');
      failWith(t('errors.networkFailed'));
    } finally {
      submitInFlight.current = false;
      setPendingAction(null);
    }
  };

  const handleResend = async () => {
    if (!sentEmail || pending || resendIn > 0) return;
    await sendMagic(sentEmail, 'resend');
  };

  // Password escape off the SSO interstitial. The policy check already ran
  // when the interstitial opened, so this is a synchronous relabel + step move.
  // 'closed' opens the neutral sign-in credentials step like everywhere else,
  // instead of dead-ending — an existing account must still be able to sign in
  // with signups closed (KRTX-3504).
  const usePasswordFromSso = () => {
    const fallbackMode = ssoFallbackMode.current;
    rememberAuthMethod('password');
    clearNotices();
    setCredMode(
      fallbackMode === 'signin' || fallbackMode === 'signup' || fallbackMode === 'closed'
        ? fallbackMode
        : 'unknown',
    );
    setStep('credentials');
  };

  /* ── SSO step (domain matched a SAML provider, org does NOT enforce it) ── */
  if (step === 'sso' && ssoUrl) {
    return (
      <>
        <m.div {...rise(0)}>
          <StepHeader
            title={t('sso.title')}
            description={t.rich('sso.description', {
              email,
              address: (chunks) => (
                <span className="text-foreground font-medium wrap-break-word">{chunks}</span>
              ),
            })}
          />
        </m.div>

        <m.div {...rise(0.06)}>
          {info && <InfoStrip message={info} />}

          <Button
            type="button"
            size="lg"
            className="w-full"
            disabled={pending}
            onClick={() => {
              window.location.href = ssoUrl;
            }}
          >
            {t('sso.continue')}
          </Button>
          {errorMessage && (
            <div className="mt-3">
              <FieldError id="sso-error" message={errorMessage} />
            </div>
          )}

          <QuietLinks
            disabled={pending}
            links={[
              passwordEnabled
                ? { key: 'password', label: t('usePasswordInstead'), onClick: usePasswordFromSso }
                : null,
              magicLinkEnabled
                ? {
                    key: 'link',
                    label: pendingAction === 'link' ? t('sending') : t('emailLinkInstead'),
                    hint: resendIn > 0 ? t('link.resendIn', { seconds: resendIn }) : null,
                    onClick: () => void sendMagic(email, 'link'),
                    disabled: resendIn > 0,
                  }
                : null,
              { key: 'email', label: t('useDifferentEmail'), onClick: goToEntry },
            ]}
          />
        </m.div>
      </>
    );
  }

  if (step === 'link') {
    return (
      <EmailLinkStep
        code={code}
        onCodeChange={setCode}
        onVerify={(value) => void handleVerifyCode(value)}
        sentEmail={sentEmail}
        mode={linkMode}
        errorMessage={errorMessage}
        info={info}
        resendIn={resendIn}
        pending={pending}
        pendingAction={pendingAction}
        passwordEnabled={passwordEnabled}
        onResend={handleResend}
        onChangeEmail={goToEntry}
        onPassword={() => void goToPassword()}
      />
    );
  }

  /* ── Credentials step (password, with email-link alternative) ── */
  if (step === 'credentials') {
    const copy = credentialsCopy(credMode, tI18nComplete);
    const credentialKey =
      credMode === 'signin' ? 'signin' : credMode === 'signup' ? 'signup' : 'unknown';
    return (
      <>
        <m.div {...rise(0)}>
          <StepHeader title={t(`credentials.${credentialKey}.title`)} />
        </m.div>

        <m.div {...rise(0.06)}>
          {/* localized; identical for every address (KRTX-3504) */}
          {credMode === 'closed' && <InfoStrip message={t('errors.signupsClosed')} />}
          {info && <InfoStrip message={info} />}

          <form onSubmit={handleCredentialsSubmit} className="space-y-5">
            {/* The address this password is for. Read-only when the entry step
                supplied it: the pen goes back there to change it. Editable when
                "Use a password" was pressed before any address was typed.
                Password managers pair the password with this field
                (autoComplete="username"). */}
            <div className="space-y-3">
              <FieldLabel htmlFor="credentials-email">{t('email')}</FieldLabel>
              {credEmailEditable ? (
                <Input
                  ref={credEmailRef}
                  id="credentials-email"
                  type="email"
                  name="username"
                  size="md"
                  autoComplete="username"
                  placeholder={t('emailPlaceholder')}
                  value={email}
                  onChange={(e) => {
                    if (errorMessage) setErrorMessage(null);
                    setEmail(e.target.value);
                  }}
                  required
                  autoFocus
                />
              ) : (
                <div className="relative">
                  <Input
                    id="credentials-email"
                    type="email"
                    name="username"
                    size="md"
                    autoComplete="username"
                    value={email}
                    readOnly
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={goToEntry}
                    aria-label={t('changeEmail')}
                    className="text-muted-foreground hover:text-foreground absolute inset-y-0 right-0 flex w-10 items-center justify-center transition-colors"
                  >
                    <PencilSimpleIcon className="size-4" />
                  </button>
                </div>
              )}
            </div>
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <FieldLabel htmlFor="password">{t('password')}</FieldLabel>
                {copy.showForgotPassword && (
                  <Link
                    href="/auth/forgot-password"
                    className="text-muted-foreground hover:text-foreground text-sm transition-colors"
                  >
                    {t('forgotPassword')}
                  </Link>
                )}
              </div>
              <PasswordInput
                id="password"
                name="password"
                placeholder={t(`credentials.${credentialKey}.passwordPlaceholder`)}
                autoComplete={copy.passwordAutoComplete}
                autoFocus={!credEmailEditable}
                invalid={!!errorMessage}
                describedBy={errorMessage ? 'password-error' : undefined}
              />
              {errorMessage && <FieldError id="password-error" message={errorMessage} />}
            </div>

            <Button type="submit" size="lg" disabled={pending} className="w-full">
              {pendingAction === 'continue' ? <Loading className="size-4 shrink-0" /> : null}
              {t('continue')}
            </Button>
          </form>

          {magicLinkEnabled && (
            <QuietLinks
              disabled={pending}
              links={[
                {
                  key: 'link',
                  label: pendingAction === 'link' ? t('sending') : t('emailLinkInstead'),
                  hint: resendIn > 0 ? t('link.resendIn', { seconds: resendIn }) : null,
                  onClick: () => {
                    if (credEmailEditable) {
                      // No address typed yet: go back to the email-first entry
                      // step. A typed address must be valid before a code goes out.
                      const typed = (credEmailRef.current?.value || email).trim();
                      if (!typed) return goToEntry();
                      if (credEmailRef.current && !credEmailRef.current.reportValidity()) return;
                      void sendMagic(typed);
                      return;
                    }
                    void sendMagic();
                  },
                  disabled: resendIn > 0,
                },
              ]}
            />
          )}
        </m.div>
      </>
    );
  }

  /* ── Entry step ── */
  return (
    <>
      <m.div {...rise(0)}>
        {/* One system: no sign-in/sign-up toggle. Continue routes new emails
            into registration and existing ones into sign-in automatically. */}
        <StepHeader title={title ?? t('welcome', { name: brandName })} description={description} />
      </m.div>

      <m.div {...rise(0.06)}>
        {(info || sessionEnded) && <InfoStrip message={info ?? t('sessionEnded')} />}

        {googleEnabled && googleFirst ? (
          <>
            <GoogleSignIn
              returnUrl={returnUrl}
              mobileCallbackState={mobileCallbackState ?? undefined}
              onStart={onStart}
            />
            <OrDivider label={t('or')} />
          </>
        ) : null}

        {/* The pre-hydration submit guard targets this attribute. It ships
            from the root layout <head> (lib/auth/entry-hydration-guard.ts):
            a <script> rendered here is created by React on the client and
            logs "Encountered a script tag while rendering React component". */}
        <form onSubmit={handleEntryContinue} className="space-y-5" data-hydrate-guard>
          <div className="space-y-3">
            <FieldLabel htmlFor="email">{t('email')}</FieldLabel>
            <Input
              ref={emailRef}
              id="email"
              name="email"
              type="email"
              size="md"
              placeholder={t('emailPlaceholder')}
              // Controlled: React owns the value. The one exception is the
              // hydration moment — React 19 resets the field to the rendered
              // value then, discarding pre-hydration typing — and the mount
              // effect above restores the guard's stash (and replays an
              // intercepted submit) right after — see lib/auth/entry-hydration-guard.ts.
              // The submit handler reads the DOM value first, so a
              // last-keystroke race before a commit never drops a character.
              value={email}
              onChange={(e) => {
                if (errorMessage) setErrorMessage(null);
                setEmail(e.target.value);
              }}
              required
              autoComplete="email"
              autoFocus={focusEmail}
              aria-invalid={!!errorMessage || undefined}
              aria-describedby={errorMessage ? 'email-error' : undefined}
            />
            {errorMessage && <FieldError id="email-error" message={errorMessage} />}
          </div>
          <Button type="submit" size="lg" disabled={pending} className="w-full">
            {pendingAction === 'continue' ? <Loading className="size-4 shrink-0" /> : null}
            {t('continue')}
          </Button>
        </form>

        {/* Email leads; the provider sits under an "or", one tap away. */}
        {googleEnabled && !googleFirst && (
          <>
            <OrDivider label={t('or')} />
            <GoogleSignIn
              returnUrl={returnUrl}
              mobileCallbackState={mobileCallbackState ?? undefined}
              onStart={onStart}
            />
          </>
        )}

        {/* The alternatives share one quiet row. SSO is the discoverable
            counterpart of the silent home-realm discovery Continue already
            performs, rendered only when this deployment has SAML enabled, so
            self-hosted installs without SSO never show a dead door. */}
        <QuietLinks
          links={[
            passwordEnabled && magicLinkEnabled
              ? {
                  key: 'password',
                  label: pendingAction === 'password' ? t('oneMoment') : t('usePasswordInstead'),
                  onClick: () => void goToPassword(),
                }
              : null,
            samlEnabled
              ? {
                  key: 'sso',
                  label: pendingAction === 'sso' ? t('sso.lookingUp') : t('sso.use'),
                  onClick: () => void handleSsoContinue(),
                }
              : null,
          ]}
          disabled={pending}
        />
      </m.div>
    </>
  );
}

/* ─── Page shell ───────────────────────────────────────────────────────── */

// How long the "signed in, redirecting" placeholder is allowed to sit on
// screen before we stop trusting it. A legitimate redirect (the overwhelming
// common case) leaves this page well within this window — router.replace is a
// same-tab client transition, not a network round trip. This is a safety net
// for the case the client's cached `user` is stale (e.g. a revoked/rotated
// refresh token that hasn't hit its own `exp` yet, so the cheaper local
// expiry check below doesn't catch it) and the redirect it kicks off keeps
// bouncing back here instead of leaving — without this, the placeholder is a
