'use client';

// The workspace's EU data boundary (`GET`/`PATCH /accounts/:id/data-boundary`),
// drawn as ONE box: the switch row, then "Remove these first" (while anything
// blocks the turn-on), then "Data locations". While it is on, sandboxes and
// Files stay in the EU and the API refuses Composio and Pipedream connectors.
// Models, channels, web search, dictation and push notifications keep working
// through the United States; their parts read `depends`. The switch row says
// so in one sentence and the list shows where each part of the data is. A
// new workspace can start with it on (the create form's checkbox).
//
// The API owns every decision: which parts exist, their state, and what must
// go before the switch can turn on (`blockers`). The card only renders them.
// Part names and details are translated by part id and state; an id or state
// this build does not know falls back to the API's English text.
//
// While anything blocks the turn-on, the switch is disabled and the row says
// to remove the listed items first (a hard block: the API refuses the turn-on
// with 409 `data_boundary_blocked` anyway). The `sandbox` blocker carries a
// "Delete sessions" action: one confirm deletes every session whose sandbox
// sits outside the EU. Each stays in Recently deleted, restorable for 30 days.
// No product surface moves Files to another region, so the `files_region`
// blocker carries "Contact us": an email to support that names the account.
// Support moves the drive (apps/api/scripts/move-drives-region.ts).
//
// Both directions confirm first. A turn-on that races a new blocker fails with
// 409; the failure stays in the dialog and the refetch shows the blockers in
// the list. The switch never moves optimistically.

