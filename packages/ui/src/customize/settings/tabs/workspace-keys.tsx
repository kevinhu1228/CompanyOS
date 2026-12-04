'use client';

/**
 * Workspace settings › API keys: ONE list of every key of the workspace, and
 * ONE create that asks who the key acts as (design.md §3.2 C4b).
 *
 *   - You: your role in this workspace; revoked when you leave.
 *   - An agent: a kortix.yaml agent's own identity, exactly its grant inside
 *     its role; audited as the agent; it survives its creator leaving.
 *   - A bot: a machine identity for CI or an integration, with its own roles.
 *
 * Every member sees and manages their own keys. Agent and bot keys need
 * `token.create` (`can_manage_principals` on the list). This replaced the two
 * lists "Your keys for this workspace" and "Service account tokens".
 */

import { useRef, useState, type ReactNode } from 'react';

import {
  createAccountToken,
  createWorkspaceKey,
  getPatPolicy,
  listPermissions,
  listWorkspaceKeys,
  revokeWorkspaceKey,
  type CreatedWorkspaceKey,
  type WorkspaceKey,
  type WorkspaceKeyList,
  type WorkspaceKeyPrincipal,
} from '@kortix/sdk';
import { PlusIcon, ProhibitIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { defaultKeyExpiryOption, keyExpiresAt, keyExpiryOptions } from '../../../access/iam/api-key-expiry';
import {
  NEW_BOT,
  actsAsInput,
  actsAsOptions,
  keyRowAction,
  keyStatus,
  sortKeys,
  type ActsAsDraft,
} from '../../../access/iam/workspace-key-acts-as';
import { CopyRow, type KebabItem } from '../../../access/access';
import { RowKebab } from '../../../access/access/access-row';
import { useLocale, useTranslations } from '../../../i18n';
import { MFA_REQUIRED_EVENT } from '../../../internal/auth/mfa-pending-action';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { ErrorState } from '../../../primitives/error-state';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertActions as BannerAlertActions} from '../../../primitives/alert';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import Loading from '../../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '../../../primitives/select';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import { PermissionPicker, localizedRelativeTime } from './tokens-tab';
import { cn } from '../../../internal/lib/utils';
import { SETTINGS_ROW_GROUP_CLASS } from '../../../primitives/settings-row';

const KEYS_QUERY = (workspaceId: string) => ['workspace-keys', workspaceId];

const STATUS_BADGE = { active: 'success', expired: 'update', revoked: 'muted' } as const;


type KeyAccess = 'full' | 'read' | 'custom';

/** Where a key minted as "You" works: every workspace of the person (a
 *  personal key, `project_id IS NULL` — the credential `kortix login` mints)
 *  or only the workspace this pane is open on. Agent and bot keys are always
 *  workspace-bound: they act as principals OF this workspace. */
type KeyReach = 'all' | 'workspace';

function isMfaRequired(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'account_mfa_required';
}

/** "You", "Agent · reporter" or "Bot · ci". */
function useActsAsLabel() {
  const t = useTranslations('workspaces.settings.keys');
  return (actsAs: WorkspaceKey['acts_as']) =>
    actsAs.type === 'me'
      ? t('rowYou')
      : actsAs.type === 'agent'
        ? t('rowAgent', { name: actsAs.name ?? '' })
        : t('rowBot', { name: actsAs.name ?? '' });
}

