'use client';

import { CheckIcon as Check, PlusIcon as Plus, QrCodeIcon as QrCode, XIcon as X } from '@phosphor-icons/react';
import { Copy } from '../../icons/copy';
import { ConnectorApprovalPendingError, runConnector } from '@kortix/sdk';
import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Textarea } from '../../primitives/textarea';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { useCopy } from '../../internal/hooks/use-copy';

/** One item as Kortix Vault's `list_items` names it: never a secret. */
export interface VaultItemView {
  id: string;
  label: string;
  issuer: string | null;
  login: string | null;
  urls: string[];
  has_password: boolean;
  has_note: boolean;
  secret_fields: string[];
  key: { type: 'totp' | 'hotp'; digits: number; period?: number } | null;
  recovery_codes_left: number;
}

interface FieldRow {
  name: string;
  value: string;
  /** Stored already: an empty value keeps it, `removed` deletes it. */
  stored: boolean;
  removed: boolean;
}

interface Draft {
  site: string;
  /** The name of a note with no site. */
  name: string;
  login: string;
  password: string;
  note: string;
  fields: FieldRow[];
  /** A setup key or an otpauth:// link. */
  keyText: string;
  /** A QR code image as a data: URL, and its file name. */
  qr: { dataUrl: string; fileName: string } | null;
  recoveryCodes: string;
  removeKey: boolean;
}

const emptyDraft = (item: VaultItemView | null): Draft => ({
  site: item?.issuer ?? '',
  name: item && !item.issuer ? item.label : '',
  login: item?.login ?? '',
  password: '',
  note: '',
  fields: (item?.secret_fields ?? []).map((name) => ({ name, value: '', stored: true, removed: false })),
  keyText: '',
  qr: null,
  recoveryCodes: '',
  removeKey: false,
});

/** A site field holding a URL or a domain goes in as `url`; anything else names the site. */
const siteArgs = (site: string) => (/^[a-z][a-z0-9+.-]*:\/\/|^[\w-]+(\.[\w-]+)+(\/|$)/i.test(site) ? { url: site } : { issuer: site });

/** Recovery codes as people paste them: one per line or comma-separated. A code may hold a space (Google's do). */
const parseCodes = (text: string) => text.split(/[\n,]+/).map((c) => c.trim()).filter(Boolean);

/** 2FA codes read in two groups: 123 456. */
const groupCode = (code: string) => (code.length >= 6 ? `${code.slice(0, Math.ceil(code.length / 2))} ${code.slice(Math.ceil(code.length / 2))}` : code);

const QR_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Add or change one item in a vault account: its login, its two-factor key
 * and recovery codes, its note and secret fields. Every secret is write-only:
 * the dialog never reads one back. Adding a two-factor key shows the current
 * code once, because a site asks for one to finish turning two-factor on.
 */
