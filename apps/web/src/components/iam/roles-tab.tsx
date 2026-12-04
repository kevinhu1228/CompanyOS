'use client';

import { useTranslations } from '@/i18n/use-translations';
// Roles tab on the account page. ONE list: every role the account has,
// built-in and custom, as one keyline card (`RoleCard`/`RoleLine`) — plus
// the capability-matrix create/edit dialog (custom roles deactivate
// capabilities by omitting permissions).
//
// This tab DEFINES roles. It no longer assigns them: the "Custom-role
// assignments" table (`policy-assignments.tsx`, deleted 2026-08-18) is gone,
// because a custom role is now just another entry in the ONE `RoleSelect`
// inside `AccessDialog` — so an assignment is made on Members (account scope)
// or Projects (project scope) exactly like a built-in role is, and shows up as
// the row's role there. The muted note under the header points at that.
//
// Custom roles are Enterprise (`rbac`); the built-in roles are not. Without
// the entitlement the tab lists the four built-in roles read-only, each with
// its one-line summary, and the custom-roles upsell sits under them — no
// disabled New role, no banner. (2026-10-13 the pane was the upsell alone; the
// 2026-11-14 settings audit found it promised "Built-in and custom roles" and
// listed none, while Members showed Owner and Member.)
//
// Built-in roles are read-only; only custom (is_system === false) roles can be
// edited or deleted, and only when canManage is true. Built-ins can be
// duplicated into a new custom role as a starting point. The capability picker
// is `RoleCapabilityMatrix` (§7): areas × View/Edit, with the raw leaf actions
// under an "Advanced" disclosure. The wire format is unchanged — it still sends
// the same leaf strings.

import { invalidatePermissionProbes } from '@kortix/sdk/react';
import {
  CopyIcon as Copy,
  EyeIcon as Eye,
  PencilSimpleIcon,
  PlusIcon as Plus,
  TrashIcon as Trash2,
} from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { errorToast, successToast } from '@kortix/ui/toast';

import {
  type IamRole,
  type ResourceType,
  createRole,
  deleteRole,
  getRolePermissions,
  getRoleUsage,
  listPermissions,
  listRoles,
  updateRole,
  updateRolePermissions,
} from '@/lib/iam-client';
import type { AccountRole, ProjectRole } from '@kortix/sdk';
import {
  type KebabItem,
  RBAC_UPSELL_MESSAGE,
  RowKebab,
  builtinRoleDescriptor,
} from '@kortix/ui/access/access/index';
import { WORKSPACE_ROLE_LADDER } from '@kortix/ui/access/access/workspace-role-dialog';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { ErrorState } from '@kortix/ui/error-state';
import Hint from '@kortix/ui/hint';
import { FadedScrollArea } from '@kortix/ui/faded-scroll-area';
import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { SETTINGS_ROW_GROUP_CLASS, SettingsEmpty } from '@kortix/ui/settings-row';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@kortix/ui/sheet';
import { Skeleton } from '@kortix/ui/skeleton';
import { Textarea } from '@kortix/ui/textarea';
import { EnterpriseUpsell } from './enterprise-upsell';
import { RoleCapabilityMatrix } from './role-capability-matrix';

interface RolesTabProps {
  accountId: string;
  canManage: boolean;
  /** Whether the account's tier carries the `rbac` entitlement. Creating or
   * editing custom roles and policy assignments is gated on it server-side
   * (deleting is not — cleanup is always allowed), so those actions are
   * disabled here rather than left to fail with a 402 on submit. */
  rbacEnabled: boolean;
}

/** Prefill payload for opening the create dialog seeded from a built-in role. */
interface RolePrefill {
  name: string;
  resourceType: ResourceType;
  actions: string[];
}

