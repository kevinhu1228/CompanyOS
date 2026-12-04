'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '../../../i18n';
import {
  ApiError, type AccountSecretResource, createAccountSecretResource, deleteAccountSecretResource,
  listAccountMembers, setAccountSecretResourceAccess, rotateAccountSecretResource, updateAccountSecretResource, verifyAccountSecretResource,
  pollProjectProviderOAuth, startProjectProviderOAuth,
  completeClaudeSubscriptionLogin, startClaudeSubscriptionLogin,
} from '@kortix/sdk';
import { refreshProjectProviderState, useAccountSecretResources } from '@kortix/sdk/react';
import { ChatGptDeviceChallenge } from '../llm-provider/chatgpt-device-challenge';
import { ClaudeCodeStep } from '../llm-provider/claude-code-step';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { Field, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';
import { RadioGroup, RadioGroupItem } from '../../../primitives/radio-group';
import Loading from '../../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { DotsThreeIcon, PauseCircleIcon } from '@phosphor-icons/react';
import { errorToast, successToast } from '../../../primitives/toast';
import { ErrorState } from '../../../primitives/error-state';
import { useUiViewer } from '../../../providers/ui-provider';
import { PrincipalPicker, type PrincipalSelection } from '../../../access/access/principal-picker';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { accessSummary, chatGptSharing, type ConnectionAccessChoice, keyAccessFields, labelOwnerName, needsReconnection } from '../../../internal/lib/account-secret-access';
import { UndecryptableValue } from './undecryptable-value';
import { isSubscriptionLogin, SubscriptionAccountLine, SubscriptionAccountUsage } from './subscription-usage';

const NO_MEMBERS: PrincipalSelection = { memberIds: [], groupIds: [], inviteEmails: [] };

/** The usage limits a person picks from: the gateway stops using the login at this share of a plan window. */
const USAGE_LIMITS = [50, 60, 70, 80, 90] as const;
type StartInput = NonNullable<Parameters<typeof startProjectProviderOAuth>[2]>;

/** Between ChatGPT confirming the sign-in and the account appearing in the list. */
function ChatGptSignInFinishing({ label }: { label: string }) {
  return (
    <div role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
      <Loading variant="spokes" className="size-4" />
      <span>{label}</span>
    </div>
  );
}

/**
 * One ChatGPT device authorization at a time. A newer start, a cancel, or a
 * reset bumps the generation, so a stale poll never updates a later dialog.
 * Failures stay in `error` for the dialog to show; they are not only toasts.
 * Only `reset` and a new start clear what the dialog shows: a closing dialog
 * fades out with its last content instead of flashing its idle state.
 */
function useChatGptAuthorization(projectId: string | undefined) {
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const [challenge, setChallenge] = useState<{ url: string; code: string | null } | null>(null);
  const [waiting, setWaiting] = useState(false);
  /** ChatGPT confirmed the sign-in; the account list is catching up. */
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useCallback(() => { generation.current++; }, []);
  const reset = useCallback(() => {
    generation.current++;
    setWaiting(false); setFinishing(false); setChallenge(null); setError(null);
  }, []);
  const authorize = useCallback(async (input: StartInput, messages: { expired: string; failed: string }) => {
    if (!projectId) return null;
    const current = ++generation.current;
    const isCurrent = () => current === generation.current;
    setWaiting(true); setFinishing(false); setChallenge(null); setError(null);
    try {
      const start = await startProjectProviderOAuth(projectId, 'openai', input);
      if (!isCurrent()) return null;
      setChallenge({ url: start.verification_url, code: start.user_code });
      let interval = Math.max(2000, start.interval_ms || 3000);
      const deadline = start.expires_at || Date.now() + 10 * 60_000;
      while (isCurrent() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, interval));
        if (!isCurrent()) return null;
        let result: Awaited<ReturnType<typeof pollProjectProviderOAuth>>;
        try {
          result = await pollProjectProviderOAuth(projectId, 'openai', start.flow_id);
        } catch (err) {
          if (!isCurrent()) return null;
          if (err instanceof ApiError && err.status && err.status < 500 && ![408, 429].includes(err.status)) throw err;
          continue;
        }
        if (!isCurrent()) return null;
        if (result.status === 'pending') {
          interval = Math.max(interval, result.next_poll_ms ?? interval);
          continue;
        }
        if (result.status === 'success') {
          // Still busy: the caller closes the dialog once the list shows the
          // account, so nothing clickable appears in between.
          setChallenge(null); setFinishing(true);
          return result.credential;
        }
        throw new Error(result.status === 'failed' ? result.error : messages.expired);
      }
      if (isCurrent()) throw new Error(messages.expired);
      return null;
    } catch (err) {
      if (isCurrent()) {
        setError(err instanceof Error ? err.message : messages.failed);
        setWaiting(false); setChallenge(null);
      }
      return null;
    }
  }, [projectId]);
  return { challenge, waiting, finishing, error, authorize, cancel, reset };
}

