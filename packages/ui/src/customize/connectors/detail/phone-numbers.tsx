'use client';

/**
 * Phone numbers as ACCOUNTS on the `kortix_phone` connector profile. One
 * profile, many numbers: each number is an account with a name, an owner
 * (you only, or shared) and a default, like every other connector's
 * accounts, so which agent may use which number is the standard account
 * access. What only a phone number adds lives here: the "Add number" dialog
 * (the standard account fields, then a number Kortix buys or one of your own
 * Telnyx account), its settings (what a call does, who reaches the agent,
 * who the agent may contact first), and the Phone hero that counts them.
 */

import { CaretRightIcon } from '@phosphor-icons/react';
import { getProjectDetail } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { grantConnectionAccess } from '../../../access/access/access-dialog-share';
import { useLocale, useTranslations } from '../../../i18n';
import {
  type PhoneNumber,
  useAddPhoneNumber,
  useAvailablePhoneNumbers,
  usePhoneNumbers,
  useUpdatePhoneNumber,
} from '../../../internal/hooks/channels/use-phone-numbers';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription } from '../../../primitives/alert';
import { Button } from '../../../primitives/button';
import { Field } from '../../../primitives/field';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import Loading from '../../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';
import { RadioGroup, RadioGroupItem } from '../../../primitives/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../primitives/select';
import { Textarea } from '../../../primitives/textarea';
import { errorToast, successToast } from '../../../primitives/toast';
import { UiLink as Link } from '../../../providers/ui-provider';
import { AddAccountFields } from '../../sections/add-account-fields';
import { ChannelDeliveryFailure } from '../../sections/component/channel-delivery-failure';
import { ChannelHeroFrame, ChannelHeroStatus } from '../../sections/component/channel-hero-frame';
import { PhoneTextMock } from '../../sections/component/channel-mocks';
import {
  newAccountGrantees,
  newAccountLabelTaken,
  type NewAccountDraft,
} from '../../sections/view/connector-connections';
import { proposeAccountLabel } from '../install/install';
import { connectorHref } from '../connector-routes';

/** The one connector profile every number is an account on. */
export const PHONE_CONNECTOR_SLUG = 'kortix_phone';

/** `+` then 8 to 15 digits: what the API accepts. Spaces, dashes, dots and parentheses are dropped first. */
export function toE164(value: string): string | null {
  const compact = value.trim().replace(/[\s().-]/g, '');
  if (!compact) return null;
  const withPlus = compact.startsWith('+') ? compact : compact.length === 10 ? `+1${compact}` : `+${compact}`;
  return /^\+[1-9]\d{7,14}$/.test(withPlus) ? withPlus : null;
}

/** "Kortix" or "Your Telnyx account": where a number lives and who bills it. */
export function PhoneNumberHome({ number }: { number: Pick<PhoneNumber, 'carrier_account'> }) {
  const t = useTranslations('phoneNumbers');
  return <span>{number.carrier_account === 'own' ? t('homeOwn') : t('homeManaged')}</span>;
}

/** What the account half of "Add number" needs: may the viewer share, and "Everyone in {project}". */
function useNumberAccountAccess(projectId: string) {
  const tSharing = useTranslations('accessSharing');
  const accountId = useProjectAccountId(projectId);
  const canManageConnections =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const projectQuery = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const projectName = projectQuery.data?.project?.name ?? '';
  const everyoneLabel = projectName ? tSharing('everyone', { project: projectName }) : tSharing('visibilityEveryone');
  return { accountId, canManageConnections, everyoneLabel };
}

/** Carrier prices are USD; credits pay them 1:1. */
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const EMPTY_DRAFT: NewAccountDraft = { label: '', audience: 'project', picked: { memberIds: [], groupIds: [] } };

type Source = 'managed' | 'own';
type NumberType = 'local' | 'toll_free';

/**
 * "Add number": the account's name and who can use it (`AddAccountFields`),
 * then the number: one Kortix buys (search, pick, add) or one of the
 * workspace's own Telnyx account (its key, and a number it holds or none to
 * buy one there). Picked people get the account shared with them after it
 * exists, like every connector's Add account.
 */
