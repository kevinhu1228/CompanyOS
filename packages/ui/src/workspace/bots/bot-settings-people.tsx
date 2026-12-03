'use client';

import { listGroups, type Bot, type BotMember } from '@kortix/sdk';
import { useAddBotMember, useBotMembers, useRemoveBotMember, useUpdateBot, useWorkspaceAccountId } from '@kortix/sdk/react';
import { PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';

import { SHARE_GROUP, ShareRole, ShareRoleMenu, ShareRow, type ShareCandidate } from '../../access/share-dialog';
import type { SharingSelection } from '../../access/sharing-intent';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { useUiHostConfig } from '../../providers/ui-provider';
import { useWorkspacePeople } from '../session-spaces/space-people';
import { SessionPeoplePicker } from '../sidebar/modal/session-people-picker';
import { BOT_SETTINGS_CARD, BotSettingsRow, BotSettingsSection } from './bot-settings-section';

type Principal = { principalType: BotMember['principal_type']; principalId: string };

/** The members and groups of a list of grants, as the picker's selection. */
function selectionOf(members: readonly BotMember[]): SharingSelection {
  return {
    mode: 'members',
    memberIds: members.filter((m) => m.principal_type === 'member').map((m) => m.principal_id),
    groupIds: members.filter((m) => m.principal_type === 'group').map((m) => m.principal_id),
  };
}

/** What Save writes: the grants to add and the grants to remove, from the old selection to the new. */
function diffSelection(before: SharingSelection, after: SharingSelection): { add: Principal[]; remove: Principal[] } {
  const grants = (s: SharingSelection): Principal[] => [
    ...s.memberIds.map((principalId) => ({ principalType: 'member' as const, principalId })),
    ...s.groupIds.map((principalId) => ({ principalType: 'group' as const, principalId })),
  ];
  const key = (p: Principal) => `${p.principalType}:${p.principalId}`;
  const was = new Set(grants(before).map(key));
  const now = new Set(grants(after).map(key));
  return {
    add: grants(after).filter((p) => !was.has(key(p))),
    remove: grants(before).filter((p) => !now.has(key(p))),
  };
}

/**
 * The People pane: "Everyone in the workspace" first, then who uses the Bot and posts in its one chat. The owner, then each
 * person and group it is shared with. A person with `access.share` removes a
 * row, invites people (the session people picker) and turns on "Everyone in
 * the workspace" (`visibility: 'workspace'`). A remove and the toggle save at
 * once; invites save with the dialog's Save.
 */
export function BotSettingsPeople({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const id = useId();
  const canShare = bot.access.share && !bot.archived_at;
  const members = useBotMembers(projectId, bot.bot_id);
  const remove = useRemoveBotMember(projectId, bot.bot_id);
  const [removing, setRemoving] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);

  const people = useWorkspacePeople(projectId, true);
  const accountId = useWorkspaceAccountId(projectId) ?? null;
  const { accountApiEnabled } = useUiHostConfig();
  const groups = useQuery({
    queryKey: ['account-groups', accountId],
    queryFn: () => listGroups(accountId!),
    enabled: !!accountId && accountApiEnabled,
    staleTime: 60_000,
  });
  const groupNames = useMemo(() => new Map((groups.data ?? []).map((group) => [group.group_id, group])), [groups.data]);

  const personRow = (userId: string): ShareCandidate => {
    const person = people.get(userId);
    return {
      id: userId,
      kind: 'member',
      label: person?.name || person?.email || t('peopleMember'),
      sublabel: person?.name && person.email ? person.email : null,
      email: person?.email || null,
      avatarUrl: person?.avatarUrl ?? null,
    };
  };
  const groupRow = (groupId: string): ShareCandidate => {
    const group = groupNames.get(groupId);
    return { id: groupId, kind: 'group', label: group?.name ?? t('peopleGroup') };
  };

  const onRemove = (member: BotMember, label: string) => {
    setRemoving(member.principal_id);
    remove.mutate(
      { principalType: member.principal_type, principalId: member.principal_id },
      {
        onError: () => errorToast(t('peopleRemoveFailed', { name: label })),
        onSettled: () => setRemoving(null),
      },
    );
  };

  const list = members.data ?? [];
  return (
    <div className="space-y-6">
      <EveryoneRow projectId={projectId} bot={bot} />
      <BotSettingsSection
        title={t('people')}
        labelId={`${id}-people`}
        action={
          canShare ? (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setInviting(true)}>
              <PlusIcon className="size-3.5 shrink-0" />
              {t('invitePeople')}
            </Button>
          ) : null
        }
      >
        {members.isLoading ? (
          <div aria-busy className="flex justify-center py-2">
            <Loading className="size-4" />
          </div>
        ) : members.isError && !members.data ? (
          <p className="text-muted-foreground text-sm">{t('peopleLoadFailed')}</p>
        ) : (
          <ul className={SHARE_GROUP}>
            <ShareRow candidate={personRow(bot.owner_user_id)} trailing={<ShareRole>{t('peopleOwner')}</ShareRole>} />
            {list.map((member) => {
              const row = member.principal_type === 'group' ? groupRow(member.principal_id) : personRow(member.principal_id);
              const role = member.principal_type === 'group' ? t('peopleGroup') : t('peopleMember');
              return (
                <ShareRow
                  key={`${member.principal_type}:${member.principal_id}`}
                  candidate={row}
                  trailing={
                    canShare ? (
                      <ShareRoleMenu
                        label={removing === member.principal_id ? <Loading className="size-3.5 shrink-0" /> : role}
                        removeLabel={t('remove')}
                        removeIcon={<TrashIcon />}
                        disabled={removing === member.principal_id}
                        onRemove={() => onRemove(member, row.label)}
                      />
                    ) : (
                      <ShareRole>{role}</ShareRole>
                    )
                  }
                />
              );
            })}
          </ul>
        )}
        {canShare ? (
          <InvitePeopleDialog
            projectId={projectId}
            bot={bot}
            accountId={accountId}
            members={list}
            open={inviting}
            onOpenChange={setInviting}
          />
        ) : null}
      </BotSettingsSection>
    </div>
  );
}