/**
 * One Claude sign-in at a time, with the same contract as
 * `useChatGptAuthorization`: `authorize` resolves once the account is stored,
 * or with null. Between those, the server runs `claude setup-token`, claude.com
 * opens in a tab, and the member pastes the code it shows (`submitCode`). The
 * tab opens inside the click, so a popup blocker lets it through. A refused
 * code ends the sign-in: the next try signs in again.
 */
function useClaudeAuthorization(projectId: string | undefined) {
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const [challenge, setChallenge] = useState<{ url: string; code: string | null } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<{ flowId: string; generation: number; failed: string; resolve: (value: string | null) => void } | null>(null);
  const settle = (value: string | null) => {
    pending.current?.resolve(value);
    pending.current = null;
  };
  const cancel = useCallback(() => { generation.current++; settle(null); }, []);
  const reset = useCallback(() => {
    generation.current++; settle(null);
    setWaiting(false); setFinishing(false); setChecking(false); setChallenge(null); setError(null);
  }, []);
  const authorize = useCallback(async (input: StartInput, messages: { expired: string; failed: string }) => {
    if (!projectId) return null;
    settle(null);
    const current = ++generation.current;
    setWaiting(true); setFinishing(false); setChallenge(null); setError(null);
    const popup = typeof window === 'undefined' ? null : window.open('about:blank', '_blank');
    try {
      const started = await startClaudeSubscriptionLogin(projectId, input);
      if (current !== generation.current) { popup?.close(); return null; }
      setChallenge({ url: started.authorize_url, code: null });
      if (popup && !popup.closed) popup.location.href = started.authorize_url;
      return await new Promise<string | null>((resolve) => {
        pending.current = { flowId: started.flow_id, generation: current, failed: messages.failed, resolve };
      });
    } catch (err) {
      popup?.close();
      if (current === generation.current) {
        setError(err instanceof Error && err.message ? err.message : messages.failed);
        setWaiting(false); setChallenge(null);
      }
      return null;
    }
  }, [projectId]);
  const submitCode = useCallback(async (code: string) => {
    const flow = pending.current;
    if (!projectId || !flow || !code.trim()) return;
    setChecking(true); setError(null);
    try {
      const connected = await completeClaudeSubscriptionLogin(projectId, { flowId: flow.flowId, code: code.trim() });
      if (flow.generation !== generation.current) return;
      setChallenge(null); setFinishing(true);
      settle(connected.secret_id);
    } catch (err) {
      if (flow.generation !== generation.current) return;
      setError(err instanceof Error && err.message ? err.message : flow.failed);
      setWaiting(false); setChallenge(null);
      settle(null);
    } finally {
      setChecking(false);
    }
  }, [projectId]);
  return { challenge, waiting, finishing, checking, error, authorize, cancel, reset, submitCode };
}

/**
 * The line above the provider list with pooled provider keys on: new keys and
 * accounts are shared with the workspace, or, for a viewer who may not share,
 * only theirs. A component, so the permission read runs only where it shows.
 */
export function PooledProvidersNote({ projectId, className }: { projectId: string; className?: string }) {
  const t = useTranslations('pooledSecrets');
  const canShare = useCanShareProviderAccounts(projectId);
  return <p className={className}>{t(canShare ? 'sharedDescription' : 'sharedOnlyYouDescription')}</p>;
}

/**
 * Whether a new provider key or account the viewer adds is shared with the
 * workspace by default. A viewer without `project.secret.write` adds only
 * private ones ("Only you"), so the copy above each list must say so.
 */