export function VaultItemDialog({
  projectId,
  slug,
  account,
  vaultLabel,
  item,
  open,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  slug: string;
  /** The vault account every call runs in (a connection id). */
  account: string;
  vaultLabel: string;
  /** The item to change; null adds a new one. */
  item: VaultItemView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations('connectorPages');
  // The panel mounts this dialog fresh for every open: typed secrets never outlive it.
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(item));
  const [tab, setTab] = useState('login');
  const [pending, setPending] = useState(false);
  /** The code to finish a two-factor setup, shown once after the key is stored. */
  const [setupCode, setSetupCode] = useState<{ code: string; expiresAt: number | null } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);


  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const editing = item !== null;
  const keyGiven = draft.keyText.trim() !== '' || draft.qr !== null;
  const codes = parseCodes(draft.recoveryCodes);
  const site = draft.site.trim();
  const name = draft.name.trim();
  // A login names its site; a note with no site needs a name.
  const canSave = !pending && (editing || site !== '' || (name !== '' && (draft.note.trim() !== '' || draft.fields.some((f) => f.name.trim() && f.value))));

  const readQr = (file: File | undefined) => {
    if (!file) return;
    if (file.size > QR_MAX_BYTES) return errorToast(t('vaultQrTooLarge'));
    const reader = new FileReader();
    reader.onload = () => set({ qr: { dataUrl: String(reader.result), fileName: file.name }, keyText: '' });
    reader.readAsDataURL(file);
  };

  const save = async () => {
    setPending(true);
    try {
      const fields: Record<string, string> = {};
      for (const f of draft.fields) {
        const key = f.name.trim();
        if (!key) continue;
        if (f.removed) fields[key] = '';
        else if (f.value) fields[key] = f.value;
      }
      const saved = await runConnector<{ id: string; result: 'added' | 'updated' }>(projectId, slug, 'save_item', {
        ...(item ? { id: item.id } : {}),
        ...(site && site !== item?.issuer ? siteArgs(site) : {}),
        ...(!site && name && name !== item?.label ? { label: name } : {}),
        ...(draft.login.trim() && draft.login.trim() !== item?.login ? { login: draft.login.trim() } : {}),
        ...(draft.password ? { password: draft.password } : {}),
        ...(draft.note.trim() ? { secure_note: draft.note } : {}),
        ...(Object.keys(fields).length ? { secret_fields: fields } : {}),
      }, { account });
      const id = saved.id;
      let code: { code: string; expiresAt: number | null } | null = null;
      if (draft.removeKey && item?.key) {
        await runConnector(projectId, slug, 'remove_key', { id }, { account });
      } else if (keyGiven) {
        const text = draft.keyText.trim();
        const added = await runConnector<{ caller_only?: { code?: string }; expires_in_seconds?: number }>(projectId, slug, 'add_key', {
          id,
          ...(draft.qr ? { qr_image: draft.qr.dataUrl } : /^otpauth:/i.test(text) ? { uri: text } : { secret: text }),
        }, { account });
        if (added.caller_only?.code) {
          code = { code: added.caller_only.code, expiresAt: added.expires_in_seconds ? Date.now() + added.expires_in_seconds * 1000 : null };
        }
      }
      if (codes.length > 0 && !(draft.removeKey && item?.key)) {
        await runConnector(projectId, slug, 'save_recovery_codes', { id, recovery_codes: codes }, { account });
      }
      onSaved();
      successToast(t(saved.result === 'updated' ? 'vaultUpdated' : 'vaultSaved', { vault: vaultLabel }));
      if (code) setSetupCode(code);
      else onOpenChange(false);
    } catch (error) {
      if (error instanceof ConnectorApprovalPendingError) {
        infoToast(t('vaultPendingApproval'));
        onOpenChange(false);
      } else {
        errorToast(error instanceof Error ? error.message : String(error));
      }
      onSaved();
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-lg">
        {setupCode ? (
          <SetupCodeStep code={setupCode} onDone={() => onOpenChange(false)} />
        ) : (
          <>
            <ModalHeader>
              <ModalTitle>{editing ? t('vaultEditTitle', { label: item.label }) : t('vaultAddTitle', { vault: vaultLabel })}</ModalTitle>
              <ModalDescription>{editing ? t('vaultEditDescription') : t('vaultAddDescription')}</ModalDescription>
            </ModalHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (canSave) void save();
              }}
              autoComplete="off"
            >
              <Tabs value={tab} onValueChange={setTab}>
                {/* Outside the scrolling body, so the scroll area never clips the tab bar. */}
                <div className="px-5 pb-4">
                  <TabsList variant="segmented" className="w-full" aria-label={t('vaultTabsLabel')}>
                    <TabsTrigger value="login">{t('vaultTabLogin')}</TabsTrigger>
                    <TabsTrigger value="twofa">{t('vaultTabTwoFactor')}</TabsTrigger>
                    <TabsTrigger value="more">{t('vaultTabNoteFields')}</TabsTrigger>
                  </TabsList>
                </div>
                <ModalBody className="max-h-[60vh] overflow-y-auto">

                  <TabsContent value="login">
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="vault-site">{t('vaultSite')}</FieldLabel>
                        <Input id="vault-site" value={draft.site} placeholder={t('vaultSitePlaceholder')} onChange={(e) => set({ site: e.target.value })} autoFocus />
                        <FieldDescription>{t('vaultSiteHint')}</FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="vault-login">{t('vaultLogin')}</FieldLabel>
                        <Input id="vault-login" value={draft.login} placeholder={t('vaultLoginPlaceholder')} onChange={(e) => set({ login: e.target.value })} />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="vault-password">{t('vaultPassword')}</FieldLabel>
                        <Input
                          id="vault-password"
                          type="password"
                          autoComplete="new-password"
                          value={draft.password}
                          placeholder={item?.has_password ? t('vaultKeepPassword') : undefined}
                          onChange={(e) => set({ password: e.target.value })}
                        />
                      </Field>
                    </FieldGroup>
                  </TabsContent>

                  <TabsContent value="twofa">
                    <FieldGroup>
                      {item?.key ? (
                        <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                          <span className="text-sm">
                            {draft.removeKey
                              ? t('vaultTwoFactorRemoving')
                              : t(item.key.type === 'hotp' ? 'vaultTwoFactorOnCounter' : 'vaultTwoFactorOnTime', { digits: item.key.digits })}
                          </span>
                          <Button type="button" size="sm" variant="ghost" onClick={() => set({ removeKey: !draft.removeKey, keyText: '', qr: null })}>
                            {draft.removeKey ? t('vaultUndo') : t('vaultRemoveTwoFactor')}
                          </Button>
                        </div>
                      ) : null}
                      {draft.removeKey ? null : (
                        <>
                          <Field>
                            <FieldLabel htmlFor="vault-key">{item?.key ? t('vaultReplaceKey') : t('vaultSetupKey')}</FieldLabel>
                            <Input
                              id="vault-key"
                              value={draft.keyText}
                              placeholder={t('vaultSetupKeyPlaceholder')}
                              disabled={draft.qr !== null}
                              onChange={(e) => set({ keyText: e.target.value })}
                            />
                            <FieldDescription>{t('vaultSetupKeyHint')}</FieldDescription>
                          </Field>
                          <div className="flex items-center gap-2">
                            <input
                              ref={fileRef}
                              type="file"
                              accept="image/*"
                              className="hidden"
                              onChange={(e) => {
                                readQr(e.target.files?.[0]);
                                e.target.value = '';
                              }}
                            />
                            {draft.qr ? (
                              <>
                                <span className="text-muted-foreground min-w-0 truncate text-sm">{draft.qr.fileName}</span>
                                <Button type="button" size="icon-sm" variant="ghost" aria-label={t('vaultClearQr')} onClick={() => set({ qr: null })}>
                                  <X className="size-4" />
                                </Button>
                              </>
                            ) : (
                              <Button type="button" size="sm" variant="outline" onClick={() => fileRef.current?.click()} disabled={draft.keyText.trim() !== ''}>
                                <QrCode className="size-4" />
                                {t('vaultUploadQr')}
                              </Button>
                            )}
                          </div>
                          <Field>
                            <FieldLabel htmlFor="vault-codes">{t('vaultRecoveryCodesLabel')}</FieldLabel>
                            <Textarea
                              id="vault-codes"
                              rows={4}
                              value={draft.recoveryCodes}
                              placeholder={t('vaultRecoveryCodesPlaceholder')}
                              onChange={(e) => set({ recoveryCodes: e.target.value })}
                            />
                            <FieldDescription>
                              {item && item.recovery_codes_left > 0
                                ? t('vaultRecoveryCodesReplace', { count: item.recovery_codes_left })
                                : t('vaultRecoveryCodesHint')}
                            </FieldDescription>
                          </Field>
                        </>
                      )}
                    </FieldGroup>
                  </TabsContent>

                  <TabsContent value="more">
                    <FieldGroup>
                      {site ? null : (
                        // A note with no site is found by its name.
                        <Field>
                          <FieldLabel htmlFor="vault-name">{t('vaultName')}</FieldLabel>
                          <Input id="vault-name" value={draft.name} placeholder={t('vaultNamePlaceholder')} onChange={(e) => set({ name: e.target.value })} />
                          <FieldDescription>{t('vaultNameHint')}</FieldDescription>
                        </Field>
                      )}
                      <Field>
                        <FieldLabel htmlFor="vault-note">{t('vaultNote')}</FieldLabel>
                        <Textarea
                          id="vault-note"
                          rows={3}
                          value={draft.note}
                          placeholder={item?.has_note ? t('vaultKeepNote') : undefined}
                          onChange={(e) => set({ note: e.target.value })}
                        />
                      </Field>
                      <Field>
                        <FieldLabel>{t('vaultSecretFields')}</FieldLabel>
                        <div className="space-y-2">
                          {draft.fields.map((f, i) => (
                            <div key={i} className="flex items-center gap-2">
                              <Input
                                aria-label={t('vaultFieldName')}
                                value={f.name}
                                placeholder={t('vaultFieldNamePlaceholder')}
                                disabled={f.stored}
                                className="w-2/5"
                                onChange={(e) => set({ fields: draft.fields.map((g, j) => (j === i ? { ...g, name: e.target.value } : g)) })}
                              />
                              <Input
                                aria-label={t('vaultFieldValue', { name: f.name || '…' })}
                                type="password"
                                autoComplete="new-password"
                                value={f.value}
                                disabled={f.removed}
                                placeholder={f.removed ? t('vaultFieldRemoving') : f.stored ? t('vaultKeepValue') : undefined}
                                className="flex-1"
                                onChange={(e) => set({ fields: draft.fields.map((g, j) => (j === i ? { ...g, value: e.target.value } : g)) })}
                              />
                              <Button
                                type="button"
                                size="icon-sm"
                                variant="ghost"
                                aria-label={f.removed ? t('vaultUndo') : t('vaultRemoveField', { name: f.name || '…' })}
                                onClick={() =>
                                  set({
                                    fields: f.stored
                                      ? draft.fields.map((g, j) => (j === i ? { ...g, removed: !g.removed, value: '' } : g))
                                      : draft.fields.filter((_, j) => j !== i),
                                  })
                                }
                              >
                                {f.removed ? <Check className="size-4" /> : <X className="size-4" />}
                              </Button>
                            </div>
                          ))}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => set({ fields: [...draft.fields, { name: '', value: '', stored: false, removed: false }] })}
                          >
                            <Plus className="size-4" />
                            {t('vaultAddField')}
                          </Button>
                        </div>
                        <FieldDescription>{t('vaultSecretFieldsHint')}</FieldDescription>
                      </Field>
                    </FieldGroup>
                  </TabsContent>
                </ModalBody>
              </Tabs>
              <ModalFooter className="sm:justify-between">
                <Button type="button" variant="outline-ghost" onClick={() => onOpenChange(false)} disabled={pending}>
                  {t('vaultCancel')}
                </Button>
                <Button type="submit" disabled={!canSave}>
                  {pending ? <Loading className="size-4 shrink-0" /> : null}
                  {t('vaultSave')}
                </Button>
              </ModalFooter>
            </form>
          </>
        )}
      </ModalContent>
    </Modal>
  );
}

