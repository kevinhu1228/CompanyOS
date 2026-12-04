'use client';

/**
 * "Invite people to {workspace}" (design.md §3.1 finding 19, C3): email
 * chips, ONE role from the workspace ladder (Member, Manager, Admin; Owner is
 * a transfer, never an invite), and an optional expiry. It sends
 * `POST /v1/workspaces/:id/members {email, role, expires_at}` once per email.
 * The server writes the storage the role needs, so the dialog never asks for
 * a project grant. A `split_pending` workspace (a legacy account that still
 * holds several workspaces) keeps the per-workspace grant dialog
 * (`AccessDialog`).
 *
 * It is the share dialog's layout (`../share-dialog`), the one a session and a
 * space share through: one email chip field, the role beside it, Invite.
 */

import { inviteWorkspaceMember, type WorkspaceRole } from '@kortix/sdk';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { errorToast, successToast } from '../../primitives/toast';
import { ExpiryPicker } from './access-dialog';
import { Modal, ModalBody, ModalContent, ModalHeader, ModalTitle } from '../../primitives/modal';
import { endOfLocalDayIso } from './access-shared';
import { isInviteEmail } from './principal-picker';
import { ShareAddField, ShareSection, type ShareCandidate } from '../share-dialog';

/** The roles an invite can carry, lowest first. */
export type InviteRole = Exclude<WorkspaceRole, 'owner'>;
export const INVITE_ROLES: readonly InviteRole[] = ['member', 'manager', 'admin'];

/**
 * Split typed text into emails: commas, semicolons, spaces and new lines
 * separate them. Returns the valid emails (lowercased, de-duplicated against
 * `existing`) and what is left over (a partial or invalid entry stays typed).
 */
export function parseInviteEmails(
  text: string,
  existing: readonly string[],
): { emails: string[]; rest: string } {
  const parts = text.split(/[\s,;]+/);
  const emails: string[] = [];
  const rest: string[] = [];
  const seen = new Set(existing);
  for (const part of parts) {
    const value = part.trim().toLowerCase();
    if (!value) continue;
    if (isInviteEmail(value)) {
      if (!seen.has(value)) {
        seen.add(value);
        emails.push(value);
      }
    } else {
      rest.push(part.trim());
    }
  }
  return { emails, rest: rest.join(' ') };
}

export interface InvitePeopleDialogProps {
  workspaceId: string;
  workspaceName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `member.update`: only then may an invite make an Admin. */
  canGrantAdmin: boolean;
  /** After the invites were sent (members, invites and probes changed). */
  onDone?: () => void;
}

export function InvitePeopleDialog({
  workspaceId,
  workspaceName,
  open,
  onOpenChange,
  canGrantAdmin,
  onDone,
}: InvitePeopleDialogProps) {
  const t = useTranslations('workspaces.invite');
  const tRoles = useTranslations('workspaces.roles');
  const [role, setRole] = useState<InviteRole>('member');
  const [expires, setExpires] = useState('');
  const [failures, setFailures] = useState<Array<{ email: string; message: string }>>([]);
  const [invalid, setInvalid] = useState<string[]>([]);

  const send = useMutation({
    mutationFn: async (list: string[]) => {
      const expiresIso = endOfLocalDayIso(expires);
      const results = await Promise.allSettled(
        list.map((email) =>
          inviteWorkspaceMember(workspaceId, { email, role, ...(expiresIso ? { expires_at: expiresIso } : {}) }),
        ),
      );
      return results.map((result, index) => ({
        email: list[index]!,
        ok: result.status === 'fulfilled',
        message: result.status === 'rejected' ? (result.reason as Error)?.message || t('sendFailed') : '',
      }));
    },
  });

  const pending = send.isPending;
  const roles = INVITE_ROLES.filter((value) => value !== 'admin' || canGrantAdmin);

  /** Sends one invite per chip. The chips that failed stay staged, so a fix is one more click. */
  const share = async (picked: ShareCandidate[]): Promise<boolean | ShareCandidate[]> => {
    setInvalid([]);
    const emails = picked.map((candidate) => candidate.email ?? candidate.id);
    let results: Awaited<ReturnType<typeof send.mutateAsync>>;
    try {
      results = await send.mutateAsync(emails);
    } catch (error) {
      errorToast((error as Error)?.message || t('sendFailed'));
      return false;
    }
    const sent = results.filter((result) => result.ok);
    const failed = results.filter((result) => !result.ok);
    if (sent.length > 0) {
      successToast(t('sentToast', { count: sent.length }));
      onDone?.();
    }
    setFailures(failed.map(({ email, message }) => ({ email, message })));
    if (failed.length === 0) {
      setExpires('');
      setRole('member');
      onOpenChange(false);
      return true;
    }
    const failedEmails = new Set(failed.map((result) => result.email));
    return picked.filter((candidate) => failedEmails.has(candidate.email ?? candidate.id));
  };

  const roleSelect = (
    <Select value={role} onValueChange={(value) => setRole(value as InviteRole)} disabled={pending}>
      <SelectTrigger size="lg" aria-label={t('roleLabel')} className="w-28 shrink-0" data-testid="invite-role">
        <SelectValue>{tRoles(`${role}.label`)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end" className="w-64">
        {roles.map((value) => (
          <SelectItem key={value} value={value} textValue={tRoles(`${value}.label`)}>
            <span className="flex flex-col gap-0.5">
              <span>{tRoles(`${value}.label`)}</span>
              <span className="text-muted-foreground text-xs">{tRoles(`${value}.blurb`)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <Modal open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('title', { name: workspaceName })}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <div className="space-y-5" data-testid="invite-emails">
            <ShareAddField
              candidates={NO_CANDIDATES}
              excludeIds={NO_IDS}
              allowNewEmails
              onShare={share}
              pending={pending}
              disabled={false}
              placeholder={t('emailsPlaceholder')}
              shareLabel={t('send', { count: 1 })}
              removeLabel={t('remove')}
              onUnknownEmails={setInvalid}
              controls={roleSelect}
            />
            {invalid.length > 0 ? (
              <p role="alert" className="text-destructive -mt-3 text-xs">
                {t('invalidEmail')}
              </p>
            ) : null}
            <ShareSection label={t('expiresLabel')}>
              <ExpiryPicker id="invite-expires" value={expires} onChange={setExpires} disabled={pending} />
            </ShareSection>
            {failures.length > 0 ? (
              <ul role="alert" className="space-y-1" data-testid="invite-failures">
                {failures.map((failure) => (
                  <li key={failure.email} className="text-destructive text-xs">
                    <span className="font-medium">{failure.email}</span>: {failure.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

const NO_CANDIDATES: readonly ShareCandidate[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