export function useCanShareProviderAccounts(projectId: string): boolean {
  return useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE).allowed === true;
}

/**
 * Provider keys live beside the provider they configure. The secret value stays
 * write-only. With `oauth`, the panel manages ChatGPT or Claude accounts: any
 * project member can connect their own subscription ("Only you"); sharing one
 * with others needs `project.secret.write`, the same rule the API enforces.
 */
export function AccountSecretResourcesPanel({ accountId, projectId, providerId, providerName, envVar, canWrite, oauth }: {
  accountId: string;
  projectId: string;
  providerId: string;
  providerName: string;
  envVar: string;
  canWrite: boolean;
  /** A sign-in account list: ChatGPT (device code, the default) or Claude (`kind: 'claude'`, a pasted code). */
  oauth?: { projectId: string; onConnected: (providerId: string) => void; kind?: 'chatgpt' | 'claude' };
}) {
  const t = useTranslations('pooledSecrets');
  const tUndecryptable = useTranslations('secrets.undecryptable');
  const common = useTranslations('common');
  const user = useUiViewer();
  const queryClient = useQueryClient();
  const queryKey = ['account-secret-resources', accountId, projectId] as const;
  const resources = useAccountSecretResources(accountId, projectId);
  // Hide share controls on anything but an explicit grant: an owner-only
  // connection is always allowed, so a slow probe never blocks the common case.
  const canShare = useCanShareProviderAccounts(projectId);
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState('');
  const [value, setValue] = useState('');
  const [rotating, setRotating] = useState<AccountSecretResource | null>(null);
  const [reconnecting, setReconnecting] = useState<AccountSecretResource | null>(null);
  // Keeps the account's name through the exit animation, which runs after `reconnecting` clears.
  const [reconnectLabel, setReconnectLabel] = useState('');
  if (reconnecting && reconnecting.label !== reconnectLabel) setReconnectLabel(reconnecting.label);
  const [sharing, setSharing] = useState<AccountSecretResource | null>(null);
  // A new connection is shared with everyone in the workspace. A viewer who may
  // not share gets "Only you", the one choice the API accepts from them.
  // `openCreate` sets it from the probe's answer when the dialog opens.
  const [createMode, setCreateMode] = useState<ConnectionAccessChoice>('private');
  const [sharingMode, setSharingMode] = useState<'project' | 'members'>('project');
  const [selectedMembers, setSelectedMembers] = useState<PrincipalSelection>(NO_MEMBERS);
  const [deleting, setDeleting] = useState<AccountSecretResource | null>(null);
  const claude = oauth?.kind === 'claude';
  const chatGptAuthorization = useChatGptAuthorization(claude ? undefined : oauth?.projectId);
  const claudeAuthorization = useClaudeAuthorization(claude ? oauth?.projectId : undefined);
  const authorization = claude ? claudeAuthorization : chatGptAuthorization;
  /** The ChatGPT string, or its Claude twin. */
  const tAccount = (chatGptKey: string, claudeKey: string, values?: Record<string, string | number>) => t(claude ? claudeKey : chatGptKey, values);
  const signInStep = (challenge: { url: string; code: string | null } | null) => claude
    ? <ClaudeCodeStep url={challenge?.url ?? null} checking={claudeAuthorization.checking} onSubmit={(code) => void claudeAuthorization.submitCode(code)} />
    : challenge && <ChatGptDeviceChallenge url={challenge.url} code={challenge.code} />;
  const members = useQuery({ queryKey: ['account-members', accountId], queryFn: () => listAccountMembers(accountId) });
  const actorRole = members.data?.find((member) => member.user_id === user?.id)?.account_role;
  const keys = (resources.data?.secrets ?? []).filter((secret) => secret.provider_id === providerId);
  const manageable = (secret: AccountSecretResource) =>
    secret.created_by === user?.id || actorRole === 'owner' || actorRole === 'admin';
  const authMessages = { expired: t('oauthExpired'), failed: tAccount('connectFailed', 'claudeConnectFailed') };
  /** claude.com is open and the sign-in waits for the code the person pastes into the code step. */
  const claudeAwaitingCode = claude && authorization.waiting && !authorization.finishing;
  const defaultLabel = () => {
    const name = labelOwnerName(user && { email: user.email, user_metadata: user.metadata });
    return oauth && name ? tAccount('defaultAccountLabel', 'claudeDefaultAccountLabel', { name }) : '';
  };
  const closeCreate = () => {
    authorization.cancel();
    setCreating(false); setRotating(null); setValue('');
  };
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey });
    refreshProjectProviderState(queryClient, projectId);
    await queryClient.invalidateQueries({ queryKey: ['session-provider-secret-pools'] });
  };
  /** Waits only for the list this dialog sits on; the rest refreshes behind it. */
  const finishConnection = async () => {
    try {
      await queryClient.invalidateQueries({ queryKey });
    } finally {
      refreshProjectProviderState(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: ['session-provider-secret-pools'] });
      if (claude) void queryClient.invalidateQueries({ queryKey: ['claude-subscription', projectId] });
      oauth?.onConnected(claude ? 'claude-agent' : 'codex');
    }
  };
  const connectOAuth = async () => {
    if (!oauth || !label.trim()) return;
    const credential = await authorization.authorize({
      resourceLabel: label.trim(),
      sharing: chatGptSharing(createMode, selectedMembers.memberIds, user?.id),
    }, authMessages);
    if (!credential) return;
    await finishConnection().catch(() => {});
    setCreating(false);
    successToast(tAccount('accountConnected', 'claudeAccountConnected'));
  };
  const reconnectOAuth = async (secret: AccountSecretResource) => {
    const credential = await authorization.authorize({ resourceId: secret.secret_id }, authMessages);
    if (!credential) return;
    await finishConnection().catch(() => {});
    setReconnecting(null);
    successToast(tAccount('accountReconnected', 'claudeAccountReconnected'));
  };
  const openReconnect = (secret: AccountSecretResource) => {
    authorization.reset();
    setReconnecting(secret);
    // Reconnect has nothing to fill in: go straight to the device code.
    void reconnectOAuth(secret);
  };
  const closeReconnect = () => {
    authorization.cancel();
    setReconnecting(null);
  };
  const save = useMutation({
    mutationFn: async () => {
      if (rotating) return rotateAccountSecretResource(accountId, rotating.secret_id, value);
      return createAccountSecretResource(accountId, {
        project_id: projectId, ...keyAccessFields(createMode, selectedMembers.memberIds),
        provider_id: providerId, name: envVar, label: label.trim(),
        value, consumer: 'llm_gateway', strategy: 'broker',
      });
    },
    onSuccess: async (saved) => {
      await refresh();
      setCreating(false); setRotating(null); setLabel(''); setValue('');
      // The server checked the key with one call to the provider. A refusal
      // keeps the key saved; it says so instead of a plain "saved".
      const verification = (saved as AccountSecretResource | undefined)?.verification;
      if (verification?.status === 'invalid') errorToast(t('savedInvalid', { provider: providerName, message: verification.message }));
      else successToast(verification?.status === 'verified' ? t('savedVerified') : t('saved'));
    },
    onError: (error) => errorToast(error instanceof Error ? error.message : t('saveError')),
  });
  const verify = useMutation({
    mutationFn: (secretId: string) => verifyAccountSecretResource(accountId, secretId),
    onSettled: async () => { await refresh(); },
    onError: (error) => errorToast(error instanceof Error ? error.message : t('checkError')),
  });
  // Pause, resume, or set the usage limit: the gateway reads both on its next call.
  const control = useMutation({
    mutationFn: ({ secret, paused, limit }: { secret: AccountSecretResource; paused?: boolean; limit?: number | null }) =>
      updateAccountSecretResource(accountId, secret.secret_id, {
        ...(paused === undefined ? {} : { paused }),
        ...(limit === undefined ? {} : { usage_limit_percent: limit }),
      }),
    onSuccess: async (_saved, { secret, paused, limit }) => {
      // `refresh` invalidates the list by prefix: the sheet's subscription summary refetches with it.
      await refresh();
      successToast(paused === true ? t('pausedToast', { label: secret.label })
        : paused === false ? t('resumedToast', { label: secret.label })
          : limit ? t('usageLimitSetToast', { label: secret.label, percent: limit })
            : t('usageLimitClearedToast', { label: secret.label }));
    },
    onError: (error) => errorToast(error instanceof Error ? error.message : t('controlsError')),
  });
  const verificationLine = (secret: AccountSecretResource) => {
    const verification = secret.verification;
    // A Claude login Anthropic forbade (403 on a model call): the gateway skips it.
    if (claude && verification?.status === 'invalid') {
      return <span className="text-kortix-orange block text-xs font-normal break-words">{t('loginForbidden', { message: verification.message })}</span>;
    }
    if (oauth || !verification) return null;
    if (verification.status === 'verified') return <span className="text-muted-foreground block text-xs font-normal">{t('keyVerified', { provider: providerName })}</span>;
    if (verification.status === 'invalid') return <span className="text-destructive block text-xs font-normal break-words">{t('keyInvalid', { provider: providerName, message: verification.message })}</span>;
    return <span className="text-muted-foreground block text-xs font-normal break-words">{t('keyUnchecked', { message: verification.message })}</span>;
  };
  const remove = useMutation({
    mutationFn: (secretId: string) => deleteAccountSecretResource(accountId, secretId),
    onSuccess: async () => { await refresh(); setDeleting(null); successToast(t('deleted')); },
    onError: (error) => errorToast(error instanceof Error ? error.message : t('deleteError')),
  });
  const changeGrant = useMutation({
    mutationFn: async () => {
      if (!sharing) return;
      return setAccountSecretResourceAccess(accountId, sharing.secret_id, sharingMode, selectedMembers.memberIds);
    },
    onSuccess: () => { setSharing(null); successToast(t('saved')); },
    onSettled: async () => {
      const updated = await resources.refetch();
      setSharing((current) => current ? updated.data?.secrets.find((secret) => secret.secret_id === current.secret_id) ?? current : null);
      refreshProjectProviderState(queryClient, projectId);
      await queryClient.invalidateQueries({ queryKey: ['session-provider-secret-pools'] });
    },
  });
  const openCreate = () => {
    setCreateMode(canShare ? 'project' : 'private');
    setSelectedMembers(NO_MEMBERS);
    setLabel(defaultLabel());
    save.reset();
    authorization.reset();
    setCreating(true);
  };
  const accessLine = (secret: AccountSecretResource) => {
    const summary = accessSummary(secret, user?.id);
    if (summary.kind === 'project') return t('everyoneInProject');
    if (summary.kind === 'you') return t('onlyYou');
    if (summary.kind === 'owner') {
      const email = members.data?.find((member) => member.user_id === summary.ownerId)?.email;
      return email ? t('onlyOwner', { name: email }) : t('selectedMembersCount', { count: 1 });
    }
    return t('selectedMembersCount', { count: summary.count });
  };
  const busy = save.isPending || authorization.waiting;
  // Only a successful read can say "no accounts"; loading and errors say so themselves.
  const empty = Boolean(oauth) && resources.isSuccess && keys.length === 0;

  return (
    <section className="min-w-0 space-y-2" aria-label={oauth ? tAccount('chatGptAccounts', 'claudeAccounts') : t('providerKeysFor', { provider: providerName })}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs">
          {!resources.isSuccess ? null : empty ? tAccount('noChatGptAccounts', 'noClaudeAccounts')
            : oauth ? t('accountCount', { count: keys.length }) : t('keyCount', { count: keys.length })}
        </p>
        {canWrite && <Button size="sm" variant={empty ? 'default' : 'secondary'} onClick={openCreate}>
          {empty ? tAccount('connectChatGpt', 'connectClaude') : oauth ? t('addAccount') : t('addKey')}
        </Button>}
      </div>
      {resources.isLoading ? <div role="status" aria-label={t('loadingKeys')}><Loading /></div> : resources.isError ? (
        <ErrorState size="sm" title={t('loadError')} action={<Button size="sm" variant="secondary" disabled={resources.isFetching} onClick={() => void resources.refetch()}>{common('retry')}</Button>} />
      ) : keys.length ? (
        <ul className="space-y-1">{keys.map((secret) => {
          const canManage = canWrite && manageable(secret);
          const canReconnect = Boolean(oauth) && canWrite && secret.created_by === user?.id;
          const canChangeAccess = canManage && canShare;
          const stale = Boolean(oauth) && needsReconnection(secret);
          // A value Kortix cannot decrypt is lost (KRTX-1719): the gateway skips
          // it. A login is reconnected; a key is entered again.
          const undecryptable = secret.status === 'undecryptable';
          // A subscription login names its email and plan, and shows every plan
          // window under it; the sheet's summary sits above this list.
          const usageShown = Boolean(oauth) && isSubscriptionLogin(secret) && !undecryptable;
          // A login the provider forbids shows the reason, not its last usage: that usage is stale.
          const forbidden = claude && secret.verification?.status === 'invalid';
          return (
            <li key={secret.secret_id} className={usageShown ? 'border-border flex min-w-0 items-start gap-3 rounded-md border px-3 py-2' : 'border-border flex min-w-0 items-center gap-3 rounded-md border px-3 py-1.5'}>
              <span className="text-foreground min-w-0 flex-1 text-sm font-medium">
                <span className="block break-words">{secret.label}</span>
                {usageShown && oauth && <SubscriptionAccountLine accountId={accountId} projectId={oauth.projectId} secret={secret} />}
                <span className="text-muted-foreground block text-xs font-normal">{accessLine(secret)}</span>
                {secret.paused_at && (
                  <span className="text-muted-foreground flex items-center gap-1 text-xs font-normal" data-account-paused="">
                    <PauseCircleIcon className="size-3.5 shrink-0" aria-hidden />{t('pausedLine')}
                  </span>
                )}
                {verificationLine(secret)}
                {stale && (
                  <span className="text-muted-foreground block text-xs font-normal">{t('needsReconnection')}</span>
                )}
                {!(usageShown && secret.usage) && secret.cooldown_until && Date.parse(secret.cooldown_until) > resources.dataUpdatedAt && (
                  <span className="text-muted-foreground block text-xs font-normal">{t('coolingDown')}</span>
                )}
                {usageShown && !forbidden && oauth && <SubscriptionAccountUsage accountId={accountId} projectId={oauth.projectId} secret={secret} />}
              </span>
              {undecryptable && <UndecryptableValue hint={tUndecryptable(oauth ? 'loginHint' : 'keyHint')} />}
              {(stale || undecryptable) && canReconnect && (
                <Button size="sm" variant="secondary" aria-label={t('reconnectTitle', { label: secret.label })} onClick={() => openReconnect(secret)}>
                  {t('reconnectAccount')}
                </Button>
              )}
              {undecryptable && canManage && !oauth && (
                <Button size="sm" variant="secondary" onClick={() => { setValue(''); save.reset(); setRotating(secret); }}>
                  {tUndecryptable('reenterKey')}
                </Button>
              )}
              {secret.paused_at && canManage && (
                <Button size="sm" variant="secondary" disabled={control.isPending} onClick={() => control.mutate({ secret, paused: false })}>
                  {t('resume')}
                </Button>
              )}
              {(canManage || canReconnect) && <DropdownMenu>
                <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t('actionsFor', { label: secret.label })}><DotsThreeIcon className="size-4" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canReconnect && <DropdownMenuItem onSelect={() => openReconnect(secret)}>{t('reconnectAccount')}</DropdownMenuItem>}
                  {canChangeAccess && <DropdownMenuItem onSelect={() => { changeGrant.reset(); setSharingMode(secret.access_mode); setSelectedMembers({ memberIds: secret.granted_user_ids, groupIds: [], inviteEmails: [] }); setSharing(secret); }}>{t('manageAccess')}</DropdownMenuItem>}
                  {canManage && !oauth && secret.project_id && <DropdownMenuItem disabled={verify.isPending} onSelect={() => verify.mutate(secret.secret_id)}>{t('checkKey')}</DropdownMenuItem>}
                  {canManage && !oauth && <DropdownMenuItem onSelect={() => { setValue(''); save.reset(); setRotating(secret); }}>{t('rotateKey')}</DropdownMenuItem>}
                  {canManage && <DropdownMenuItem disabled={control.isPending} onSelect={() => control.mutate({ secret, paused: !secret.paused_at })}>
                    {secret.paused_at ? t('resume') : t('pause')}
                  </DropdownMenuItem>}
                  {canManage && usageShown && <DropdownMenuSub>
                    <DropdownMenuSubTrigger>{t('usageLimit')}</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <DropdownMenuRadioGroup value={String(secret.usage_limit_percent ?? 'none')}
                        onValueChange={(next) => control.mutate({ secret, limit: next === 'none' ? null : Number(next) })}>
                        <DropdownMenuRadioItem value="none" disabled={control.isPending}>{t('noUsageLimit')}</DropdownMenuRadioItem>
                        {USAGE_LIMITS.map((percent) => (
                          <DropdownMenuRadioItem key={percent} value={String(percent)} disabled={control.isPending}>{t('stopAtPercent', { percent })}</DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>}
                  {canManage && <DropdownMenuSeparator />}
                  {canManage && <DropdownMenuItem onSelect={() => setDeleting(secret)}>{oauth ? t('deleteAccount') : t('deleteKey')}</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>}
            </li>
          );
        })}</ul>
      ) : null}

      <Modal open={creating || rotating !== null} onOpenChange={(open) => { if (!open && !save.isPending && !authorization.finishing) closeCreate(); }}>
        <ModalContent className="lg:max-w-md">
          <ModalHeader><ModalTitle>{rotating ? t('rotateLabel', { label: rotating.label }) : `${oauth ? t('addAccount') : t('addKey')} · ${providerName}`}</ModalTitle>
            <ModalDescription>{rotating ? t('valueNeverShown') : oauth ? tAccount('oauthCreationDescription', 'claudeOauthCreationDescription') : t('creationDescription')}</ModalDescription></ModalHeader>
          <ModalBody className="max-h-[60vh] space-y-3 overflow-y-auto">
            {save.isError && <p role="alert" className="text-destructive text-sm">{save.error instanceof Error ? save.error.message : t('saveError')}</p>}
            {oauth && authorization.error && <p role="alert" className="text-destructive text-sm">{authorization.error}</p>}
            {!rotating && <>
              <Field><FieldLabel htmlFor={`provider-key-label-${providerId}`}>{t('label')}</FieldLabel><Input id={`provider-key-label-${providerId}`} value={label} disabled={busy} onChange={(event) => setLabel(event.target.value)} placeholder={oauth ? tAccount('accountLabelPlaceholder', 'claudeAccountLabelPlaceholder') : t('primaryKey')} maxLength={100} /></Field>
            </>}
            {oauth ? authorization.finishing ? <ChatGptSignInFinishing label={t('oauthFinishing')} />
              : (authorization.challenge || (claude && authorization.waiting)) && signInStep(authorization.challenge) :
              <Field><FieldLabel htmlFor={`provider-key-value-${providerId}`}>{t('apiKey')}</FieldLabel><Input id={`provider-key-value-${providerId}`} type="password" value={value} disabled={save.isPending} onChange={(event) => setValue(event.target.value)} autoComplete="off" /></Field>}
            {!rotating && !authorization.challenge && !authorization.finishing && !(claude && authorization.waiting) && <div className="space-y-2">
              <FieldLabel>{t('whoCanUse')}</FieldLabel>
              <RadioGroup value={createMode} onValueChange={(next) => setCreateMode(next as ConnectionAccessChoice)} className="space-y-2">
                <RadioGroupItem value="private" id={`create-${providerId}-private`} label={t('onlyYou')} description={t('onlyYouDescription')} size="lg" variant="outline" disabled={busy} />
                <RadioGroupItem value="project" id={`create-${providerId}-project`} label={t('everyoneInProject')} description={t('everyoneDescription')} size="lg" variant="outline" disabled={busy || !canShare} />
                <RadioGroupItem value="members" id={`create-${providerId}-members`} label={t('specificMembers')} description={t('specificDescription')} size="lg" variant="outline" disabled={busy || !canShare} />
              </RadioGroup>
              {!canShare && <p className="text-muted-foreground text-xs">{t('shareRequiresPermission')}</p>}
              {createMode === 'members' && <PrincipalPicker scope={{ kind: 'project', projectId }} selection="multi" kinds={['member']}
                value={selectedMembers} onChange={setSelectedMembers} disabled={busy} autoFocus={false} />}
            </div>}
          </ModalBody>
          <ModalFooter><Button variant="secondary" disabled={save.isPending || authorization.finishing} onClick={closeCreate}>{t('cancel')}</Button>
            {/* A Claude sign-in waits for the pasted code: the code step's own button finishes it, so no second "Waiting…" button. */}
            {!claudeAwaitingCode && <Button disabled={oauth ? authorization.waiting || !label.trim() : save.isPending || !value.trim() || (!rotating && !label.trim())}
              onClick={() => oauth ? void connectOAuth() : save.mutate()}>
              {oauth ? authorization.finishing ? t('saving') : authorization.waiting ? t('oauthWaiting') : authorization.error ? common('retry') : t('connectAccount') : save.isPending ? t('saving') : t('saveKey')}
            </Button>}</ModalFooter>
        </ModalContent>
      </Modal>

      {oauth && <Modal open={reconnecting !== null} onOpenChange={(open) => { if (!open && !authorization.finishing) closeReconnect(); }}>
        <ModalContent className="lg:max-w-md">
          <ModalHeader><ModalTitle>{t('reconnectTitle', { label: reconnectLabel })}</ModalTitle>
            <ModalDescription>{tAccount('reconnectDescription', 'claudeReconnectDescription')}</ModalDescription></ModalHeader>
          <ModalBody className="space-y-3">
            {authorization.error && <p role="alert" className="text-destructive text-sm">{authorization.error}</p>}
            {authorization.finishing
              ? <ChatGptSignInFinishing label={t('oauthFinishing')} />
              : authorization.challenge || (claude && authorization.waiting)
                ? signInStep(authorization.challenge)
                : authorization.waiting && <div role="status" aria-label={t('oauthWaiting')}><Loading /></div>}
          </ModalBody>
          <ModalFooter><Button variant="secondary" disabled={authorization.finishing} onClick={closeReconnect}>{t('cancel')}</Button>
            {!claudeAwaitingCode && <Button disabled={authorization.waiting || !reconnecting} onClick={() => { if (reconnecting) void reconnectOAuth(reconnecting); }}>
              {authorization.finishing ? t('saving') : authorization.waiting ? t('oauthWaiting') : authorization.error ? common('retry') : t('reconnectAccount')}
            </Button>}</ModalFooter>
        </ModalContent>
      </Modal>}

      <Modal open={sharing !== null} onOpenChange={(open) => { if (!open && !changeGrant.isPending) setSharing(null); }}>
        <ModalContent className="lg:max-w-md"><ModalHeader><ModalTitle>{t('accessTo', { label: sharing?.label ?? '' })}</ModalTitle>
          <ModalDescription>{t('accessDescription')}</ModalDescription></ModalHeader>
          <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
            {changeGrant.isError && <p role="alert" className="text-destructive text-sm">{t('accessError')}</p>}
            <RadioGroup value={sharingMode} onValueChange={(next) => setSharingMode(next as 'project' | 'members')} className="space-y-2">
              <RadioGroupItem value="project" id={`access-${providerId}-project`} label={t('everyoneInProject')} description={t('everyoneDescription')} size="lg" variant="outline" disabled={changeGrant.isPending} />
              <RadioGroupItem value="members" id={`access-${providerId}-members`} label={t('specificMembers')} description={t('specificDescription')} size="lg" variant="outline" disabled={changeGrant.isPending} />
            </RadioGroup>
            {sharingMode === 'members' && <Field className="gap-1.5"><PrincipalPicker scope={{ kind: 'project', projectId }} selection="multi" kinds={['member']}
              value={selectedMembers} onChange={setSelectedMembers} disabled={changeGrant.isPending} autoFocus={false} /></Field>}
          </ModalBody>
          <ModalFooter className="sm:justify-between">
            <Button size="sm" variant="outline-ghost" disabled={changeGrant.isPending} onClick={() => setSharing(null)}>{t('cancel')}</Button>
            <Button size="sm" disabled={changeGrant.isPending} onClick={() => changeGrant.mutate()}>{changeGrant.isPending ? t('saving') : t('done')}</Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
      <ConfirmDialog open={deleting !== null} onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={oauth ? tAccount('deleteAccountConfirmTitle', 'claudeDeleteAccountConfirmTitle') : t('deleteConfirmTitle')}
        description={deleting ? t(oauth ? 'deleteAccountConfirmDescription' : 'deleteConfirmDescription', { label: deleting.label }) : ''}
        confirmLabel={oauth ? t('deleteAccount') : t('deleteKey')} confirmVariant="destructive" isPending={remove.isPending}
        onConfirm={() => { if (deleting) remove.mutate(deleting.secret_id); }} />
    </section>
  );
}