/** The code a site asks for to finish turning two-factor on, once, with the seconds it has left. */
function SetupCodeStep({ code, onDone }: { code: { code: string; expiresAt: number | null }; onDone: () => void }) {
  const t = useTranslations('connectorPages');
  const { copied, copy } = useCopy();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!code.expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [code.expiresAt]);
  const left = code.expiresAt ? Math.max(0, Math.ceil((code.expiresAt - now) / 1000)) : null;
  return (
    <>
      <ModalHeader>
        <ModalTitle>{t('vaultSetupCodeTitle')}</ModalTitle>
        <ModalDescription>{t('vaultSetupCodeDescription')}</ModalDescription>
      </ModalHeader>
      <ModalBody>
        <div className="flex items-center justify-between gap-3 rounded-md border px-4 py-3">
          <span className="font-mono text-2xl tracking-widest" data-testid="vault-setup-code">
            {groupCode(code.code)}
          </span>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={t('vaultCopyCode')} onClick={() => copy(code.code)}>
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          </Button>
        </div>
        <p className="text-muted-foreground mt-2 text-xs">
          {left === null ? t('vaultSetupCodeCounter') : left > 0 ? t('vaultSetupCodeExpires', { seconds: left }) : t('vaultSetupCodeExpired')}
        </p>
      </ModalBody>
      <ModalFooter>
        <Button type="button" onClick={onDone}>
          {t('vaultDone')}
        </Button>
      </ModalFooter>
    </>
  );
}