export function WorkspaceKeysSection({
  workspaceId,
  accountId,
  heading = true,
}: {
  workspaceId: string;
  accountId: string;
  /** False inside a pane that already shows the title: "New key" moves into the list's header row. */
  heading?: boolean;
}) {
  const t = useTranslations('workspaces.settings.keys');
  const tTokens = useTranslations('settings.tokens');
  const tWorkspaces = useTranslations('workspaces.settings');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const actsAsLabel = useActsAsLabel();
  const [createOpen, setCreateOpen] = useState(false);
  const [pending, setPending] = useState<{ key: WorkspaceKey; action: 'revoke' | 'delete' } | null>(null);
  const [mountAt] = useState(() => Date.now());

  const keysQuery = useQuery<WorkspaceKeyList>({
    queryKey: KEYS_QUERY(workspaceId),
    queryFn: () => listWorkspaceKeys(workspaceId),
    staleTime: 30_000,
  });
  const now = keysQuery.dataUpdatedAt || mountAt;
  const refresh = () => queryClient.invalidateQueries({ queryKey: KEYS_QUERY(workspaceId) });

  const revoke = useMutation({
    mutationFn: ({ key, action }: { key: WorkspaceKey; action: 'revoke' | 'delete' }) =>
      revokeWorkspaceKey(workspaceId, key.key_id, { deleteRevoked: action === 'delete' }),
    onSuccess: (_result, { action }) => {
      successToast(action === 'delete' ? tTokens('keyDeleted') : tTokens('keyRevoked'));
      refresh();
      setPending(null);
    },
    onError: (err: Error, { action }) => errorToast(err.message || (action === 'delete' ? tTokens('deleteFailed') : tTokens('revokeFailed'))),
  });

  const list = keysQuery.data;
  const keys = sortKeys(list?.keys ?? [], now);
  const accessLabel = (key: WorkspaceKey) =>
    key.scope === 'read'
      ? tWorkspaces('keyAccessRead')
      : key.scope === 'custom'
        ? tWorkspaces('keyAccessCustomCount', { count: key.workspace_permissions?.length ?? 0 })
        : tWorkspaces('keyAccessFull');
  const relative = (iso: string) => localizedRelativeTime(iso, locale, now);

  const newKeyButton = (variant: 'secondary' | 'outline' | 'ghost') => (
    <Button size="sm" variant={variant} className="gap-1.5" onClick={() => setCreateOpen(true)}>
      <PlusIcon className="size-3.5 shrink-0" />
      {t('newKey')}
    </Button>
  );

  let body: ReactNode;
  if (keysQuery.isLoading) {
    body = (
      <Skeleton className="h-14 rounded-lg sm:-mx-4" />
    );
  } else if (keysQuery.isError) {
    body = isMfaRequired(keysQuery.error) ? (
      <BannerAlert variant="warning" ><BannerAlertTitle>{tTokens('confirmIdentity')}</BannerAlertTitle><BannerAlertDescription>
        {tTokens('mfaDescription')}
      </BannerAlertDescription><BannerAlertActions>{<Button variant="outline" size="sm" onClick={() => window.dispatchEvent(new CustomEvent(MFA_REQUIRED_EVENT))}>
            {tTokens('verify')}
          </Button>}</BannerAlertActions></BannerAlert>
    ) : (
      <ErrorState
        size="sm"
        title={tTokens('loadFailed')}
        description={keysQuery.error instanceof Error ? keysQuery.error.message : undefined}
        action={
          <Button variant="outline" size="sm" onClick={() => keysQuery.refetch()}>
            {tTokens('retry')}
          </Button>
        }
      />
    );
  } else if (keys.length === 0) {
    // One quiet line in the card a filled list draws; New key stays in the
    // section header above it, so the first key adds a row, not a new layout.
    body = (
      <p className={cn(SETTINGS_ROW_GROUP_CLASS, 'text-muted-foreground flex min-h-14 items-center px-4 py-3 text-sm text-pretty')}>
        {t('emptyDescription')}
      </p>
    );
  } else {
    body = (
      // One card of rows, the same card every settings section uses. The
      // count and New key sit above it, in the section header.
      // The General settings card: rows on the page's text edge (keyline),
      // hairlines inset to that edge.
      <ul className={SETTINGS_ROW_GROUP_CLASS} aria-label={t('title')}>
          {keys.map((key) => {
            const status = keyStatus(key, now);
            const action = keyRowAction(key, list?.can_manage_principals === true, now);
            const kebab: KebabItem[] = action
              ? [
                  {
                    label: action === 'revoke' ? tTokens('revokeKey') : tTokens('deleteKey'),
                    icon: action === 'revoke' ? <ProhibitIcon className="size-3.5 shrink-0" /> : <TrashIcon className="size-3.5 shrink-0" />,
                    variant: 'destructive',
                    onSelect: () => setPending({ key, action }),
                  },
                ]
              : [];
            // Second line: what the key can do and how long it lives. The
            // status badge already says "Revoked", so the line never repeats it.
            const meta = [
              accessLabel(key),
              status === 'revoked'
                ? null
                : key.expires_at
                  ? status === 'expired'
                    ? tTokens('expiredAt', { time: relative(key.expires_at) })
                    : tTokens('expiresAt', { time: relative(key.expires_at) })
                  : tTokens('neverExpires'),
              // Who made it matters only when the key does not act as you.
              key.acts_as.type !== 'me' && key.created_by_email
                ? t('createdBy', { email: key.created_by_email })
                : null,
            ].filter(Boolean);
            const lastUsed = key.last_used_at
              ? tTokens('lastUsed', { time: relative(key.last_used_at) })
              : tTokens('neverUsed');
            return (
              <li key={key.key_id} className="flex min-h-16 items-center gap-4 px-4 py-3" data-acts-as={key.acts_as.type}>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="text-foreground truncate text-sm font-medium" title={key.public_key}>
                      {key.name}
                    </span>
                    <span className="text-muted-foreground shrink-0 text-xs">{actsAsLabel(key.acts_as)}</span>
                    {status !== 'active' ? (
                      <Badge variant={STATUS_BADGE[status]} size="sm">
                        {tTokens(`status.${status}`)}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="text-muted-foreground mt-0.5 block truncate text-xs">
                    {meta.join(' · ')}
                  </span>
                </span>
                <span className="text-muted-foreground hidden shrink-0 text-xs tabular-nums sm:block">
                  {lastUsed}
                </span>
                {kebab.length > 0 ? <RowKebab items={kebab} label={tTokens('actionsFor', { name: key.name })} /> : null}
              </li>
            );
          })}
      </ul>
    );
  }

  return (
    <section className="mx-auto w-full max-w-2xl space-y-3">
      {heading ? (
        <SettingsSubsectionHeader title={t('title')} description={t('description')} action={newKeyButton('secondary')} />
      ) : (
        <SettingsSubsectionHeader title={t('count', { count: keys.length })} action={newKeyButton('secondary')} />
      )}
      {body}
      <CreateWorkspaceKeyDialog
        workspaceId={workspaceId}
        accountId={accountId}
        list={list ?? null}
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={refresh}
      />
      <ConfirmDialog
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={pending?.action === 'delete' ? tTokens('deleteTitle') : tTokens('revokeTitle')}
        description={
          pending
            ? pending.action === 'delete'
              ? tTokens('deleteDescription', { name: pending.key.name })
              : tTokens('revokeDescription', { name: pending.key.name })
            : ''
        }
        confirmLabel={pending?.action === 'delete' ? tTokens('deleteKey') : tTokens('revoke')}
        confirmVariant="destructive"
        isPending={revoke.isPending}
        onConfirm={() => {
          if (pending) revoke.mutate(pending);
        }}
      />
    </section>
  );
}

/** Create, then show the secret once, in one modal (a one-time secret is never lost to a reopen). */
function CreateWorkspaceKeyDialog({
  workspaceId,
  accountId,
  list,
  open,
  onOpenChange,
  onCreated,
}: {
  workspaceId: string;
  accountId: string;
  list: WorkspaceKeyList | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const t = useTranslations('workspaces.settings.keys');
  const tTokens = useTranslations('settings.tokens');
  const tWorkspaces = useTranslations('workspaces.settings');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const common = useTranslations('common');
  const actsAsLabel = useActsAsLabel();
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<ActsAsDraft>({ actsAs: 'me', agent: '', bot: '', newBotName: '' });
  // Least privilege by default: a key made on a workspace's page works in
  // that workspace and lists on that page. "All my workspaces" (a personal
  // key, listed under Preferences → Personal keys) is an explicit choice.
  const [worksIn, setWorksIn] = useState<KeyReach>('workspace');
  const [access, setAccess] = useState<KeyAccess>('full');
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [expiry, setExpiry] = useState('');
  const [created, setCreated] = useState<{ name: string; secret: string; personal: boolean; actsAsLabel: string } | null>(null);
  const submitInFlight = useRef(false);

  const options = actsAsOptions(list);
  const blockLabel = (block: ReturnType<typeof actsAsOptions>[number]['block']) =>
    block === 'needs_permission' ? t('needsPermission') : block === 'no_agents' ? t('noAgents') : null;

  const permissionsQuery = useQuery({
    queryKey: ['iam-permissions', workspaceId],
    queryFn: () => listPermissions(workspaceId),
    enabled: open && access === 'custom',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const policyQuery = useQuery({
    queryKey: ['iam-pat-policy', accountId],
    queryFn: () => getPatPolicy(accountId),
    staleTime: 30_000,
    enabled: open,
    retry: false,
  });
  const policy = policyQuery.data ?? null;
  const expiryChoices = keyExpiryOptions(policy, tI18nComplete).map((choice) => ({
    ...choice,
    label: Number.isNaN(Number(choice.value))
      ? tTokens('expiryNever')
      : Number(choice.value) === 365
        ? tTokens('expiryOneYear')
        : tTokens('expiryDays', { count: Number(choice.value) }),
  }));
  const selectedExpiry = expiryChoices.some((o) => o.value === expiry) ? expiry : defaultKeyExpiryOption(policy, tI18nComplete);

  const principal = actsAsInput(draft);
  // "All my workspaces" with "You" mints a personal key: the Access select is
  // hidden there and its state is dead, so a leftover Custom (zero picks) must
  // not hold the gate. Only the workspace path reads access/picked.
  const personal = draft.actsAs === 'me' && worksIn === 'all';
  const ready = !!name.trim() && !!principal && !(!personal && access === 'custom' && picked.size === 0);
  const pickedBot = draft.actsAs === 'bot' && draft.bot && draft.bot !== NEW_BOT ? list?.bots.find((b) => b.bot_id === draft.bot) : undefined;

  const mutation = useMutation({
    mutationFn: async () => {
      // "All my workspaces" mints a PERSONAL key (`project_id IS NULL`): it
      // acts as the person in every workspace of theirs, exactly what a CLI
      // login pastes into `kortix login --token`. The API refuses scopes on a
      // personal key (a scope is a workspace concept), so it always carries
      // the person's full role — the Access select below is the workspace
      // path's alone. A personal key lists under Preferences → Personal keys,
      // not in this workspace's list.
      if (personal) {
        const token = await createAccountToken({
          name: name.trim(),
          accountId,
          expiresAt: keyExpiresAt(selectedExpiry),
        });
        return { name: token.name, secret: token.secret_key, personal: true, actsAsLabel: actsAsLabel({ type: 'me', name: null, service_account_id: null }) };
      }
      const key = await createWorkspaceKey(workspaceId, {
        name: name.trim(),
        actsAs: principal!,
        scopes: access === 'custom' ? [...picked] : access,
        expiresAt: keyExpiresAt(selectedExpiry),
      });
      // The server's row resolves the principal's name; the draft resolves it here.
      const actsAsLabelOf =
        draft.actsAs === 'me'
          ? actsAsLabel({ type: 'me', name: null, service_account_id: null })
          : draft.actsAs === 'agent'
            ? actsAsLabel({ type: 'agent', name: draft.agent, service_account_id: null })
            : actsAsLabel({ type: 'bot', name: pickedBot?.name ?? draft.newBotName, service_account_id: null });
      return { name: key.name, secret: key.secret_key, personal: false, actsAsLabel: actsAsLabelOf };
    },
    onSuccess: (key) => {
      onCreated();
      setCreated(key);
    },
    onError: (err: Error) => errorToast(err.message || tTokens('createFailed')),
    onSettled: () => {
      submitInFlight.current = false;
    },
  });

  function close() {
    onOpenChange(false);
    setTimeout(() => {
      setName('');
      setDraft({ actsAs: 'me', agent: '', bot: '', newBotName: '' });
      setWorksIn('workspace');
      setAccess('full');
      setPicked(new Set());
      setExpiry('');
      setCreated(null);
    }, 200);
  }

  const hint =
    draft.actsAs === 'me' ? t('actsAsMeHint') : draft.actsAs === 'agent' ? t('actsAsAgentHint') : t('actsAsBotHint');

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return;
        if (!next) close();
        else onOpenChange(true);
      }}
    >
      <ModalContent className="lg:max-w-lg" closeLabel={common('close')}>
        {created ? (
          <>
            <ModalHeader>
              <ModalTitle>{tTokens('copyNow')}</ModalTitle>
              <ModalDescription>
                {created.personal
                  ? t('createdPersonalDescription', { name: created.name })
                  : t('createdDescription', { name: created.name, actsAs: created.actsAsLabel })}
              </ModalDescription>
            </ModalHeader>
            <ModalBody>
              <CopyRow value={created.secret} successMessage={tTokens('keyCopied')} />
            </ModalBody>
            <ModalFooter>
              <Button type="button" size="sm" onClick={close}>
                {tTokens('done')}
              </Button>
            </ModalFooter>
          </>
        ) : (
          <>
            <ModalHeader>
              <ModalTitle>{t('newKey')}</ModalTitle>
              <ModalDescription>{t('description')}</ModalDescription>
            </ModalHeader>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!ready || mutation.isPending || submitInFlight.current) return;
                submitInFlight.current = true;
                mutation.mutate();
              }}
            >
              <ModalBody className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="workspace-key-name">{tTokens('name')}</Label>
                  <Input
                    id="workspace-key-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={tTokens('namePlaceholder')}
                    disabled={mutation.isPending}
                    maxLength={128}
                    autoFocus
                    variant="popover"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="workspace-key-acts-as">{t('actsAs')}</Label>
                  <Select
                    value={draft.actsAs}
                    onValueChange={(value) => setDraft((d) => ({ ...d, actsAs: value as WorkspaceKeyPrincipal }))}
                    disabled={mutation.isPending}
                  >
                    <SelectTrigger id="workspace-key-acts-as" size="md" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((option) => (
                        <SelectItem
                          key={option.value}
                          value={option.value}
                          disabled={option.block !== null}
                          description={blockLabel(option.block) ?? undefined}
                        >
                          {option.value === 'me' ? t('actsAsMe') : option.value === 'agent' ? t('actsAsAgent') : t('actsAsBot')}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-muted-foreground text-xs">{hint}</p>
                </div>

                {draft.actsAs === 'agent' ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="workspace-key-agent">{t('agent')}</Label>
                    <Select value={draft.agent} onValueChange={(agent) => setDraft((d) => ({ ...d, agent }))} disabled={mutation.isPending}>
                      <SelectTrigger id="workspace-key-agent" size="md" className="w-full">
                        <SelectValue placeholder={t('agentPlaceholder')} />
                      </SelectTrigger>
                      <SelectContent>
                        {(list?.agents ?? []).map((agent) => (
                          <SelectItem key={agent.name} value={agent.name}>
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}

                {draft.actsAs === 'bot' ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="workspace-key-bot">{t('bot')}</Label>
                    <Select value={draft.bot} onValueChange={(bot) => setDraft((d) => ({ ...d, bot }))} disabled={mutation.isPending}>
                      <SelectTrigger id="workspace-key-bot" size="md" className="w-full">
                        <SelectValue placeholder={t('botPlaceholder')} />
                      </SelectTrigger>
                      <SelectContent>
                        {(list?.bots ?? []).map((bot) => (
                          <SelectItem key={bot.bot_id} value={bot.bot_id}>
                            {bot.name}
                          </SelectItem>
                        ))}
                        {(list?.bots.length ?? 0) > 0 ? <SelectSeparator /> : null}
                        <SelectItem value={NEW_BOT}>{t('newBot')}</SelectItem>
                      </SelectContent>
                    </Select>
                    {draft.bot === NEW_BOT ? (
                      <>
                        <Input
                          aria-label={t('newBotName')}
                          value={draft.newBotName}
                          onChange={(event) => setDraft((d) => ({ ...d, newBotName: event.target.value }))}
                          placeholder={t('newBotNamePlaceholder')}
                          maxLength={128}
                          disabled={mutation.isPending}
                          variant="popover"
                        />
                        <p className="text-muted-foreground text-xs">{t('newBotHint')}</p>
                      </>
                    ) : pickedBot && !pickedBot.has_role ? (
                      <p className="text-muted-foreground text-xs">{t('botNoRole')}</p>
                    ) : null}
                  </div>
                ) : null}

                {draft.actsAs === 'me' ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="workspace-key-works-in">{t('worksIn')}</Label>
                    <Select
                      value={worksIn}
                      onValueChange={(value) => {
                        const next = value as KeyReach;
                        setWorksIn(next);
                        // The Access narrowing is the workspace path's alone;
                        // moving to the personal path must not strand a hidden
                        // "custom (0 picked)" behind a disabled Create.
                        if (next === 'all') {
                          setAccess('full');
                          setPicked(new Set());
                        }
                      }}
                      disabled={mutation.isPending}
                    >
                      <SelectTrigger id="workspace-key-works-in" size="md" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="workspace">{t('worksInWorkspace')}</SelectItem>
                        <SelectItem value="all">{t('worksInAll')}</SelectItem>
                      </SelectContent>
                    </Select>
                    {personal ? (
                      <p className="text-muted-foreground text-xs">{t('worksInAllHint')}</p>
                    ) : null}
                  </div>
                ) : null}

                {personal ? null : (
                <div className="space-y-1.5">
                  <Label htmlFor="workspace-key-access">{tWorkspaces('keyAccess')}</Label>
                  <Select value={access} onValueChange={(value) => setAccess(value as KeyAccess)} disabled={mutation.isPending}>
                    <SelectTrigger id="workspace-key-access" size="md" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="full">{tWorkspaces('keyAccessFull')}</SelectItem>
                      <SelectItem value="read">{tWorkspaces('keyAccessRead')}</SelectItem>
                      <SelectItem value="custom">{tWorkspaces('keyAccessCustom')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-muted-foreground text-xs">
                    {access === 'read' ? tWorkspaces('keyAccessReadHint') : access === 'custom' ? t('accessCustomHint') : t('accessFullHint')}
                  </p>
                  {access === 'custom' ? (
                    <PermissionPicker
                      query={permissionsQuery}
                      picked={picked}
                      onToggle={(action, on) =>
                        setPicked((prev) => {
                          const next = new Set(prev);
                          if (on) next.add(action);
                          else next.delete(action);
                          return next;
                        })
                      }
                      disabled={mutation.isPending}
                    />
                  ) : null}
                </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="workspace-key-expiry">{tTokens('expires')}</Label>
                  <Select value={selectedExpiry} onValueChange={setExpiry} disabled={mutation.isPending}>
                    <SelectTrigger id="workspace-key-expiry" size="md" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {expiryChoices.map((choice) => (
                        <SelectItem key={choice.value} value={choice.value}>
                          {choice.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {policy?.require_expiry ? <p className="text-muted-foreground text-xs">{tTokens('expiryRequired')}</p> : null}
                </div>
              </ModalBody>
              <ModalFooter className="sm:justify-between">
                <Button type="button" variant="outline-ghost" size="sm" onClick={close} disabled={mutation.isPending}>
                  {tTokens('cancel')}
                </Button>
                <Button type="submit" size="sm" disabled={!ready || mutation.isPending} className="gap-1.5">
                  {mutation.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
                  {tTokens('createKey')}
                </Button>
              </ModalFooter>
            </form>
          </>
        )}
      </ModalContent>
    </Modal>
  );
}