export function RolesTab({ accountId, canManage, rbacEnabled }: RolesTabProps) {
  if (!rbacEnabled) {
    return (
      <div className="space-y-8">
        <BuiltInRolesList />
        <EnterpriseUpsell feature="roles" accountId={accountId} />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <RolesSection accountId={accountId} canManage={canManage} rbacEnabled={rbacEnabled} />
    </div>
  );
}

/**
 * The built-in roles, read-only: the one workspace ladder (Owner > Admin >
 * Manager > Member) with the same name and summary the role picker shows.
 * Static, so it needs no request and renders on every plan.
 */
export function BuiltInRolesList() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSettings = useTranslations('workspaces.settings');
  const tRoles = useTranslations('workspaces.roles');
  return (
    <RoleCard
      header={
        <span>
          {tSettings('builtInRoles')}{' '}
          <span className="text-muted-foreground tabular-nums">{WORKSPACE_ROLE_LADDER.length}</span>
        </span>
      }
    >
      {WORKSPACE_ROLE_LADDER.map((role) => (
        <RoleLine
          key={role}
          title={tRoles(`${role}.label`)}
          tag={tI18nComplete.raw('text1f43948106d1')}
          meta={tRoles(`${role}.blurb`)}
        />
      ))}
    </RoleCard>
  );
}

/**
 * The roles card: one keyline card (`SETTINGS_ROW_GROUP_CLASS` hangs it `-mx-4`
 * so the count, every role name and the page title share one text edge), a
 * header row with the count and the primary action, then one hairline-split
 * row per role.
 */
function RoleCard({
  header,
  action,
  children,
}: {
  header: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={SETTINGS_ROW_GROUP_CLASS}>
      <div className="flex h-14 items-center justify-between gap-3 px-4">
        <p className="text-foreground text-sm font-medium">{header}</p>
        {action}
      </div>
      {children}
    </div>
  );
}

/**
 * One role: its name with a quiet tag (Built-in, Custom), and on the right,
 * in fixed columns, the facts (capability count, usage), the scope pill and
 * the menu.
 * `onOpen` makes the whole row open the role; the name is the button and its
 * hit area covers the row, so the menu stays a separate control.
 */
function RoleLine({
  title,
  tag,
  meta,
  scope,
  onOpen,
  menu,
  pending,
}: {
  title: string;
  tag?: ReactNode;
  meta?: ReactNode;
  scope?: string;
  onOpen?: () => void;
  menu?: ReactNode;
  pending?: boolean;
}) {
  return (
    <div className="relative flex h-14 items-center gap-3 px-4">
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            className="text-foreground focus-visible:after:ring-ring/50 truncate text-left text-sm outline-none after:absolute after:inset-0 focus-visible:after:rounded-lg focus-visible:after:ring-2"
          >
            {title}
          </button>
        ) : (
          <span className="text-foreground truncate text-sm">{title}</span>
        )}
        {tag ? <span className="text-muted-foreground shrink-0 text-sm">{tag}</span> : null}
      </div>
      {/* Fixed columns, so the counts and the scope pills line up down the
          card whatever the role's name or usage says. */}
      {meta ? (
        <span className="text-muted-foreground hidden w-44 shrink-0 truncate text-right text-sm tabular-nums sm:block">
          {meta}
        </span>
      ) : null}
      {scope ? (
        <span className="flex w-24 shrink-0 justify-end">
          <span className="border-border text-foreground rounded-full border px-2.5 py-0.5 text-xs">
            {scope}
          </span>
        </span>
      ) : null}
      {pending ? <Loading className="size-4 shrink-0" /> : null}
      {menu ? <div className="relative z-10 shrink-0">{menu}</div> : null}
    </div>
  );
}

// ─── Roles list ────────────────────────────────────────────────────────────

