'use client';

import { ApiError, type ProjectSpace } from '@kortix/sdk';
import {
  useCreateProjectSpace,
  useFeatureFlag,
  usePrivateChannelsAvailable,
  useProjectConfig,
  useProjectSpaceMembers,
  useProjectSpaces,
  useWorkspaceAgentDirectory,
} from '@kortix/sdk/react';
import { spaceSlug } from '@kortix/shared';
import { ChatCircleIcon, LinkSimpleIcon } from '@phosphor-icons/react';
import { useCopy } from '../../internal/hooks/use-copy';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { ProviderLogo } from '../../internal/lib/provider-branding';
import { createContext, type ReactNode, useContext, useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { AgentMark } from '../../internal/components/agent-mark';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import { Label } from '../../primitives/label';
import { errorToast } from '../../primitives/toast';
import { UserAvatar } from '../../primitives/user-avatar';
import { UiLink as Link, useUiRouter, useUiViewer, useUiViewerId } from '../../providers/ui-provider';
import { SpaceAvatar } from './space-avatar';
import { viewerFirstName } from './space-identity';
import { agentLabel } from './space-timeline';

/** Someone in a space: a person (by user id when known) or an agent (by name). */
export type Principal =
  | { kind: 'agent'; name: string }
  | { kind: 'person'; userId: string | null; name: string; email?: string | null; avatarUrl?: string | null };

/** `?profile=` value of a principal, and back. */
export function profileParam(principal: Principal): string | null {
  if (principal.kind === 'agent') return `agent:${principal.name}`;
  return principal.userId ? `person:${principal.userId}` : null;
}
export function parseProfileParam(value: string | null): Principal | null {
  if (!value) return null;
  const [kind, ...rest] = value.split(':');
  const id = rest.join(':');
  if (!id) return null;
  if (kind === 'agent') return { kind: 'agent', name: id };
  if (kind === 'person') return { kind: 'person', userId: id, name: '' };
  return null;
}

/**
 * Opens the Profile panel on the right of the space. Null outside a space
 * view: a card then shows no "View profile".
 */
export const ProfileContext = createContext<((principal: Principal) => void) | null>(null);

/** The project's people with their name, face, email and account role. Every source is a read the UI already makes. */
function usePeopleDirectory(projectId: string) {
  const spaces = useProjectSpaces(projectId);
  const general = spaces.data?.find((space) => space.is_default)?.space_id;
  const members = useProjectSpaceMembers(projectId, general);
  const accountMembers = useAccountMembers(useBillingAccountId());
  return useMemo(() => {
    const byId = new Map<string, { name: string; avatarUrl: string | null; email: string | null; role: string | null }>();
    for (const member of members.data?.members ?? []) {
      byId.set(member.user_id, { name: member.name, avatarUrl: member.avatar_url, email: null, role: null });
    }
    for (const member of accountMembers.data ?? []) {
      const row = byId.get(member.user_id);
      if (row) byId.set(member.user_id, { ...row, email: member.email, role: member.account_role });
    }
    return byId;
  }, [members.data, accountMembers.data]);
}

/** The project's people by user id: their display name, for "who reacted" and "who answered". */
export function useMemberNames(projectId: string): Map<string, string> {
  const directory = usePeopleDirectory(projectId);
  return useMemo(() => new Map([...directory].map(([id, row]) => [id, row.name])), [directory]);
}

/** A project member's user id by their display name: a mention stored before mentions carried ids. */
export function useMemberIdByName(projectId: string, name: string | null): string | null {
  const spaces = useProjectSpaces(projectId);
  const general = spaces.data?.find((space) => space.is_default)?.space_id;
  const members = useProjectSpaceMembers(projectId, name ? general : null);
  if (!name) return null;
  const hits = (members.data?.members ?? []).filter((member) => member.name === name);
  // Two people with one name: no guess.
  return hits.length === 1 ? hits[0]!.user_id : null;
}

/** A person with every field the directory knows filled in. */
function usePerson(projectId: string, principal: Extract<Principal, { kind: 'person' }>) {
  const directory = usePeopleDirectory(projectId);
  const viewerId = useUiViewerId();
  const row = principal.userId ? directory.get(principal.userId) : undefined;
  return {
    name: row?.name || principal.name,
    avatarUrl: row?.avatarUrl ?? principal.avatarUrl ?? null,
    email: row?.email ?? principal.email ?? null,
    role: row?.role ?? null,
    isViewer: !!viewerId && principal.userId === viewerId,
  };
}

/**
 * "Message" a person: a private space with them, named after both people.
 * Its slug already taken (sent before): that space opens. Null where private
 * spaces are off, for the viewer themself, or for a person with no user id.
 */
function useMessagePerson(projectId: string, personId: string | null, personName: string): (() => void) | null {
  const t = useTranslations('spaces.profile');
  const viewerId = useUiViewerId();
  const router = useUiRouter();
  const create = useCreateProjectSpace(projectId);
  const privateOn = usePrivateChannelsAvailable(projectId).data === true;
  const viewer = useUiViewer();
  const me = viewerFirstName(viewer?.metadata) ?? viewer?.email?.split('@')[0] ?? '';
  if (!privateOn || !personId || personId === viewerId) return null;
  return () => {
    const first = personName.split(/\s+/)[0] ?? personName;
    const name = t('dmSpaceName', { a: me, b: first });
    const open = (slug: string) => router.push(uiRoutes().channel(projectId, slug));
    create.mutate(
      { name, visibility: 'private', member_ids: [personId] },
      {
        onSuccess: (space) => open(space.slug ?? spaceSlug(name)),
        onError: (err) =>
          err instanceof ApiError && err.status === 409 && err.code === 'slug_taken' ? open(spaceSlug(name)) : errorToast(t('messageFailed')),
      },
    );
  };
}

/** The role line: a person's account role, or "Agent". */
function useRoleLabel(role: string | null): string | null {
  const t = useTranslations('projectSelector.role');
  return role === 'owner' || role === 'admin' || role === 'member' ? t(role) : null;
}

/**
 * Wraps an avatar or a name: hovering or focusing it shows the person's or
 * agent's card; clicking opens their Profile panel (when the view has one).
 * The trigger is a button, so keyboard focus opens the card too.
 */
export function PrincipalHover({
  projectId,
  principal,
  children,
  className,
  focusable = true,
  onOpened,
}: {
  projectId: string;
  principal: Principal;
  children: ReactNode;
  className?: string;
  /** False for an avatar beside its name: the name is the one keyboard stop. */
  focusable?: boolean;
  /** After the click opened the Profile: the popover the row sits in closes. */
  onOpened?: () => void;
}) {
  const openProfile = useContext(ProfileContext);
  const t = useTranslations('spaces.profile');
  const canOpen = !!openProfile && !!profileParam(principal);
  return (
    <HoverCard openDelay={400} closeDelay={120}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          tabIndex={focusable ? undefined : -1}
          aria-label={t('viewProfile', { name: principal.kind === 'agent' ? agentLabel(principal.name) : principal.name })}
          onClick={
            canOpen
              ? () => {
                  openProfile!(principal);
                  onOpened?.();
                }
              : undefined
          }
          className={cn(
            'focus-visible:ring-ring inline-flex max-w-full min-w-0 items-center rounded-sm text-left outline-none focus-visible:ring-2',
            canOpen ? 'cursor-pointer' : 'cursor-default',
            className,
          )}
        >
          {children}
        </button>
      </HoverCardTrigger>
      {/* `overflow-hidden`: the role banner is the card's first row, so the card's rounded top clips it. */}
      <HoverCardContent align="start" side="top" animated={false} collisionPadding={8} className="w-72 overflow-hidden p-0">
        <PrincipalSummary projectId={projectId} principal={principal} onOpenProfile={canOpen ? () => openProfile!(principal) : undefined} />
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * THE row of a person or an agent in a list (the header's members card, the
 * Details panel): a real button, a hover fill, the card on hover or focus,
 * the Profile on click (Enter too), and `onOpened` to close the popover it
 * sits in. Every list of principals in Spaces renders through it.
 */
export function PrincipalRow({
  projectId,
  principal,
  avatar,
  name,
  secondary,
  tag,
  actions,
  onOpened,
}: {
  projectId: string;
  principal: Principal;
  /** One 28px slot, so every name starts on one edge. */
  avatar: ReactNode;
  name: string;
  /** A quiet second line ("2 threads"). */
  secondary?: string | null;
  /** A muted tag at the row's end ("You", "Default"). */
  tag?: string | null;
  /** The row's own menu at its end, beside the card trigger (a button never nests in one). */
  actions?: ReactNode;
  onOpened?: () => void;
}) {
  return (
    <li className={actions ? 'hover:bg-hover flex items-center rounded-md pr-1' : undefined}>
      <PrincipalHover
        projectId={projectId}
        principal={principal}
        onOpened={onOpened}
        className={cn(
          'flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1',
          actions ? 'flex-1' : 'hover:bg-hover',
        )}
      >
        <span className="flex size-7 shrink-0 items-center justify-center">{avatar}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm leading-tight">{name}</span>
          {secondary ? <span className="text-muted-foreground truncate text-xs leading-tight tabular-nums">{secondary}</span> : null}
        </span>
        {tag ? <span className="text-muted-foreground shrink-0 text-xs">{tag}</span> : null}
      </PrincipalHover>
      {actions}
    </li>
  );
}

/** The card: avatar, name ("(you)"), role and description, then one or two actions. */
function PrincipalSummary({ projectId, principal, onOpenProfile }: { projectId: string; principal: Principal; onOpenProfile?: () => void }) {
  return principal.kind === 'agent' ? (
    <AgentSummary projectId={projectId} name={principal.name} onOpenProfile={onOpenProfile} />
  ) : (
    <PersonSummary projectId={projectId} principal={principal} onOpenProfile={onOpenProfile} />
  );
}

function AgentSummary({ projectId, name, onOpenProfile }: { projectId: string; name: string; onOpenProfile?: () => void }) {
  const t = useTranslations('spaces.profile');
  const config = useProjectConfig(projectId);
  const agent = config?.agents.find((item) => item.name === name);
  const router = useUiRouter();
  const { copied, copy } = useCopy({ toast: false });
  // The agent's directory entry (`channels`): its model and whether it answers.
  const agentsOn = useFeatureFlag(projectId, 'channels').enabled;
  const entry = useWorkspaceAgentDirectory(projectId, { enabled: agentsOn }).data?.find((item) => item.name === name) ?? null;
  const model = entry?.model ?? agent?.model ?? null;
  const [provider, ...modelRest] = model ? model.split('/') : [];
  const modelName = modelRest.join('/') || model;
  const connectors = agent?.scope?.connectors;
  const apps =
    connectors === 'all' || connectors === undefined
      ? t('connectorsAll')
      : connectors.length === 0
        ? t('connectorsNone')
        : connectors.join(', ');
  const paused = entry?.status === 'paused';
  const off = entry?.status === 'off';
  const role = [t('agent'), entry?.is_default || config?.default_agent === name ? t('default') : null, paused ? t('paused') : off ? t('off') : null]
    .filter(Boolean)
    .join(' · ');
  const chatHref = uiRoutes().dm(projectId, name);
  const linkLabel = copied ? t('linkCopied') : t('copyLink');
  return (
    <div className="space-y-3 p-4">
      <div className="flex items-start gap-3">
        <span className="relative shrink-0">
          <AgentMark slug={name} size={28} tile={40} className="rounded-md" />
          {/* Only a real state earns a dot: a paused or switched-off agent. */}
          {paused || off ? (
            <span
              aria-hidden
              className={cn('ring-popover absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2', paused ? 'bg-kortix-orange' : 'bg-muted-foreground')}
            />
          ) : null}
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {onOpenProfile ? (
              <button type="button" onClick={onOpenProfile} className="truncate text-sm font-semibold hover:underline focus-visible:underline focus-visible:outline-none">
                {agentLabel(name)}
              </button>
            ) : (
              <p className="truncate text-sm font-semibold">{agentLabel(name)}</p>
            )}
            {model ? (
              <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
                <span aria-hidden>·</span>
                {provider && modelRest.length ? <ProviderLogo providerID={provider} size="xs" className="shrink-0" /> : null}
                <span className="truncate">{modelName}</span>
              </span>
            ) : null}
          </div>
          <p className="text-muted-foreground text-xs">{role}</p>
        </div>
      </div>
      {agent?.description ? <p className="text-foreground line-clamp-3 text-sm text-pretty">{agent.description}</p> : null}
      <p className="text-muted-foreground truncate text-xs">
        <span className="text-foreground">{t('connectors')}</span> {apps}
      </p>
      <div className="flex gap-2">
        {chatHref ? (
          <Button variant="outline" size="sm" className="min-w-0 flex-1 gap-1.5" onClick={() => router.push(chatHref)}>
            <ChatCircleIcon className="size-3.5 shrink-0" />
            {t('message')}
          </Button>
        ) : null}
        {chatHref ? (
          <Hint label={linkLabel} side="top">
            <Button
              variant="outline"
              size="icon-base"
              aria-label={linkLabel}
              onClick={() => void copy(new URL(chatHref, window.location.origin).toString())}
            >
              {copied ? <SolidCheckIcon className="size-3.5" /> : <LinkSimpleIcon className="size-3.5" />}
            </Button>
          </Hint>
        ) : null}
      </div>
    </div>
  );
}

function PersonSummary({
  projectId,
  principal,
  onOpenProfile,
}: {
  projectId: string;
  principal: Extract<Principal, { kind: 'person' }>;
  onOpenProfile?: () => void;
}) {
  const t = useTranslations('spaces.profile');
  const person = usePerson(projectId, principal);
  const message = useMessagePerson(projectId, principal.userId, person.name);
  const roleTitle =
    person.role === 'owner' ? t('roleOwner') : person.role === 'admin' ? t('roleAdmin') : person.role === 'member' ? t('roleMember') : null;
  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center gap-3">
        <UserAvatar email={person.email ?? ''} name={person.name} avatarUrl={person.avatarUrl} colorKey={principal.userId} size="lg" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="flex min-w-0 items-baseline gap-1.5 text-sm font-medium">
            <span className="truncate">{person.name}</span>
            {person.isViewer ? <span className="text-muted-foreground shrink-0 text-xs font-normal">{t('you')}</span> : null}
          </p>
          {/* Their place in the workspace, then how to reach them: quiet lines under the name, no band of its own. */}
          {roleTitle ? <p className="text-muted-foreground truncate text-xs">{roleTitle}</p> : null}
          {person.email ? <p className="text-muted-foreground truncate text-xs">{person.email}</p> : null}
        </div>
      </div>
        {message || onOpenProfile ? (
          <div className="flex gap-2">
            {message ? (
              <Button variant="outline" size="sm" className="flex-1 gap-1.5" onClick={message}>
                <ChatCircleIcon className="size-3.5 shrink-0" />
                {t('message')}
              </Button>
            ) : null}
            {onOpenProfile ? (
              <Button variant={message ? 'ghost' : 'outline'} size="sm" className="flex-1" onClick={onOpenProfile}>
                {t('viewProfileShort')}
              </Button>
            ) : null}
          </div>
        ) : null}
    </div>
  );
}

/**
 * The Profile panel, in the right slot of a space (where a thread or the
 * Details open). A person: their face, name, role, email, the spaces both of
 * you are in, and "Message". An agent: its mark, description, model, the
 * spaces it is in (its default marked), its connector reach, and "Add to
 * <this space>". Read-only besides those actions. Agents are members of
 * spaces, never a space of their own.
 */
export function ProfilePanel({ projectId, principal, onClose }: { projectId: string; principal: Principal; onClose: () => void }) {
  const t = useTranslations('spaces.profile');
  return (
    <aside aria-label={t('heading')} className="bg-background flex min-h-0 w-full flex-1 flex-col">
      <div className="kx-titlebar-row relative flex shrink-0 items-center gap-2 px-2">
        <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center px-3">
          <h2 className="text-sm font-medium">{t('heading')}</h2>
        </div>
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon-base" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {principal.kind === 'agent' ? (
          <AgentProfile projectId={projectId} name={principal.name} />
        ) : (
          <PersonProfile projectId={projectId} principal={principal} />
        )}
      </div>
    </aside>
  );
}

function ProfileFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5 px-2 py-2">
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="text-sm text-pretty wrap-anywhere">{children}</dd>
    </div>
  );
}

function AgentProfile({ projectId, name }: { projectId: string; name: string }) {
  const t = useTranslations('spaces.profile');
  const config = useProjectConfig(projectId);
  const agent = config?.agents.find((item) => item.name === name);
  const projectDefault = config?.default_agent ?? null;
  const connectors = agent?.scope?.connectors;
  const label = agentLabel(name);
  return (
    <div className="space-y-5 px-5 pb-6">
      <div className="flex flex-col items-center gap-2 pt-2 text-center">
        <AgentMark slug={name} size={42} tile={56} className="rounded-md" />
        <h3 className="text-lg font-semibold">{label}</h3>
        <p className="text-muted-foreground text-sm text-pretty">{agent?.description || t('agent')}</p>
      </div>
      <dl className="divide-border divide-y">
        <ProfileFact label={t('model')}>{agent?.model || t('modelDefault')}</ProfileFact>
        <ProfileFact label={t('connectors')}>
          {connectors === 'all' || connectors === undefined
            ? t('connectorsAll')
            : connectors.length === 0
              ? t('connectorsNone')
              : connectors.join(', ')}
        </ProfileFact>
        {projectDefault === name ? <ProfileFact label={t('projectDefault')}>{t('projectDefaultYes')}</ProfileFact> : null}
      </dl>
    </div>
  );
}

