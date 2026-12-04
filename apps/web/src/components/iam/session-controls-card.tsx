'use client';

import { useLocale, useTranslations } from 'next-intl';
// Session controls: the per-account max-lifetime + idle-timeout policy
// (`SessionControlsCard`) and the live-session list with force-logout
// (`AccountSessionsPanel`). PATs are not represented here — they have their
// own lifecycle policies, in `key-rules-card.tsx`.
//
// **Two exports, because they are two shapes.** `SessionControlsCard` renders
// bare `SettingsRow`s and must be mounted inside a `SettingsRowGroup` — the
// Linear settings shape the rest of the panel uses
// (`packages/ui/src/primitives/settings-row.tsx`). `AccountSessionsPanel` is a table, which
// cannot live inside a row group, so it is its own section. They used to be
// one component returning a card, a table, an empty state and a `<details>`
// stacked in one `space-y-5` — four different surfaces under one heading.
//
// **The panel renders `null` when nothing is live, and shows no empty state.**
// The old one said "No sessions tracked yet — sessions show up here the first
// time a member hits an account-scoped route while a policy is configured",
// which is an implementation detail asked to justify a blank box. Nothing to
// force-logout means nothing to show. Revoked and expired sessions are gone
// from here too: they were a second, `opacity-60` copy of the same table
// folded into a raw `<details>`, and session history belongs to the Audit log
// tab, not to the pane where you set a policy.
//
// **Both fields validate as you type, in place.** The old form parsed on
// submit and printed one shared `text-destructive` line under the grid, so a
// bad value was reported after the click and away from the field that caused
// it. Save is now simply unreachable while either field is invalid.

import { errorToast, successToast } from '@kortix/ui/toast';
import { SignOutIcon as LogOut } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useAccountMembers } from '@kortix/ui/internal/account-hub/use-account-members';
import { relativeTime } from '@kortix/ui/internal/lib/relative-time';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import { SettingsRow } from '@kortix/ui/settings-row';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';
import { Skeleton } from '@kortix/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kortix/ui/table';
import {
  type ActiveSession,
  type SessionPolicy,
  getSessionPolicy,
  listAccountSessions,
  revokeAccountSession,
  updateSessionPolicy,
} from '@/lib/iam-client';
import { parseOptionalIntField, toField } from './optional-int-field';

const MAX_MINUTES = 10080; // 7 days, matches the server cap

interface SessionControlsCardProps {
  accountId: string;
  canManage: boolean;
}

/**
 * The two policy fields, as rows. Mount inside a `SettingsRowGroup`.
 *
 * Saves both fields in one PATCH, exactly as before — `updateSessionPolicy`
 * takes a `Partial<SessionPolicy>` and a per-field save would have to assume
 * an omitted key means "leave it alone", which is not something this surface
 * gets to assume on the user's behalf.
 */