function RolesSection({ accountId, canManage, rbacEnabled }: RolesTabProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tRoles = useTranslations('workspaces.roles');
  const [dialog, setDialog] = useState<
    | { mode: 'create'; prefill: RolePrefill | null }
    | { mode: 'edit' | 'view'; role: IamRole }
    | null
  >(null);
  const [deleteTarget, setDeleteTarget] = useState<IamRole | null>(null);

  const rolesQuery = useQuery({
    queryKey: ['iam-roles', accountId],
    queryFn: () => listRoles(accountId),
    staleTime: 30_000,
  });

  // Member and Manager are the only project roles (owner decision 2026-08-18);
  // the engine no longer has an `editor` built-in, so the API list is the list.
  const roles = rolesQuery.data ?? [];

  function openCreate(prefill: RolePrefill | null) {
    setDialog({ mode: 'create', prefill });
  }

  // `RolesTab` renders this only with the `rbac` entitlement, so the
  // button never needs a disabled, upsold twin.
  const newRoleButton = canManage && (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => openCreate(null)}
      className="text-muted-foreground hover:text-foreground gap-1.5"
    >
      <Plus />
      {tI18nComplete.raw('text500f2f9d3956')}
    </Button>
  );

  // One header — "Roles · N" + New role — in every state, so the primary
  // action never disappears while the list loads or fails. Non-row states
  // ride inside the list as a single item rather than duplicating the header
  // markup around them.
  const settled = !rolesQuery.isLoading && !rolesQuery.isError;

  return (
    <div className="space-y-4">
      <RoleCard
        header={
          settled ? tRoles('count', { count: roles.length }) : tI18nComplete.raw('textc25337055464')
        }
        action={newRoleButton || undefined}
      >
        {rolesQuery.isError ? (
          <div className="px-4 py-6">
            <ErrorState
              size="sm"
              title={tI18nComplete.raw('text9813c7409f4b')}
              description={(rolesQuery.error as Error)?.message}
              action={
                <Button variant="outline" size="sm" onClick={() => rolesQuery.refetch()}>
                  {tI18nComplete.raw('text942087cc2d41')}
                </Button>
              }
            />
          </div>
        ) : rolesQuery.isLoading ? (
          Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex h-14 items-center gap-3 px-4">
              <Skeleton className="h-4 w-40" />
            </div>
          ))
        ) : roles.length === 0 ? (
          <div className="px-4 py-6">
            <SettingsEmpty action={newRoleButton}>{tI18nComplete.raw('text7ff860eb111a')}</SettingsEmpty>
          </div>
        ) : (
          roles.map((role) => (
            <RoleRow
              key={role.role_id}
              accountId={accountId}
              role={role}
              canManage={canManage}
              rbacEnabled={rbacEnabled}
              onEdit={() => setDialog({ mode: 'edit', role })}
              onView={() => setDialog({ mode: 'view', role })}
              onDelete={() => setDeleteTarget(role)}
              onDuplicate={(prefill) => openCreate(prefill)}
            />
          ))
        )}
      </RoleCard>

      {dialog && (
        <RoleDialog
          key={dialog.mode === 'create' ? 'create' : `${dialog.mode}:${dialog.role.role_id}`}
          {...dialog}
          accountId={accountId}
          open={true}
          onOpenChange={(o) => {
            if (!o) setDialog(null);
          }}
        />
      )}

      {deleteTarget && (
        <DeleteRoleConfirm
          accountId={accountId}
          role={deleteTarget}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}

function RoleRow({
  accountId,
  role,
  canManage,
  rbacEnabled,
  onEdit,
  onView,
  onDelete,
  onDuplicate,
}: {
  accountId: string;
  role: IamRole;
  canManage: boolean;
  rbacEnabled: boolean;
  onEdit: () => void;
  onView: () => void;
  onDelete: () => void;
  onDuplicate: (prefill: RolePrefill) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const isCustom = !role.is_system;
  const queryClient = useQueryClient();
  const [duplicating, setDuplicating] = useState(false);

  const usageQuery = useQuery({
    queryKey: ['iam-role-usage', accountId, role.role_id],
    queryFn: () => getRoleUsage(accountId, role.role_id),
    staleTime: 30_000,
    enabled: isCustom,
  });

  // "You will see what they can do and what they can't" — at a glance, not
  // just after opening Edit. Fetched for every role, built-in included (the
  // same call `handleDuplicate` below already proves works for both); shares
  // its cache key with the edit/view dialog's own `permsQuery`, so opening
  // either after this resolves is instant, not a second round-trip.
  const permsQuery = useQuery({
    queryKey: ['iam-role-permissions', accountId, role.role_id],
    queryFn: () => getRolePermissions(accountId, role.role_id),
    staleTime: 30_000,
  });

  async function handleDuplicate() {
    setDuplicating(true);
    try {
      const perms = await queryClient.fetchQuery({
        queryKey: ['iam-role-permissions', accountId, role.role_id],
        queryFn: () => getRolePermissions(accountId, role.role_id),
        staleTime: 30_000,
      });
      onDuplicate({
        name: `${role.name} copy`,
        resourceType: role.resource_type,
        actions: perms.actions,
      });
    } catch (err) {
      errorToast((err as Error)?.message || tI18nComplete.raw('textb641eac15b51'));
    } finally {
      setDuplicating(false);
    }
  }

  // "What can this role do?" never requires permission to change it, so
  // View capabilities is an inline button on every row (`actions` below), not
  // a kebab item. Everything that writes sits behind `canManage`, and behind
  // `rbacEnabled` on top of that when the backend would 402 (delete is never
  // entitlement-gated — cleanup is always allowed).
  const kebab: KebabItem[] = [
    {
      label: tI18nComplete.raw('text08138c207246'),
      icon: <Eye className="size-3.5" />,
      onSelect: onView,
    },
  ];
  if (canManage && isCustom) {
    kebab.push({
      label: tI18nComplete.raw('text464c4ffd019e'),
      icon: <PencilSimpleIcon className="size-3.5" />,
      onSelect: onEdit,
      disabled: !rbacEnabled,
      hint: rbacEnabled ? undefined : RBAC_UPSELL_MESSAGE,
    });
    kebab.push({
      label: tI18nComplete.raw('textac18d11a2f26'),
      icon: <Trash2 className="size-3.5" />,
      onSelect: onDelete,
      variant: 'destructive',
      separated: true,
    });
  }
  if (canManage && !isCustom) {
    // "Duplicate" is the documented path to "manager minus X".
    kebab.push({
      label: tI18nComplete.raw('text02cdaabfca80'),
      icon: <Copy className="size-3.5" />,
      onSelect: handleDuplicate,
      disabled: !rbacEnabled,
      hint: rbacEnabled ? undefined : RBAC_UPSELL_MESSAGE,
    });
  }

  const capabilityLabel = permsQuery.isError
    ? tI18nComplete.raw('textc75e59f5d748')
    : permsQuery.isLoading
      ? tI18nComplete.raw('text58423a0108ea')
      : tI18nComplete('textcd6f79740e17', { count: permsQuery.data?.actions.length ?? 0 });

  // A built-in role is described by the SHARED descriptor, not by whatever
  // prose the API row happens to carry — the Roles list, the role Select and
  // the Help page must read identically. (`user` is the project floor role's
  // API key; the descriptor calls it `member`.)
  const descriptor = isCustom
    ? undefined
    : builtinRoleDescriptor(
        role.resource_type === 'account' ? 'account' : 'project',
        (role.key === 'user' ? 'member' : role.key) as AccountRole | ProjectRole,
        tI18nComplete,
      );
  // Same rule for the NAME: the API calls the project floor role
  // "Member (read + run)", the select and the Help page call it "Member".
  // One name per role, everywhere.
  const title = descriptor?.label ?? role.name;
  const description = isCustom ? role.description : (descriptor?.summary ?? role.description);

  const usageLabel = !isCustom
    ? null
    : usageQuery.isError
      ? tI18nComplete.raw('textd1e588d764a4')
      : usageQuery.isLoading
        ? tI18nComplete.raw('text66cbb5dfa6cf')
        : tI18nComplete('text56c316b0bde4', { value0: usageQuery.data?.policy_count ?? 0 });

  return (
    <RoleLine
      title={title}
      tag={
        role.is_system ? (
          <Hint label={tI18nComplete.raw('textc333cb48148a')} side="top">
            <span>{tI18nComplete.raw('text1f43948106d1')}</span>
          </Hint>
        ) : (
          tI18nComplete.raw('text494ca78f7374')
        )
      }
      meta={
        <span title={description ?? undefined}>
          {capabilityLabel}
          {usageLabel ? ` · ${usageLabel}` : null}
        </span>
      }
      scope={
        role.resource_type === 'account'
          ? tI18nComplete.raw('text7e1b0d5641f2')
          : tI18nComplete.raw('text985959785319')
      }
      onOpen={onView}
      menu={<RowKebab items={kebab} label={tI18nComplete('text33da220b1a34', { value0: title })} />}
      pending={duplicating}
    />
  );
}

// ─── Create / edit dialog (capability matrix) ───────────────────────────────

const KEY_RE = /^[a-z0-9_]{2,64}$/;

/** The create dialog's key auto-generation: the name as a URL-safe key.
 *  Exported for the dialog's key tests. */
export function slugifyKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

/** Create carries an optional duplicate-prefill and no role; edit and view
 *  always carry the role they open. The union turns the impossible states — an
 *  edit with no role, a create with one — into compile errors instead of
 *  non-null assertions at every use. 'view' is read-only — everyone gets it
 *  (including non-managers and on built-in roles), not just people who can
 *  edit: "What can this role actually do?" should never require permission to
 *  change it. */
export type RoleDialogProps =
  | {
      accountId: string;
      mode: 'create';
      prefill?: RolePrefill | null;
      open: boolean;
      onOpenChange: (o: boolean) => void;
    }
  | {
      accountId: string;
      mode: 'edit' | 'view';
      role: IamRole;
      open: boolean;
      onOpenChange: (o: boolean) => void;
    };

function RoleDialog(props: RoleDialogProps) {
  const { accountId, open, onOpenChange } = props;
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();
  const isView = props.mode === 'view';
  const isEdit = props.mode === 'edit';
  // Both edit and view load the role's existing grant set into the matrix —
  // view just never lets it change.
  const hasExistingRole = props.mode !== 'create';
  const role = props.mode === 'create' ? undefined : props.role;
  const prefill = props.mode === 'create' ? props.prefill : undefined;

  const [name, setName] = useState(role?.name ?? prefill?.name ?? '');
  const [keyValue, setKeyValue] = useState(role?.key ?? (prefill ? slugifyKey(prefill.name) : ''));
  const keyTouched = useRef(isEdit);
  const [description, setDescription] = useState(role?.description ?? '');
  const [resourceType, setResourceType] = useState<ResourceType>(
    role?.resource_type ?? prefill?.resourceType ?? 'project',
  );
  const [selected, setSelected] = useState<Set<string>>(() => new Set(prefill?.actions ?? []));

  // The permission CATALOG — action, area, level, implies, delegable. The
  // matrix builds its whole table from this; nothing about the grouping or the
  // implication rules lives in the client any more.
  const actionsQuery = useQuery({
    queryKey: ['iam-permissions', accountId],
    queryFn: () => listPermissions(accountId),
    staleTime: 30_000,
  });

  // Pre-fill the matrix selection for an edit OR a view — both read the
  // role's existing grant set, view just never writes it back.
  const permsQuery = useQuery({
    queryKey: ['iam-role-permissions', accountId, role?.role_id],
    queryFn: () => {
      // `enabled` gates the fetch but is not a type guard: narrow explicitly.
      if (!role) throw new Error('Role permissions need the role they load');
      return getRolePermissions(accountId, role.role_id);
    },
    staleTime: 30_000,
    enabled: hasExistingRole,
  });

  // Seed selected from loaded permissions once the query resolves. Keyed on
  // the resolved data so we never toggle against a not-yet-seeded set.
  useEffect(() => {
    if (hasExistingRole && permsQuery.data) {
      setSelected(new Set(permsQuery.data.actions));
    }
  }, [hasExistingRole, permsQuery.data]);

  const keyValid = KEY_RE.test(keyValue);
  const nameValid = name.trim().length > 0;

  function handleNameChange(value: string) {
    setName(value);
    if (!isEdit && !keyTouched.current) {
      setKeyValue(slugifyKey(value));
    }
  }

  const createMutation = useMutation({
    mutationFn: () =>
      createRole(accountId, {
        key: keyValue,
        name: name.trim(),
        description: description.trim() || undefined,
        resourceType,
        actions: [...selected],
      }),
    onSuccess: () => {
      successToast(tI18nComplete.raw('text4b36ce9864db'));
      queryClient.invalidateQueries({ queryKey: ['iam-roles', accountId] });
      onOpenChange(false);
    },
    onError: (err: Error) => errorToast(err.message || tI18nComplete.raw('textc49c15ddba4b')),
  });

  const updateMutation = useMutation({
    mutationFn: async () => {
      // The submit button only exists in edit mode, which always carries the
      // role — narrowed here so this callback cannot compile against a create
      // dialog.
      if (!role) throw new Error('Edit needs the role it opens');
      const nameChanged = name.trim() !== role.name;
      const descChanged = (description.trim() || null) !== (role.description ?? null);
      if (nameChanged || descChanged) {
        await updateRole(accountId, role.role_id, {
          name: name.trim(),
          description: description.trim() || null,
        });
      }
      await updateRolePermissions(accountId, role.role_id, [...selected]);
    },
    onSuccess: () => {
      successToast(tI18nComplete.raw('texta172f7fb3563'));
      // A role's PERMISSION SET changed, so every verdict for every principal
      // holding it moved. Nothing here can enumerate them — bust the account.
      void invalidatePermissionProbes(queryClient, { accountId });
      queryClient.invalidateQueries({ queryKey: ['iam-roles', accountId] });
      queryClient.invalidateQueries({
        queryKey: ['iam-role-permissions', accountId, role?.role_id],
      });
      onOpenChange(false);
    },
    onError: (err: Error) => errorToast(err.message || tI18nComplete.raw('texte4143613f121')),
  });

  const mutation = isEdit ? updateMutation : createMutation;
  const isPending = mutation.isPending;
  const matrixLoading = actionsQuery.isLoading || (hasExistingRole && permsQuery.isLoading);
  const matrixError = actionsQuery.isError || (hasExistingRole && permsQuery.isError);
  // The matrix only mounts once the catalog AND (in edit/view) the role's own
  // grant set have resolved, so an admin never toggles against a not-yet-seeded
  // set. View mode renders it disabled.

  const submitDisabled =
    isPending || !nameValid || (!isEdit && !keyValid) || matrixLoading || matrixError;

  return (
    <Sheet open={open} onOpenChange={(o) => !isPending && onOpenChange(o)}>
      {/* A side sheet, not a modal: the capability matrix is long, and the
          sheet gives it the full window height while the roles list stays
          in view beside it. */}
      <SheetContent side="right" className="w-full gap-0 sm:max-w-2xl md:w-full">
        <SheetHeader className="pr-10">
          <SheetTitle>
            {isView
              ? tI18nComplete.raw('text3dc32dfa31f9')
              : isEdit
                ? tI18nComplete.raw('texte2afdd4eef04')
                : tI18nComplete.raw('text500f2f9d3956')}
          </SheetTitle>
          <SheetDescription>
            {isView
              ? tI18nComplete('text749f923c962d', {
                  value0: role?.name ?? tI18nComplete.raw('texte73679634b64'),
                })
              : tI18nComplete.raw('text7c30649a46d8')}
          </SheetDescription>
        </SheetHeader>

        {/* One vertical scroller, no bar: the edges fade while there is more
            to read. `-mx-2 px-2` gives focus rings room inside the clip, and
            `overflow-x-hidden` keeps the sheet from ever scrolling sideways. */}
        <FadedScrollArea
          fadeMode="mask"
          fadeSize="8"
          rootClassName="-mx-2 min-h-0 flex-1"
          className="flex flex-col gap-4 overflow-x-hidden px-2 py-5 *:w-full"
        >
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="role-name">{tI18nComplete.raw('textdcd1d5223f73')}</Label>
              <Input
                id="role-name"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder={tI18nComplete.raw('text5cb975ae5c6b')}
                disabled={isPending || isView}
                autoFocus={!isView}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="role-key">{tI18nComplete.raw('text99a52df3ff3d')}</Label>
              <Input
                id="role-key"
                value={keyValue}
                onChange={(e) => {
                  keyTouched.current = true;
                  setKeyValue(e.target.value);
                }}
                placeholder={tI18nComplete.raw('textb96d63115850')}
                disabled={isPending || isEdit || isView}
                className="font-mono"
              />
              {!isEdit && !isView && keyValue.length > 0 && !keyValid && (
                <p className="text-destructive text-xs">{tI18nComplete.raw('textc949fc224fb5')}</p>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="role-description">{tI18nComplete.raw('textf6cbe2f0c1f8')}</Label>
            <Textarea
              id="role-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={isPending || isView}
            />
          </div>

          {/* Half width, in the Name column: every field on the sheet starts
              on one of the same two column edges. */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="role-resource-type">{tI18nComplete.raw('text6687458beee5')}</Label>
              <Select
                value={resourceType}
                onValueChange={(v) => {
                  setResourceType(v as ResourceType);
                  if (!isEdit) setSelected(new Set());
                }}
                disabled={isPending || isEdit || isView}
              >
                <SelectTrigger id="role-resource-type" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="project">{tI18nComplete.raw('text985959785319')}</SelectItem>
                  <SelectItem value="account">{tI18nComplete.raw('text7e1b0d5641f2')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {matrixError ? (
            <div className="space-y-2">
              <Label>{tI18nComplete.raw('text9460f16ac9b5')}</Label>
              <div className="bg-popover rounded-md border px-4 py-3">
                <ErrorState
                  size="sm"
                  title={tI18nComplete.raw('text72934bcb9486')}
                  description={((actionsQuery.error || permsQuery.error) as Error)?.message}
                  action={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        actionsQuery.refetch();
                        if (hasExistingRole) permsQuery.refetch();
                      }}
                    >
                      {tI18nComplete.raw('text942087cc2d41')}
                    </Button>
                  }
                />
              </div>
            </div>
          ) : matrixLoading ? (
            <div className="space-y-2">
              <Label>{tI18nComplete.raw('text9460f16ac9b5')}</Label>
              <Skeleton className="h-64 w-full rounded-md" />
            </div>
          ) : (
            <RoleCapabilityMatrix
              scope={resourceType === 'account' ? 'account' : 'project'}
              permissions={actionsQuery.data}
              selected={selected}
              onChange={setSelected}
              disabled={isView || isPending}
            />
          )}
        </FadedScrollArea>

        {/* View mode has no footer: the header's close button is the only
            way out, so there is no second Close. */}
        {!isView ? (
          <SheetFooter className="sm:justify-between">
            <Button
              type="button"
              variant="outline-ghost"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              {tI18nComplete.raw('text19766ed6ccb2')}
            </Button>
            <Button onClick={() => mutation.mutate()} disabled={submitDisabled} className="gap-1.5">
              {isPending && <Loading className="size-4 shrink-0" />}
              {isEdit
                ? tI18nComplete.raw('textdd0ae7a5cbcf')
                : tI18nComplete.raw('text221163d6e73f')}
            </Button>
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

// ─── Delete ─────────────────────────────────────────────────────────────────

function DeleteRoleConfirm({
  accountId,
  role,
  onClose,
}: {
  accountId: string;
  role: IamRole;
  onClose: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();

  const usageQuery = useQuery({
    queryKey: ['iam-role-usage', accountId, role.role_id],
    queryFn: () => getRoleUsage(accountId, role.role_id),
    staleTime: 30_000,
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteRole(accountId, role.role_id),
    onSuccess: () => {
      successToast(tI18nComplete.raw('textccc3a7846d02'));
      void invalidatePermissionProbes(queryClient, { accountId });
      queryClient.invalidateQueries({ queryKey: ['iam-roles', accountId] });
      onClose();
    },
    onError: (err: Error) => errorToast(err.message || tI18nComplete.raw('texta96e1f43f497')),
  });

  const count = usageQuery.data?.policy_count ?? 0;
  const policies = count === 1 ? 'policy' : 'policies';

  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={tI18nComplete.raw('textac18d11a2f26')}
      description={tI18nComplete('text8295f8601ed8', { value0: count, value1: policies })}
      confirmLabel={tI18nComplete.raw('texte2d0a54968ea')}
      confirmVariant="destructive"
      isPending={deleteMutation.isPending}
      onConfirm={() => deleteMutation.mutate()}
    />
  );
}