function PersonProfile({ projectId, principal }: { projectId: string; principal: Extract<Principal, { kind: 'person' }> }) {
  const t = useTranslations('spaces.profile');
  const person = usePerson(projectId, principal);
  const role = useRoleLabel(person.role);
  const message = useMessagePerson(projectId, principal.userId, person.name);
  const spaces = useProjectSpaces(projectId);
  const channels = (spaces.data ?? []).filter((space) => space.kind === 'channel' && !space.archived_at);
  return (
    <div className="space-y-5 px-5 pb-6">
      <div className="flex flex-col items-center gap-2 pt-2 text-center">
        <UserAvatar email={person.email ?? ''} name={person.name} avatarUrl={person.avatarUrl} colorKey={principal.userId} size="xl" />
        <h3 className="flex items-baseline gap-1.5 text-lg font-semibold">
          {person.name}
          {person.isViewer ? <span className="text-muted-foreground text-sm font-normal">{t('you')}</span> : null}
        </h3>
        {role ? <p className="text-muted-foreground text-sm">{role}</p> : null}
      </div>
      {message ? (
        <Button variant="outline" size="sm" className="w-full gap-1.5" onClick={message}>
          <ChatCircleIcon className="size-3.5 shrink-0" />
          {t('message')}
        </Button>
      ) : null}
      {person.email ? (
        <dl className="divide-border divide-y">
          <ProfileFact label={t('email')}>{person.email}</ProfileFact>
        </dl>
      ) : null}
      {principal.userId ? (
        <section className="space-y-1">
          <Label className="text-muted-foreground px-2 text-xs font-medium">{t(person.isViewer ? 'yourSpaces' : 'sharedSpaces')}</Label>
          <ul>
            {channels.map((space) => (
              <SharedSpaceRow key={space.space_id} projectId={projectId} space={space} userId={principal.userId!} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** One space both of you are in: drawn only when its member list holds the person. */
function SharedSpaceRow({ projectId, space, userId }: { projectId: string; space: ProjectSpace; userId: string }) {
  const members = useProjectSpaceMembers(projectId, space.space_id);
  if (!members.data?.members.some((member) => member.user_id === userId)) return null;
  return <SpaceLinkRow projectId={projectId} space={space} name={space.name || space.slug || ''} />;
}

function SpaceLinkRow({ projectId, space, name, tag }: { projectId: string; space: ProjectSpace; name: string; tag?: string | null }) {
  const href = space.kind === 'dm' ? `${uiRoutes().project(projectId)}/chat` : uiRoutes().channel(projectId, space.slug ?? '');
  return (
    <li>
      <Link
        href={href}
        className="hover:bg-hover focus-visible:ring-ring flex min-h-9 items-center gap-2.5 rounded-md px-2 outline-none focus-visible:ring-2"
      >
        <SpaceAvatar space={space} size="sm" label={name} projectId={projectId} />
        <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
        {tag ? <span className="text-muted-foreground shrink-0 text-xs">{tag}</span> : null}
      </Link>
    </li>
  );
}