/** "Everyone in the workspace": on is `visibility: 'workspace'`. Locked without `share`, with the reason under it. */
function EveryoneRow({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const tModal = useTranslations('botPage.modal');
  const id = useId();
  const update = useUpdateBot(projectId);
  const [pending, setPending] = useState<boolean | null>(null);
  const on = pending ?? bot.visibility === 'workspace';
  const locked = !bot.access.share || !!bot.archived_at;

  const toggle = (next: boolean) => {
    setPending(next);
    update.mutate(
      { botId: bot.bot_id, input: { visibility: next ? 'workspace' : 'private' } },
      { onError: () => errorToast(t('accessFailed')), onSettled: () => setPending(null) },
    );
  };

  return (
    <div className={BOT_SETTINGS_CARD}>
      <BotSettingsRow
        label={t('peopleEveryone')}
        htmlFor={`${id}-everyone`}
        description={bot.access.share ? tModal('everyoneHint', { name: bot.name }) : t('accessLocked')}
        descriptionId={`${id}-hint`}
      >
        <Switch
          id={`${id}-everyone`}
          checked={on}
          disabled={locked || update.isPending}
          aria-describedby={`${id}-hint`}
          onCheckedChange={toggle}
        />
      </BotSettingsRow>
    </div>
  );
}

/**
 * Invite people: the session people picker on the Bot's grants. Save writes
 * the difference: new people and groups are added, rows taken out are removed.
 */
function InvitePeopleDialog({
  projectId,
  bot,
  accountId,
  members,
  open,
  onOpenChange,
}: {
  projectId: string;
  bot: Bot;
  accountId: string | null;
  members: readonly BotMember[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('botPage.settings');
  const add = useAddBotMember(projectId, bot.bot_id);
  const remove = useRemoveBotMember(projectId, bot.bot_id);
  const initial = useMemo(() => selectionOf(members), [members]);
  const [draft, setDraft] = useState<SharingSelection | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? initial;
  const { add: toAdd, remove: toRemove } = diffSelection(initial, value);

  const close = (next: boolean) => {
    if (saving) return;
    if (!next) setDraft(null);
    onOpenChange(next);
  };

  const save = async () => {
    setSaving(true);
    const results = await Promise.allSettled([
      ...toAdd.map((principal) => add.mutateAsync(principal)),
      ...toRemove.map((principal) => remove.mutateAsync(principal)),
    ]);
    setSaving(false);
    if (results.some((result) => result.status === 'rejected')) {
      errorToast(t('peopleSaveFailed'));
      return;
    }
    successToast(t('peopleSaved'));
    setDraft(null);
    onOpenChange(false);
  };

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('invitePeople')}</ModalTitle>
          <ModalDescription>{t('inviteDescription', { name: bot.name })}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[60vh] overflow-y-auto">
          <SessionPeoplePicker
            projectId={projectId}
            session={null}
            accountId={accountId}
            ownerId={bot.owner_user_id}
            value={value}
            onChange={setDraft}
          />
        </ModalBody>
        <ModalFooter className="sm:justify-between">
          <Button variant="outline-ghost" size="sm" className="w-full sm:w-auto" disabled={saving} onClick={() => close(false)}>
            {t('peopleCancel')}
          </Button>
          <Button size="sm" className="w-full sm:w-auto" disabled={saving || toAdd.length + toRemove.length === 0} onClick={() => void save()}>
            {saving ? <Loading /> : null}
            {t('peopleSave')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