import { CheckCircleIcon, GlobeHemisphereWestIcon, ProhibitIcon, SlidersHorizontalIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { getProjectDetail, getAccountDataBoundary, setAccountDataBoundary, deleteDataBoundarySessions, type DataBoundaryPart } from '@kortix/sdk';

import { contract, qk } from '@kortix/sdk/react';

import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { SettingsRow } from '../../primitives/settings-row';
import { Skeleton } from '../../primitives/skeleton';
import { STATUS_TEXT } from '../../primitives/status';
import { Switch } from '../../primitives/switch';
import { infoToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { MigrateGitDialog } from '../../workspace/git/migrate-git-dialog';
import { useViewerIsAccountAdmin } from '../../internal/account-hub/use-account-members';
import { WORKSPACE_DATA_BOUNDARY_QUERY } from './data-boundary-query';

export const dataBoundaryQueryKey = (accountId: string) => ['account-data-boundary', accountId] as const;

const SUPPORT_EMAIL = 'support@kortix.com';

/** The email that asks support to move the account's Files to the EU. */
function moveFilesEmail(accountId: string): string {
  const subject = encodeURIComponent('Move our Files to the EU (EU data boundary)');
  const body = encodeURIComponent(`Account ID: ${accountId}`);
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}

/** The API lists nine parts; the skeleton keeps that shape. */
const SKELETON_ROWS = 9;

// One box for the whole boundary: the switch row, then each list as a
// section under its own header. The box's hairlines separate the sections and
// the rows; a header is ink, never a fill or a second outline.
// The settings card (`SettingsRowGroup`): soft 60% edge and separators, hung
// `sm:-mx-4` so each row's `px-4` text sits on the headings' keyline.
const BOX = 'bg-popover divide-border/40 border-border/60 divide-y overflow-hidden rounded-lg border sm:-mx-4';
const LIST = 'divide-border/40 divide-y';
const ROW = 'flex min-h-14 items-center gap-3 px-4 py-2';
const HEADER = 'flex items-center gap-3 px-4 pt-3 pb-1.5';
const LEADING = 'flex w-5 shrink-0 justify-center';

const STATE_ICON = {
  in_eu: CheckCircleIcon,
  blocked: ProhibitIcon,
  open: GlobeHemisphereWestIcon,
  // Allowed while on, outside the EU when used: models, channels, web search, dictation, push.
  depends: SlidersHorizontalIcon,
} as const;

export function DataBoundaryCard({ accountId, workspaceId }: { accountId: string; workspaceId?: string }) {
  const t = useTranslations('dataBoundary');
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: dataBoundaryQueryKey(accountId),
    queryFn: () => getAccountDataBoundary(accountId),
    staleTime: 30_000,
  });

  const flipMutation = useMutation({
    mutationFn: (on: boolean) => setAccountDataBoundary(accountId, on ? 'eu' : null),
    onSuccess: (res) => {
      queryClient.setQueryData(dataBoundaryQueryKey(accountId), res);
      // The provider setup notice reads the same switch by workspace id.
      void queryClient.invalidateQueries({ queryKey: [WORKSPACE_DATA_BOUNDARY_QUERY] });
      successToast(res.boundary ? t.raw('enabledToast') : t.raw('disabledToast'));
      setConfirmOpen(false);
    },
    onError: (err: Error) => {
      setConfirmError(err.message || t.raw('failedToast'));
      // A 409 lists what blocks the switch: the refetch puts it in the list.
      void queryClient.invalidateQueries({ queryKey: dataBoundaryQueryKey(accountId) });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteDataBoundarySessions(accountId),
    onSuccess: (res) => {
      queryClient.setQueryData(dataBoundaryQueryKey(accountId), res.status);
      if (res.deleted > 0) successToast(t('deletedToast', { count: res.deleted }));
      const notDeleted = res.not_allowed + res.failed;
      if (notDeleted > 0) infoToast(t('notDeletedToast', { count: notDeleted }));
      setDeleteOpen(false);
    },
    onError: (err: Error) => {
      setDeleteError(err.message || t.raw('deleteFailed'));
      void queryClient.invalidateQueries({ queryKey: dataBoundaryQueryKey(accountId) });
    },
  });

  const status = statusQuery.data;
  const on = status?.boundary === 'eu';
  const canChange = status?.can_change ?? false;
  const openParts = status?.parts.filter((part) => part.state === 'open').length ?? 0;
  // A hard block: nothing listed under "Remove these first" may remain.
  const blockers = status && !on ? status.blockers : [];
  const blocked = blockers.length > 0;
  const sandboxBlocker = blockers.find((blocker) => blocker.id === 'sandbox');
  const sessionsToDelete = sandboxBlocker?.count ?? 0;

  const partName = (part: DataBoundaryPart) => {
    const key = `parts.${part.id}.name`;
    return t.has(key) ? t.raw(key) : part.name;
  };
  const partDetail = (part: DataBoundaryPart) => {
    const key = `parts.${part.id}.${part.state}`;
    return t.has(key) ? t.raw(key) : part.detail;
  };
  const stateLabel = (part: DataBoundaryPart) => {
    const key = `states.${part.state}`;
    return t.has(key) ? t.raw(key) : part.state;
  };

  if (statusQuery.isError) {
    return (
      <ErrorState
        size="sm"
        title={t.raw('loadErrorTitle')}
        description={statusQuery.error instanceof Error ? statusQuery.error.message : undefined}
        action={
          <Button variant="outline" size="sm" onClick={() => statusQuery.refetch()}>
            {t.raw('retry')}
          </Button>
        }
      />
    );
  }

  return (
    <section className="space-y-5">
      <div className={BOX} data-testid="data-boundary-box">
        <SettingsRow
          label={t.raw('label')}
          description={
            status && !canChange ? (
              t.raw('noPermissionDescription')
            ) : (
              <>
                {t.raw('description')}
                {blocked ? (
                  <span className="text-foreground mt-1 block" data-testid="data-boundary-blocked-hint">
                    {t('blockedDescription', { count: blockers.length })}
                  </span>
                ) : null}
              </>
            )
          }
        >
          {statusQuery.isLoading ? (
            <Skeleton className="h-5 w-9 shrink-0 rounded-full" />
          ) : (
            <>
              {flipMutation.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
              <Switch
                checked={on}
                onCheckedChange={() => {
                  setConfirmError(null);
                  setConfirmOpen(true);
                }}
                disabled={!canChange || blocked || flipMutation.isPending}
                aria-label={t.raw('label')}
                className="shrink-0"
              />
            </>
          )}
        </SettingsRow>

        {blocked ? (
          <div>
            <div className={HEADER}>
              <span className={LEADING} />
              <h3 className="text-muted-foreground text-xs font-medium">{t.raw('blockersTitle')}</h3>
            </div>
            <ul className={LIST} data-testid="data-boundary-blockers">
              {blockers.map((blocker) => (
                <li key={`${blocker.id}:${blocker.message}`} className={ROW}>
                  <span className={LEADING}>
                    <WarningCircleIcon className={cn('size-4', STATUS_TEXT.warning)} aria-hidden />
                  </span>
                  <p className="text-foreground min-w-0 flex-1 text-sm">{blocker.message}</p>
                  {blocker.id === 'sandbox' && sessionsToDelete > 0 ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="shrink-0"
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteOpen(true);
                      }}
                    >
                      {t.raw('deleteAction')}
                    </Button>
                  ) : null}
                  {blocker.id === 'files_region' ? (
                    <Button variant="outline" size="sm" className="shrink-0" asChild>
                      <a href={moveFilesEmail(accountId)}>{t.raw('contactAction')}</a>
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div>
          <div className={HEADER}>
            <span className={LEADING} />
            <div className="min-w-0 flex-1">
              <h3 className="text-muted-foreground text-xs font-medium">{t.raw('partsTitle')}</h3>
              {on && openParts > 0 ? (
                <p className="text-muted-foreground mt-0.5 text-xs">{t('incomplete', { count: openParts })}</p>
              ) : null}
            </div>
          </div>
          <ul className={LIST} data-testid="data-boundary-parts">
            {status
              ? status.parts.map((part) => {
                  const Icon = STATE_ICON[part.state] ?? GlobeHemisphereWestIcon;
                  return (
                    <li key={part.id} className={ROW}>
                      <span className={LEADING}>
                        <Icon className="text-muted-foreground size-4" aria-hidden />
                      </span>
                      <div className="min-w-0 flex-1 leading-tight">
                        <p className="text-foreground text-sm">{partName(part)}</p>
                        <p className="text-muted-foreground mt-0.5 text-xs">{partDetail(part)}</p>
                      </div>
                      {part.id === 'workspace_config' && part.state === 'open' && workspaceId ? <MigrateWorkspaceAction workspaceId={workspaceId} /> : null}
                      <span className="text-muted-foreground shrink-0 text-xs">{stateLabel(part)}</span>
                    </li>
                  );
                })
              : Array.from({ length: SKELETON_ROWS }, (_, index) => (
                  <li key={index} className={ROW}>
                    <span className={LEADING}>
                      <Skeleton className="size-4 rounded-full" />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <Skeleton className="h-3.5 w-40" />
                      <Skeleton className="h-3 w-64 max-w-full" />
                    </div>
                    <Skeleton className="h-3 w-16 shrink-0" />
                  </li>
                ))}
          </ul>
        </div>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(value) => {
          if (!flipMutation.isPending) setConfirmOpen(value);
        }}
        title={on ? t.raw('disableTitle') : t.raw('enableTitle')}
        description={
          <>
            {on ? t.raw('disableDescription') : t.raw('enableDescription')}
            {confirmError ? (
              <span role="alert" className={cn('mt-2 block text-xs', STATUS_TEXT.destructive)}>
                {confirmError}
              </span>
            ) : null}
          </>
        }
        confirmLabel={on ? t.raw('disableConfirm') : t.raw('enableConfirm')}
        confirmVariant={on ? 'destructive' : 'default'}
        isPending={flipMutation.isPending}
        onConfirm={() => flipMutation.mutate(!on)}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(value) => {
          if (!deleteMutation.isPending) setDeleteOpen(value);
        }}
        title={t('deleteTitle', { count: sessionsToDelete })}
        description={
          <>
            {t.raw('deleteDescription')}
            {deleteError ? (
              <span role="alert" className={cn('mt-2 block text-xs', STATUS_TEXT.destructive)}>
                {deleteError}
              </span>
            ) : null}
          </>
        }
        confirmLabel={t.raw('deleteConfirm')}
        confirmVariant="destructive"
        isPending={deleteMutation.isPending}
        onConfirm={() => deleteMutation.mutate()}
      />
    </section>
  );
}

/** "Migrate repository" on the Workspace config row, for a workspace on Kortix-managed Git. */
function MigrateWorkspaceAction({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('gitHosting');
  const [open, setOpen] = useState(false);
  const canWrite = useProjectCan(workspaceId, PROJECT_ACTIONS.PROJECT_WRITE).allowed === true;
  const detail = useQuery({
    queryKey: qk.project.detail(workspaceId),
    queryFn: () => getProjectDetail(workspaceId),
    ...contract('config'),
  });
  const project = detail.data?.project;
  const accountAdmin = useViewerIsAccountAdmin(project?.account_id);
  if (!project || !canWrite || !accountAdmin || detail.data?.git_connection?.managed !== true) return null;
  return (
    <>
      <Button variant="outline" size="sm" className="shrink-0" onClick={() => setOpen(true)} data-testid="data-boundary-migrate-git">
        {t('migrateAction')}
      </Button>
      <MigrateGitDialog project={project} open={open} onOpenChange={setOpen} />
    </>
  );
}