export function SessionControlsCard({ accountId, canManage }: SessionControlsCardProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();

  const policyQuery = useQuery({
    queryKey: ['iam-session-policy', accountId],
    queryFn: () => getSessionPolicy(accountId),
    staleTime: 30_000,
  });

  // Local form state — string-typed so an empty input means "no limit".
  const [maxLifetime, setMaxLifetime] = useState('');
  const [idleTimeout, setIdleTimeout] = useState('');
  const [touched, setTouched] = useState(false);

  const savedMax = toField(policyQuery.data?.max_lifetime_minutes);
  const savedIdle = toField(policyQuery.data?.idle_timeout_minutes);

  // Seed the two fields from the loaded policy during render, not in an
  // effect — React's documented pattern for "adjust state when an input
  // changes" (react.dev/learn/you-might-not-need-an-effect). The setState
  // calls bail out the in-progress render and re-run before the browser
  // paints, so the fields never flash empty. `touched` guards them so a
  // background refetch cannot clobber an edit in progress. Same shape as
  // `profile-tab.tsx`'s Name row and `organization-tab.tsx`'s rename row.
  // The `|` separator cannot appear inside a saved value: both are digits.
  const serverKey = policyQuery.data ? `${savedMax}|${savedIdle}` : null;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  if (serverKey !== null && !touched && serverKey !== loadedKey) {
    setLoadedKey(serverKey);
    setMaxLifetime(savedMax);
    setIdleTimeout(savedIdle);
  }

  const saveMutation = useMutation({
    mutationFn: (patch: Partial<SessionPolicy>) => updateSessionPolicy(accountId, patch),
    onSuccess: () => {
      // Hand the fields back to the server's answer: the invalidation below
      // refetches, and an untouched form re-seeds from it.
      setTouched(false);
      successToast(tI18nComplete.raw('text12c7a2f12360'));
      queryClient.invalidateQueries({ queryKey: ['iam-session-policy', accountId] });
    },
    onError: (err: Error) => errorToast(err.message || tI18nComplete.raw('text7ed6e98ab599')),
  });

  // Both rows' failure sentences, localized once — the parser only decides
  // which one to show.
  const fieldMessages = {
    notInteger: tI18nComplete.raw('text002a4fd5f747'),
    overMax: tI18nComplete('text9b8d62603858', { value0: MAX_MINUTES }),
  };

  const maxField = parseOptionalIntField(maxLifetime, MAX_MINUTES, fieldMessages);
  const idleField = parseOptionalIntField(idleTimeout, MAX_MINUTES, fieldMessages);

  const dirty = maxLifetime.trim() !== savedMax || idleTimeout.trim() !== savedIdle;
  const valid = maxField.ok && idleField.ok;

  function handleSave() {
    if (!maxField.ok || !idleField.ok) return;
    saveMutation.mutate({
      max_lifetime_minutes: maxField.value,
      idle_timeout_minutes: idleField.value,
    });
  }

  function handleReset() {
    setTouched(false);
    setMaxLifetime(savedMax);
    setIdleTimeout(savedIdle);
  }

  if (policyQuery.isLoading) {
    return (
      <>
        <SettingsRow label={tI18nComplete.raw('text3c0cab50c4fa')}>
          <Skeleton className="h-8 w-24 shrink-0 rounded-md" />
        </SettingsRow>
        <SettingsRow label={tI18nComplete.raw('text89a0623d0982')}>
          <Skeleton className="h-8 w-24 shrink-0 rounded-md" />
        </SettingsRow>
      </>
    );
  }

  return (
    <>
      <SettingsRow
        label={tI18nComplete.raw('text3c0cab50c4fa')}
        description={
          maxField.ok ? (
            tI18nComplete.raw('textae91ce96c73d')
          ) : (
            <span className="text-destructive">{maxField.error}</span>
          )
        }
      >
        <MinutesInput
          label={tI18nComplete.raw('text3c0cab50c4fa')}
          value={maxLifetime}
          onChange={(next) => {
            setTouched(true);
            setMaxLifetime(next);
          }}
          invalid={!maxField.ok}
          disabled={!canManage || saveMutation.isPending}
        />
      </SettingsRow>

      <SettingsRow
        label={tI18nComplete.raw('text89a0623d0982')}
        description={
          idleField.ok ? (
            tI18nComplete.raw('text593451c315cf')
          ) : (
            <span className="text-destructive">{idleField.error}</span>
          )
        }
      >
        <MinutesInput
          label={tI18nComplete.raw('text89a0623d0982')}
          value={idleTimeout}
          onChange={(next) => {
            setTouched(true);
            setIdleTimeout(next);
          }}
          invalid={!idleField.ok}
          disabled={!canManage || saveMutation.isPending}
        />
      </SettingsRow>

      {/* Appears only once something has actually changed, so the group has no
          permanently-disabled button sitting at the bottom of it. */}
      {canManage && dirty ? (
        <div className="flex items-center justify-end gap-2 px-4 py-3">
          <Button variant="ghost" size="sm" onClick={handleReset} disabled={saveMutation.isPending}>
            {tI18nComplete.raw('text19766ed6ccb2')}
          </Button>
          <Button size="sm" onClick={handleSave} disabled={!valid || saveMutation.isPending}>
            {saveMutation.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
            {tI18nComplete.raw('text1509f561f241')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** The number field both policy rows use. `w-24` fits `10080` with room to
 *  spare, and the unit rides beside it instead of inside the label — a label
 *  ending in "(minutes)" reads as part of the setting's name. */
function MinutesInput({
  label,
  value,
  onChange,
  invalid,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  invalid: boolean;
  disabled: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      <Input
        // The row label is a heading, not a `<label htmlFor>` — the control
        // carries its own accessible name. Same as `general-tab.tsx`'s rows.
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={tI18nComplete.raw('textf7fcff0d8fea')}
        inputMode="numeric"
        disabled={disabled}
        // Not `variant="popover"`: the group around it is itself `bg-popover`,
        // so a popover-tinted input would vanish into it (see `general-tab.tsx`).
        className="h-8 w-24 tabular-nums"
      />
      <span className="text-muted-foreground shrink-0 text-xs">
        {tI18nComplete.raw('text90e63d85fa1a')}
      </span>
    </>
  );
}

/**
 * Live sessions, with force-logout. Its own section — a table cannot sit
 * inside a `SettingsRowGroup`.
 *
 * Renders `null` while loading and `null` when nothing is live, so a pane
 * with no sessions to manage simply does not carry this section. See this
 * file's header comment for why there is no empty state.
 */
export function AccountSessionsPanel({ accountId, canManage }: SessionControlsCardProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const [revokeTarget, setRevokeTarget] = useState<ActiveSession | null>(null);

  const sessionsQuery = useQuery({
    queryKey: ['iam-sessions', accountId],
    queryFn: () => listAccountSessions(accountId),
    staleTime: 15_000,
  });

  const { emailByUserId } = useAccountMembers(accountId);

  const revokeMutation = useMutation({
    mutationFn: (sessionId: string) => revokeAccountSession(accountId, sessionId),
    onSuccess: () => {
      successToast(tI18nComplete.raw('text02be0250a467'));
      queryClient.invalidateQueries({ queryKey: ['iam-sessions', accountId] });
      setRevokeTarget(null);
    },
    onError: (err: Error) => errorToast(err.message || tI18nComplete.raw('text26ce5a84b480')),
  });

  // A revoked session is not an active one — it is history, and history is
  // the Audit log tab's job.
  const live = useMemo(
    () => (sessionsQuery.data ?? []).filter((s) => !s.revoked_at),
    [sessionsQuery.data],
  );

  if (sessionsQuery.isLoading || live.length === 0) return null;

  return (
    <section className="space-y-3">
      <SettingsSubsectionHeader
        title={
          <>
            {tI18nComplete.raw('text61ad990902e7')}{' '}
            <span className="text-muted-foreground font-normal tabular-nums">{live.length}</span>
          </>
        }
        description={tI18nComplete.raw('textae1a933f025e')}
      />
      {/* The settings card, hung to the keyline: the first and last cells pad
          `px-4`, so the user column starts on the heading's edge. */}
      <div className="bg-popover border-border/60 overflow-hidden rounded-lg border sm:-mx-4 [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{tI18nComplete.raw('text7c968fb71f50')}</TableHead>
              <TableHead>{tI18nComplete.raw('text21fd79c7de52')}</TableHead>
              <TableHead>IP</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">{tI18nComplete.raw('textff8059dc6752')}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {live.map((s) => (
              <TableRow key={`${s.user_id}|${s.session_id}`}>
                <TableCell className="text-foreground text-xs">
                  {emailByUserId.get(s.user_id) ?? (
                    <span className="text-muted-foreground font-mono text-xs">{s.user_id}</span>
                  )}
                </TableCell>
                <TableCell className="text-muted-foreground text-xs tabular-nums">
                  {relativeTime(s.last_seen_at, locale)}
                </TableCell>
                <TableCell className="text-muted-foreground font-mono text-xs">
                  {s.ip ?? '—'}
                </TableCell>
                <TableCell>
                  {canManage ? (
                    <Hint label={tI18nComplete.raw('text48f0d3d397d4')}>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => setRevokeTarget(s)}
                        aria-label={tI18nComplete.raw('text48f0d3d397d4')}
                      >
                        <LogOut className="size-3.5 shrink-0" />
                      </Button>
                    </Hint>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(o) => {
          if (!o) setRevokeTarget(null);
        }}
        title={tI18nComplete.raw('text8eaf7102931a')}
        description={
          revokeTarget
            ? tI18nComplete('text208c16738f38', {
                value0: emailByUserId.get(revokeTarget.user_id) ?? revokeTarget.user_id,
              })
            : ''
        }
        confirmLabel={tI18nComplete.raw('text48f0d3d397d4')}
        confirmVariant="destructive"
        isPending={revokeMutation.isPending}
        onConfirm={() => {
          if (revokeTarget) revokeMutation.mutate(revokeTarget.session_id);
        }}
      />
    </section>
  );
}