export function AddPhoneNumberDialog({
  projectId,
  open,
  onOpenChange,
  existing,
  managedAvailable,
  onAdded,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The profile's accounts, for a free name and the "already used" check. */
  existing: ReadonlyArray<{ label: string; owner_type: string }>;
  /** The server sells numbers on its own carrier account. */
  managedAvailable: boolean;
  onAdded: (number: PhoneNumber) => void;
}) {
  const t = useTranslations('phoneNumbers');
  const { accountId, canManageConnections, everyoneLabel } = useNumberAccountAccess(projectId);
  const add = useAddPhoneNumber();
  const [draft, setDraft] = useState<NewAccountDraft>(EMPTY_DRAFT);
  const [source, setSource] = useState<Source>('managed');
  const [country, setCountry] = useState('US');
  const [numberType, setNumberType] = useState<NumberType>('local');
  const [areaCode, setAreaCode] = useState('');
  // The carrier's price, paid 1:1 from credits: a person sees it before buying.
  const priceLine = (n: { monthly_cost?: number | null; upfront_cost?: number | null }) => {
    if (n.monthly_cost == null) return null;
    const monthly = USD.format(n.monthly_cost);
    return n.upfront_cost ? t('priceLine', { monthly, setup: USD.format(n.upfront_cost) }) : t('priceMonthly', { monthly });
  };
  const [search, setSearch] = useState<{ country: string; type: NumberType; area_code?: string; limit: number } | null>(null);
  const [picked, setPicked] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [ownNumber, setOwnNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  // Each opening starts from a free name and an empty search; a shared account needs the right to share.
  if (open && !opened) {
    setOpened(true);
    setDraft({
      ...EMPTY_DRAFT,
      audience: canManageConnections ? 'project' : 'private',
      label: proposeAccountLabel(t('defaultLabel'), existing.map((row) => row.label)),
    });
    setSource(managedAvailable ? 'managed' : 'own');
    setSearch(null);
    setPicked('');
    setApiKey('');
    setOwnNumber('');
    setAreaCode('');
    setError(null);
  }
  if (!open && opened) setOpened(false);

  const results = useAvailablePhoneNumbers(projectId, source === 'managed' ? search : null);
  const labelTaken = newAccountLabelTaken(draft, existing);
  const share = draft.audience === 'private' ? 'me' : 'project';
  const named =
    draft.label.trim().length > 0 &&
    !labelTaken &&
    (draft.audience !== 'members' || draft.picked.memberIds.length + draft.picked.groupIds.length > 0);
  const ownNumberE164 = ownNumber.trim() ? toE164(ownNumber) : null;
  const ready =
    named &&
    !add.isPending &&
    // A number need not be picked: without one, Kortix buys the cheapest available (in the area code, if one is given).
    (source === 'managed' ? true : apiKey.trim().length > 0 && (!ownNumber.trim() || ownNumberE164 !== null));

  const submit = () => {
    if (!ready) return;
    setError(null);
    add.mutate(
      {
        projectId,
        label: draft.label.trim(),
        share,
        ...(source === 'managed'
          ? picked
            ? { phone_number: picked, country, type: numberType }
            : { country, type: numberType, ...(areaCode ? { area_code: areaCode } : {}) }
          : {
              api_key: apiKey.trim(),
              ...(ownNumberE164 ? { phone_number: ownNumberE164 } : { country, type: numberType, ...(areaCode ? { area_code: areaCode } : {}) }),
            }),
      },
      {
        onSuccess: async (number) => {
          if (draft.audience === 'members' && accountId) {
            await grantConnectionAccess(accountId, projectId, number.connection_id, newAccountGrantees(draft.picked)).catch((e: Error) =>
              errorToast(e.message),
            );
          }
          successToast(t('added', { number: number.phone_number }));
          onAdded(number);
          onOpenChange(false);
        },
        onError: (e) => setError((e as Error).message),
      },
    );
  };

  const whereFields = (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field>
        <Label htmlFor="phone-country">{t('country')}</Label>
        <Select value={country} onValueChange={setCountry}>
          <SelectTrigger id="phone-country" size="md" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="US">US</SelectItem>
            <SelectItem value="CA">CA</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <Field>
        <Label htmlFor="phone-type">{t('typeLabel')}</Label>
        <Select value={numberType} onValueChange={(value) => setNumberType(value as NumberType)}>
          <SelectTrigger id="phone-type" size="md" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="local">{t('typeLocal')}</SelectItem>
            <SelectItem value="toll_free">{t('typeTollFree')}</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <Field>
        <Label htmlFor="phone-area-code">{t('areaCode')}</Label>
        <Input
          id="phone-area-code"
          inputMode="numeric"
          value={areaCode}
          onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, '').slice(0, 3))}
          placeholder={t('areaCodePlaceholder')}
        />
      </Field>
    </div>
  );

  return (
    <Modal open={open} onOpenChange={(next) => !add.isPending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-2xl">
        <ModalHeader>
          <ModalTitle>{t('addTitle')}</ModalTitle>
          <ModalDescription>{t('addDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[75vh] space-y-6 overflow-y-auto">
          <section className="space-y-4">
            <AddAccountFields
              projectId={projectId}
              value={draft}
              onChange={setDraft}
              labelTaken={labelTaken}
              canManageConnections={canManageConnections}
              accountId={accountId}
              everyoneLabel={everyoneLabel}
              hint={t('labelHint')}
              autoFocus
            />
          </section>
          {named ? (
            <section className="space-y-4">
              <RadioGroup aria-label={t('addTitle')} value={source} onValueChange={(next) => setSource(next as Source)} className="gap-1">
                {managedAvailable ? (
                  <RadioGroupItem value="managed" label={t('sourceManaged')} description={t('sourceManagedHint')} size="lg" />
                ) : null}
                <RadioGroupItem value="own" label={t('sourceOwn')} description={t('sourceOwnHint')} size="lg" />
              </RadioGroup>
              {source === 'managed' ? (
                <div className="space-y-3">
                  {whereFields}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setPicked('');
                      setSearch({ country, type: numberType, ...(areaCode ? { area_code: areaCode } : {}), limit: 8 });
                    }}
                  >
                    {results.isFetching ? <Loading className="size-4 shrink-0" /> : null}
                    {t('search')}
                  </Button>
                  {search ? null : <p className="text-muted-foreground text-xs">{t('autoPick')}</p>}
                  {search && results.data ? (
                    results.data.length > 0 ? (
                      <RadioGroup aria-label={t('pickNumber')} value={picked} onValueChange={setPicked} className="gap-1">
                        {results.data.map((n) => (
                          <RadioGroupItem
                            key={n.phone_number}
                            value={n.phone_number}
                            label={n.phone_number}
                            description={[n.region, priceLine(n)].filter(Boolean).join(' · ') || undefined}
                          />
                        ))}
                      </RadioGroup>
                    ) : (
                      <p className="text-muted-foreground text-sm">{t('noMatches')}</p>
                    )
                  ) : null}
                  {results.error ? <p className="text-destructive text-sm">{(results.error as Error).message}</p> : null}
                </div>
              ) : (
                <div className="space-y-3">
                  <Field>
                    <Label htmlFor="phone-api-key">{t('apiKeyLabel')}</Label>
                    <Input
                      id="phone-api-key"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={t('apiKeyPlaceholder')}
                    />
                  </Field>
                  <Field>
                    <Label htmlFor="phone-own-number">{t('ownNumberLabel')}</Label>
                    <Input
                      id="phone-own-number"
                      inputMode="tel"
                      value={ownNumber}
                      onChange={(e) => setOwnNumber(e.target.value)}
                      placeholder="+14155550123"
                    />
                    <p className="text-muted-foreground text-xs">{t('ownNumberHint')}</p>
                  </Field>
                  {ownNumber.trim() && !ownNumberE164 ? (
                    <p className="text-destructive text-sm">{t('invalidNumber', { value: ownNumber.trim() })}</p>
                  ) : null}
                  {!ownNumber.trim() ? whereFields : null}
                </div>
              )}
              {error ? (
                <BannerAlert variant="destructive">
                  <BannerAlertDescription>{error}</BannerAlertDescription>
                </BannerAlert>
              ) : null}
            </section>
          ) : (
            <p className="text-muted-foreground text-sm">{t('nameFirst')}</p>
          )}
        </ModalBody>
        <ModalFooter className="sm:justify-between">
          <Button variant="outline-ghost" onClick={() => onOpenChange(false)} disabled={add.isPending}>
            {t('cancel')}
          </Button>
          <Button onClick={submit} disabled={!ready}>
            {add.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('addNumber')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

const CALL_MODES = ['agent', 'stream', 'socket', 'forward', 'voicemail', 'reject'] as const;
type CallMode = (typeof CALL_MODES)[number];
const CALL_MODE_KEY = { agent: 'callsAgent', stream: 'callsStream', socket: 'callsSocket', forward: 'callsForward', voicemail: 'callsVoicemail', reject: 'callsReject' } as const;

/** The languages a call can start in: the voice relay's written disclosures first, then common ones it translates. */
const CALL_LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'sr', 'hr', 'tr', 'ja', 'zh', 'ko', 'hi', 'ar'] as const;
/** The voice relay's stock voices (`packages/voice/src/persona.ts` someVoices). Another id saved through the API or CLI is listed too. */
const CALL_VOICES = ['Ashley', 'Chloe', 'Alex', 'Bianca', 'Casey', 'Clive', 'Elliot', 'Imogen', 'Lauren', 'Marcus', 'Selene', 'Sienna', 'Theodore', 'Tyler', 'Wade', 'Zoe'] as const;
/** The Select value of "keep the default" (Radix refuses an empty item value). */
const VOICE_DEFAULT = 'default';

function languageName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** One number's settings: what a call does, how the agent sounds on it, who reaches the agent, who the agent may contact first. */
export function PhoneNumberSettingsDialog({
  projectId,
  number,
  open,
  onOpenChange,
}: {
  projectId: string;
  number: PhoneNumber | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('phoneNumbers');
  const locale = useLocale();
  const update = useUpdatePhoneNumber();
  const [calls, setCalls] = useState<CallMode>('agent');
  const [voiceLanguage, setVoiceLanguage] = useState(VOICE_DEFAULT);
  const [voiceId, setVoiceId] = useState(VOICE_DEFAULT);
  const [voiceName, setVoiceName] = useState('');
  const [voiceGreeting, setVoiceGreeting] = useState('');
  const [voiceStyle, setVoiceStyle] = useState('');
  const [forwardTo, setForwardTo] = useState('');
  const [streamPort, setStreamPort] = useState('8090');
  const [greeting, setGreeting] = useState('');
  const [outbound, setOutbound] = useState<'replies_only' | 'any'>('replies_only');
  const [allowed, setAllowed] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Each number opened starts from its own saved settings.
  const [syncedId, setSyncedId] = useState<string | null>(null);
  if (number && open && number.connection_id !== syncedId) {
    setSyncedId(number.connection_id);
    setCalls(number.inbound_calls);
    setForwardTo(number.forward_to ?? '');
    setStreamPort(String(number.stream_port ?? 8090));
    setGreeting(number.greeting ?? '');
    setVoiceLanguage(number.voice?.language || VOICE_DEFAULT);
    setVoiceId(number.voice?.voice || VOICE_DEFAULT);
    setVoiceName(number.voice?.name ?? '');
    setVoiceGreeting(number.voice?.greeting ?? '');
    setVoiceStyle(number.voice?.style ?? '');
    setOutbound(number.outbound);
    setAllowed(number.sender_policy.allowed_numbers.join('\n'));
    setError(null);
  }
  if (!open && syncedId) setSyncedId(null);

  const save = () => {
    if (!number) return;
    setError(null);
    const lines = allowed.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean);
    const allowedNumbers: string[] = [];
    for (const line of lines) {
      const e164 = toE164(line);
      if (!e164) return setError(t('invalidNumber', { value: line }));
      allowedNumbers.push(e164);
    }
    const forward = calls === 'forward' ? toE164(forwardTo) : null;
    if (calls === 'forward' && !forward) return setError(t('invalidNumber', { value: forwardTo || '—' }));
    const port = Number(streamPort);
    if (calls === 'stream' && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) return setError(t('invalidPort', { value: streamPort || '—' }));
    update.mutate(
      {
        projectId,
        connectionId: number.connection_id,
        inbound_calls: calls,
        forward_to: forward,
        ...(calls === 'stream' ? { stream_port: port } : {}),
        greeting: greeting.trim() || null,
        // Only the fields this dialog shows: a model set through the API or CLI stays.
        voice: {
          language: voiceLanguage === VOICE_DEFAULT ? null : voiceLanguage,
          voice: voiceId === VOICE_DEFAULT ? null : voiceId,
          name: voiceName.trim() || null,
          greeting: voiceGreeting.trim() || null,
          style: voiceStyle.trim() || null,
        },
        outbound,
        sender_policy: { mode: allowedNumbers.length > 0 ? 'restricted' : 'allow_all', allowed_numbers: allowedNumbers },
      },
      {
        onSuccess: () => {
          successToast(t('saved'));
          onOpenChange(false);
        },
        onError: (e) => setError((e as Error).message),
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={(next) => !update.isPending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('settingsTitle', { number: number?.phone_number ?? '' })}</ModalTitle>
          <ModalDescription>{t('settingsDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-5">
          <div className="space-y-1.5">
            <p className="text-foreground text-sm font-medium">{t('callsLabel')}</p>
            <RadioGroup aria-label={t('callsLabel')} value={calls} onValueChange={(next) => setCalls(next as CallMode)} className="gap-1">
              {CALL_MODES.map((mode) => (
                <RadioGroupItem key={mode} value={mode} label={t(CALL_MODE_KEY[mode])} />
              ))}
            </RadioGroup>
          </div>
          {calls === 'forward' ? (
            <Field>
              <Label htmlFor="phone-forward-to">{t('forwardTo')}</Label>
              <Input id="phone-forward-to" inputMode="tel" value={forwardTo} onChange={(e) => setForwardTo(e.target.value)} placeholder="+14155550123" />
            </Field>
          ) : null}
          {calls === 'stream' ? (
            <Field>
              <Label htmlFor="phone-stream-port">{t('streamPort')}</Label>
              <Input id="phone-stream-port" inputMode="numeric" value={streamPort} onChange={(e) => setStreamPort(e.target.value)} placeholder="8090" />
              <p className="text-muted-foreground text-xs">{t('streamPortHelp')}</p>
            </Field>
          ) : null}
          {calls === 'voicemail' ? (
            <Field>
              <Label htmlFor="phone-greeting">{t('greeting')}</Label>
              <Input id="phone-greeting" value={greeting} onChange={(e) => setGreeting(e.target.value)} placeholder={t('greetingPlaceholder')} />
            </Field>
          ) : null}
          <div className="space-y-3">
            <div className="space-y-0.5">
              <p className="text-foreground text-sm font-medium">{t('voiceSection')}</p>
              <p className="text-muted-foreground text-xs">{t('voiceSectionHint')}</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <Label htmlFor="phone-voice-language">{t('voiceLanguage')}</Label>
                <Select value={voiceLanguage} onValueChange={setVoiceLanguage}>
                  <SelectTrigger id="phone-voice-language">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={VOICE_DEFAULT}>{t('voiceDefault')}</SelectItem>
                    {[...new Set([...CALL_LANGUAGES, ...(voiceLanguage === VOICE_DEFAULT ? [] : [voiceLanguage])])].map((code) => (
                      <SelectItem key={code} value={code}>
                        {languageName(code, locale)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <Label htmlFor="phone-voice-id">{t('voiceVoice')}</Label>
                <Select value={voiceId} onValueChange={setVoiceId}>
                  <SelectTrigger id="phone-voice-id">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={VOICE_DEFAULT}>{t('voiceDefault')}</SelectItem>
                    {[...new Set([...CALL_VOICES, ...(voiceId === VOICE_DEFAULT ? [] : [voiceId])])].map((id) => (
                      <SelectItem key={id} value={id}>
                        {id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <Field>
              <Label htmlFor="phone-voice-name">{t('voiceName')}</Label>
              <Input id="phone-voice-name" maxLength={32} value={voiceName} onChange={(e) => setVoiceName(e.target.value)} placeholder={t('voiceNamePlaceholder')} />
            </Field>
            <Field>
              <Label htmlFor="phone-voice-greeting">{t('voiceGreeting')}</Label>
              <Input
                id="phone-voice-greeting"
                maxLength={300}
                value={voiceGreeting}
                onChange={(e) => setVoiceGreeting(e.target.value)}
                placeholder={t('voiceGreetingPlaceholder')}
              />
              <p className="text-muted-foreground text-xs">{t('voiceGreetingHint')}</p>
            </Field>
            <Field>
              <Label htmlFor="phone-voice-style">{t('voiceStyle')}</Label>
              <Textarea
                id="phone-voice-style"
                minHeight={72}
                maxLength={600}
                value={voiceStyle}
                onChange={(e) => setVoiceStyle(e.target.value)}
                placeholder={t('voiceStylePlaceholder')}
              />
            </Field>
          </div>
          <div className="space-y-1.5">
            <p className="text-foreground text-sm font-medium">{t('outboundLabel')}</p>
            <RadioGroup
              aria-label={t('outboundLabel')}
              value={outbound}
              onValueChange={(next) => setOutbound(next as 'replies_only' | 'any')}
              className="gap-1"
            >
              <RadioGroupItem value="replies_only" label={t('outboundReplies')} />
              <RadioGroupItem value="any" label={t('outboundAny')} />
            </RadioGroup>
          </div>
          <Field>
            <Label htmlFor="phone-allowed">{t('restrictedLabel')}</Label>
            <Textarea
              id="phone-allowed"
              minHeight={72}
              value={allowed}
              onChange={(e) => setAllowed(e.target.value)}
              placeholder="+14155550123"
              spellCheck={false}
            />
            <p className="text-muted-foreground text-xs">{t('restrictedHint')}</p>
          </Field>
          {error ? (
            <BannerAlert variant="destructive">
              <BannerAlertDescription>{error}</BannerAlertDescription>
            </BannerAlert>
          ) : null}
        </ModalBody>
        <ModalFooter className="sm:justify-between">
          <Button variant="outline-ghost" onClick={() => onOpenChange(false)} disabled={update.isPending}>
            {t('cancel')}
          </Button>
          <Button onClick={save} disabled={update.isPending}>
            {update.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/**
 * The Phone hero (Channels tab, the Phone page): the pitch until a first
 * number exists, then how many numbers there are, the numbers, and Manage
 * (the connector page with the account list) or Add another number.
 */
export function PhoneHero({ projectId, canWrite }: { projectId: string; canWrite: boolean }) {
  const t = useTranslations('phoneNumbers');
  const tPages = useTranslations('connectorPages');
  const numbers = usePhoneNumbers(projectId);
  const [addOpen, setAddOpen] = useState(false);
  const list = numbers.data?.numbers ?? [];
  const connected = list.length > 0;
  // Each number whose texts start no session, by the number.
  const failing = list.filter((number) => number.delivery?.failing_since);

  return (
    <>
      <ChannelHeroFrame
        app="phone"
        title={connected ? t('heroCount', { count: list.length }) : tPages('phoneHeroTitle')}
        lede={tPages('phoneHeroLede')}
        status={connected ? <ChannelHeroStatus label={t('heroStatus')} detail={list.map((n) => n.phone_number).join(', ')} /> : undefined}
        failure={
          failing.length > 0
            ? failing.map((number) => (
                <ChannelDeliveryFailure
                  key={number.connection_id}
                  outcome={number.delivery}
                  unit="message"
                  subject={list.length > 1 ? number.phone_number : null}
                  layout="hero"
                />
              ))
            : undefined
        }
        actions={
          connected ? (
            <>
              <Button size="sm" asChild>
                <Link href={connectorHref(projectId, PHONE_CONNECTOR_SLUG)}>
                  {t('heroManage')}
                  <CaretRightIcon className="size-3.5 shrink-0" />
                </Link>
              </Button>
              {canWrite ? (
                <Button size="sm" variant="secondary" onClick={() => setAddOpen(true)}>
                  {t('heroAddAnother')}
                </Button>
              ) : null}
            </>
          ) : canWrite ? (
            <Button className="transition-transform active:scale-96" onClick={() => setAddOpen(true)}>
              {t('heroAdd')}
            </Button>
          ) : null
        }
        preview={<PhoneTextMock />}
      />
      <AddPhoneNumberDialog
        projectId={projectId}
        open={addOpen}
        onOpenChange={setAddOpen}
        existing={list.map((number) => ({ label: number.label, owner_type: number.share === 'me' ? 'member' : 'project' }))}
        managedAvailable={numbers.data?.available ?? false}
        onAdded={() => void numbers.refetch()}
      />
    </>
  );
}

export { CALL_MODE_KEY };
