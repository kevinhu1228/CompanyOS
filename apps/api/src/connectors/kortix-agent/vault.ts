/**
 * `kortix_vault`: Kortix Vault, a password manager for an agent, like
 * 1Password. Each item is one site login or one secure note: the login and
 * password, the site's URLs, a secure note, other secret fields (API keys,
 * PINs, security answers), and the site's two-factor key (TOTP, RFC 6238;
 * HOTP, RFC 4226) with its one-time recovery codes. Nothing leaves the
 * account's encrypted state except what a tool hands its caller.
 *
 * Per agent, never per workspace: the account holds one vault per caller
 * (./caller.ts), and every tool works in its caller's vault only. A person (a
 * call with no session) can hand items to a named agent's vault with `agent`,
 * but never reads that agent's secrets.
 *
 * Every secret goes back under `caller_only` (`CALLER_ONLY_KEY`): the gateway
 * keeps it out of a held call's stored outcome and gives it to the caller only.
 * Each tool reads its declared arguments only, so no other field name can carry
 * a secret past the approval preview's redaction (../args-preview.ts).
 */
import { randomBytes, randomInt } from 'node:crypto';
import { CALLER_ONLY_KEY } from '../args-preview';
import { agentRingFor, type CallerRing, UnknownCaller } from './caller';
import { decodeQrImage, QrImageError } from './qr';
import { base32Decode, hotp, parseTotpKey, totp, TotpInputError, type TotpKey } from './totp';
import { type AgentTool, type AgentToolContext, b, DESTRUCTIVE, i, optInt, optStr, READ, s, schema, strs, ToolInputError, WRITE } from './tool';

/** At most this many items per vault. */
export const VAULT_MAX_ITEMS = 500;
/** At most this many recovery codes per item. */
export const RECOVERY_CODES_MAX = 50;
/** `get_code` never hands out a code with less validity left than this: it waits for the next one. */
export const CODE_MIN_VALIDITY_SECONDS = 8;
/** Longest label, issuer or login an item keeps. */
export const NAME_MAX_CHARS = 200;
/** Longest password and secret field value. */
export const PASSWORD_MAX_CHARS = 1024;
/** Longest secure note. */
export const NOTE_MAX_CHARS = 10_000;
/** At most this many secret fields and URLs per item. */
export const FIELDS_MAX = 30;
export const URLS_MAX = 10;
/** One vault's items never grow past this many bytes of JSON, so one agent cannot fill the account for all. */
export const VAULT_MAX_BYTES = 1024 * 1024;
/** Generated passwords: the default length and the bounds. */
export const PASSWORD_DEFAULT_LENGTH = 24;
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 128;
/** Longest otpauth:// URI and base32 secret accepted (a 512-bit key is 103 base32 characters). */
const URI_MAX_CHARS = 2048;
const SECRET_MAX_CHARS = 128;

export interface RecoveryCode {
  code: string;
  usedAt: string | null;
}

export interface VaultItem {
  id: string;
  /** What the agent calls it; defaults to "<issuer> (<login>)". */
  label: string;
  /** The site, e.g. "GitHub". */
  issuer?: string | null;
  /** The login on the site: the user name or email address. */
  login?: string | null;
  password?: string | null;
  /** The site's sign-in URLs: `get_item` finds an item by any of their hosts. */
  urls?: string[];
  /** A secure note: free text, e.g. a license or the answers to setup questions. */
  note?: string | null;
  /** Other secrets by name: an API key, a PIN, a security answer. */
  fields?: Record<string, string>;
  /** The two-factor key; absent on an item without an authenticator key. */
  key?: TotpKey;
  recoveryCodes?: RecoveryCode[];
  addedAt: string;
  updatedAt?: string;
  /**
   * `person`: a person handed it to this agent's vault (`agent`), and no agent
   * has written it since; a person may change it. Absent: the agent's own, and
   * a person may only remove it, so nobody can point an agent's password at
   * another site or swap its 2FA key.
   */
  addedBy?: 'person';
}

/**
 * One vault per caller (./caller.ts): an agent's, My Kortix's for one person,
 * or a person's own. Stored as `rings`, the name from when the vault held
 * two-factor keys only. A tool reads and writes only its caller's vault.
 */
export interface VaultData {
  rings?: Record<string, { entries?: VaultItem[] }>;
}

type VaultContext = AgentToolContext<VaultData>;

/** The items of one vault. Pure. */
export const ringOf = (data: VaultData, ring: string): VaultItem[] => data.rings?.[ring]?.entries ?? [];

/** `data` with one vault's items replaced; every other vault untouched. Refuses a vault over {@link VAULT_MAX_BYTES}. */
export function withRing(data: VaultData, ring: string, entries: VaultItem[]): VaultData {
  if (JSON.stringify(entries).length > VAULT_MAX_BYTES) {
    throw new ToolInputError(`this vault would pass ${VAULT_MAX_BYTES / 1024 / 1024} MiB; remove items or shorten notes first`);
  }
  return { ...data, rings: { ...data.rings, [ring]: { entries } } };
}

const issuerOf = (e: VaultItem) => e.issuer ?? e.key?.issuer ?? null;
const loginOf = (e: VaultItem) => e.login ?? e.key?.account ?? null;
const codesLeft = (e: VaultItem) => (e.recoveryCodes ?? []).filter((c) => c.usedAt === null).length;

/** An item as every tool lists it: names and kinds, never a secret. */
function view(entry: VaultItem) {
  return {
    id: entry.id,
    label: entry.label,
    issuer: issuerOf(entry),
    login: loginOf(entry),
    urls: entry.urls ?? [],
    has_password: !!entry.password,
    has_note: !!entry.note,
    secret_fields: Object.keys(entry.fields ?? {}),
    key: entry.key ? (entry.key.type === 'hotp' ? { type: 'hotp', digits: entry.key.digits } : { type: 'totp', digits: entry.key.digits, period: entry.key.period }) : null,
    recovery_codes_left: codesLeft(entry),
    ...(entry.addedBy === 'person' ? { added_by_person: true } : {}),
    added_at: entry.addedAt,
    ...(entry.updatedAt ? { updated_at: entry.updatedAt } : {}),
  };
}

const defaultLabel = (issuer: string | null | undefined, login: string | null | undefined) =>
  [issuer, login && `(${login})`].filter(Boolean).join(' ') || 'Unnamed item';

const newId = () => `item_${randomBytes(5).toString('hex')}`;

/** `value`, or a {@link ToolInputError} when it is longer than `max`. */
function capped(value: string | null | undefined, name: string, max = NAME_MAX_CHARS): string | null {
  if (value && value.length > max) throw new ToolInputError(`${name} is longer than ${max} characters`);
  return value ?? null;
}

/** Secrets as every tool returns them: for the caller only. */
const callerOnly = (secrets: Record<string, unknown>) => ({ [CALLER_ONLY_KEY]: secrets });
const callerOnlyCode = (code: string) => callerOnly({ code });

const sameText = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Where a login is used: scheme, host (lowercase, no `www.`, no trailing dot) and port. */
export interface SiteOrigin {
  scheme: string;
  host: string;
  port: string;
}

/** The origin of a URL or a bare domain (`https://` assumed); null when the text is neither. */
export function originOf(value: string): SiteOrigin | null {
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    return host ? { scheme: url.protocol, host, port: url.port } : null;
  } catch {
    return null;
  }
}

/** The host of a URL or a bare domain; null when the text is neither. */
export const hostOf = (value: string): string | null => originOf(value)?.host ?? null;

/** How an item keeps a URL: the origin only, never a path or a query (reset links carry tokens). */
const originText = (o: SiteOrigin) => `${o.scheme}//${o.host}${o.port ? `:${o.port}` : ''}`;

/**
 * The page signs in to the saved origin: the same scheme and port (a password
 * saved for https never goes to an http page), and the page's host is the
 * saved host or one of its subdomains (accounts.example.com for example.com).
 */
const originMatches = (page: SiteOrigin, saved: SiteOrigin) =>
  page.scheme === saved.scheme && page.port === saved.port && (page.host === saved.host || page.host.endsWith(`.${saved.host}`));

/**
 * A site's name however it is given: "GitHub", "github.com" and
 * "https://www.github.com/login" are all `github`. A two-factor setup names a
 * site by issuer, a sign-up page by URL: this is how both land on one item.
 */
export function siteKey(value: string | null | undefined): string | null {
  const text = value?.trim().toLowerCase();
  if (!text) return null;
  if (/[.:/]/.test(text)) {
    const host = hostOf(text);
    if (host) {
      const labels = host.split('.');
      if (labels.length < 2) return host;
      const second = labels[labels.length - 2]!;
      // example.co.uk, example.com.au: the name sits one label further left.
      if (labels.length >= 3 && second.length <= 3 && labels[labels.length - 1]!.length === 2) return labels[labels.length - 3]!;
      return second;
    }
  }
  return text.replace(/[^\p{L}\p{N}]/gu, '') || null;
}

/** The item is for `site` (an issuer, a domain or a URL), by its issuer or any saved URL. */
function sameSite(e: VaultItem, site: string | null | undefined): boolean {
  const key = siteKey(site);
  if (!key) return false;
  return siteKey(issuerOf(e)) === key || (e.urls ?? []).some((u) => siteKey(u) === key);
}

/**
 * The items `args` names by id, or by label, issuer, login and url. Each name
 * matches its own field only (an issuer never matches a login's email
 * domain), every name given must match, and an exact value beats a partial
 * one: "Git" matches GitHub and GitLab, "GitHub" only GitHub; an issuer
 * written as a domain ("github.com") is exact for GitHub. A url matches an
 * item one of whose URLs has its origin or a parent of it, and the closest
 * saved host wins. Pure.
 */
export function matchEntries(entries: readonly VaultItem[], args: Record<string, unknown>): VaultItem[] | null {
  const id = optStr(args, 'id');
  if (id) return entries.filter((e) => e.id === id);
  const filters: Array<{ exact: (e: VaultItem) => boolean; partial: (e: VaultItem) => boolean }> = [];
  const text = (query: string, fields: (e: VaultItem) => Array<string | null | undefined>) => ({
    exact: (e: VaultItem) => fields(e).some((v) => v?.toLowerCase() === query),
    partial: (e: VaultItem) => fields(e).some((v) => v?.toLowerCase().includes(query)),
  });
  const label = optStr(args, 'label')?.toLowerCase();
  const issuer = optStr(args, 'issuer')?.toLowerCase();
  const login = optStr(args, 'login')?.toLowerCase();
  if (label) filters.push(text(label, (e) => [e.label]));
  if (issuer) {
    // The default label holds the login: an issuer reads the label only on an item with no issuer.
    const byText = text(issuer, (e) => [issuerOf(e) ?? e.label]);
    filters.push({ exact: (e) => byText.exact(e) || sameSite(e, issuer), partial: (e) => byText.partial(e) || sameSite(e, issuer) });
  }
  if (login) filters.push(text(login, (e) => [loginOf(e)]));
  const url = optStr(args, 'url');
  const page = url ? originOf(url) : null;
  if (url && !page) throw new ToolInputError('url is not a web address or a domain');
  if (filters.length === 0 && !page) return null;
  // How closely an item's saved origins fit the page: the longest matching host, 0 for none.
  const fit = (e: VaultItem) =>
    Math.max(0, ...(e.urls ?? []).map((u) => {
      const saved = originOf(u);
      return saved && page && originMatches(page, saved) ? saved.host.length : 0;
    }));
  let hits = entries.filter((e) => (!page || fit(e) > 0) && filters.every((f) => f.partial(e)));
  // crm.example.com picks the item saved for crm.example.com over the one for example.com.
  if (page && hits.length > 1) {
    const best = Math.max(...hits.map(fit));
    hits = hits.filter((e) => fit(e) === best);
  }
  const exact = hits.filter((e) => filters.every((f) => f.exact(e)));
  return exact.length > 0 ? exact : hits;
}

/** The one item `args` names. Throws a {@link ToolInputError} that tells the agent what to do. Pure. */
export function findEntry(entries: readonly VaultItem[], args: Record<string, unknown>): VaultItem {
  const hits = matchEntries(entries, args);
  if (hits === null) throw new ToolInputError('give id, or label, issuer, login or url');
  if (hits.length === 1) return hits[0]!;
  const named = ['id', 'label', 'issuer', 'login'].map((k) => optStr(args, k)).filter(Boolean).concat(optStr(args, 'url') ? ['the url'] : []).join(' / ');
  if (hits.length === 0) throw new ToolInputError(`no item matches ${named}; list_items names them`);
  throw new ToolInputError(`${named} matches ${hits.length} items (${hits.map((h) => `${h.id} ${h.label}`).join(', ')}); give the id`);
}

/** Recovery codes from a list, trimmed and deduplicated. Spaces inside a code stay. */
export function parseRecoveryCodes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  const codes = [...new Set(raw.map((c) => c.trim().replace(/\s+/g, ' ')).filter(Boolean))];
  if (codes.length === 0) throw new ToolInputError('recovery_codes is empty: give the recovery codes as a list of strings');
  if (codes.length > RECOVERY_CODES_MAX) throw new ToolInputError(`at most ${RECOVERY_CODES_MAX} recovery codes per site`);
  const long = codes.find((c) => c.length > 64);
  if (long) throw new ToolInputError('a recovery code is longer than 64 characters: give the codes one string each');
  return codes;
}

/**
 * A strong random password: letters, digits and (unless `symbols` is false)
 * symbols, with at least one of each class, from the OS CSPRNG. Pure apart
 * from the randomness.
 */
export function generatePassword(length = PASSWORD_DEFAULT_LENGTH, symbols = true): string {
  if (!Number.isInteger(length) || length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    throw new ToolInputError(`password_length must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH}`);
  }
  const classes = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', ...(symbols ? ['!#$%&*+-=?@^_~'] : [])];
  const all = classes.join('');
  const chars = classes.map((c) => c[randomInt(c.length)]!);
  while (chars.length < length) chars.push(all[randomInt(all.length)]!);
  // Fisher–Yates, so the guaranteed characters sit anywhere.
  for (let k = chars.length - 1; k > 0; k--) {
    const j = randomInt(k + 1);
    [chars[k], chars[j]] = [chars[j]!, chars[k]!];
  }
  return chars.join('');
}

/** `secret_fields` as stored: names to values; an empty value removes the field. */
function parseFields(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolInputError('secret_fields is an object of field names to string values');
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') throw new ToolInputError(`secret_fields.${name.slice(0, 40)} is not a string`);
    if (!name.trim() || name.length > 100) throw new ToolInputError('a secret field name is 1 to 100 characters');
    capped(v, `secret_fields.${name}`, PASSWORD_MAX_CHARS);
    out[name.trim()] = v;
  }
  return out;
}

async function keyFrom(args: Record<string, unknown>): Promise<TotpKey> {
  let uri = optStr(args, 'uri');
  const image = optStr(args, 'qr_image');
  const secret = optStr(args, 'secret');
  if (uri && uri.length > URI_MAX_CHARS) throw new ToolInputError(`uri is longer than ${URI_MAX_CHARS} characters`);
  if (secret && secret.replace(/[\s-]/g, '').length > SECRET_MAX_CHARS) throw new ToolInputError(`secret is longer than ${SECRET_MAX_CHARS} characters`);
  if (!uri && image) {
    try {
      uri = await decodeQrImage(image);
    } catch (error) {
      if (error instanceof QrImageError) throw new ToolInputError(error.message);
      throw error;
    }
    if (!uri.toLowerCase().startsWith('otpauth://')) throw new ToolInputError('the QR code in qr_image is not a two-factor setup code (it holds no otpauth:// URI)');
    if (uri.length > URI_MAX_CHARS) throw new ToolInputError(`the QR code holds a URI longer than ${URI_MAX_CHARS} characters`);
  }
  let key: TotpKey;
  try {
    key = parseTotpKey({
      uri,
      secret,
      issuer: optStr(args, 'issuer'),
      account: optStr(args, 'login'),
      digits: optInt(args, 'digits'),
      period: optInt(args, 'period'),
      algorithm: optStr(args, 'algorithm'),
      type: optStr(args, 'type'),
      counter: optInt(args, 'counter'),
    });
  } catch (error) {
    if (error instanceof TotpInputError) throw new ToolInputError(error.message);
    throw error;
  }
  if (key.secret.length > SECRET_MAX_CHARS) throw new ToolInputError(`the secret is longer than ${SECRET_MAX_CHARS} characters`);
  return { ...key, issuer: capped(key.issuer, 'issuer'), account: capped(key.account, 'login') };
}

type IssuedCode = ReturnType<typeof callerOnlyCode> & ({ expires_in_seconds: number } | { counter: number });

/**
 * The code to type now, and never one handed out before: a site refuses an
 * OTP it already accepted (RFC 6238 §5.2), so a sign-in right after a setup
 * must not get the setup's code again.
 *
 * TOTP: the current time step, or the next one when the current has under
 * {@link CODE_MIN_VALIDITY_SECONDS} left or was already handed out; the step
 * is reserved atomically (`lastStep`), then this waits until it begins (at
 * most one period plus the margin). HOTP: the next counter's code; the counter
 * moves on atomically. Either way two calls at once get two different codes.
 */
async function issueCode(entryId: string, vault: CallerRing, ctx: Pick<VaultContext, 'now' | 'sleep' | 'update'>): Promise<IssuedCode> {
  let reserved: { key: TotpKey; step: number } | undefined;
  let issued: IssuedCode | undefined;
  await ctx.update((data) =>
    withRing(data, vault.key, ringOf(data, vault.key).map((e) => {
      if (e.id !== entryId || !e.key) return e;
      if (e.key.type === 'hotp') {
        const counter = e.key.counter ?? 0;
        issued = { ...callerOnlyCode(hotp(base32Decode(e.key.secret), counter, e.key.digits, e.key.algorithm)), counter };
        return { ...e, key: { ...e.key, counter: counter + 1 } };
      }
      const seconds = Math.floor(ctx.now() / 1000);
      let step = Math.floor(seconds / e.key.period);
      if (e.key.period - (seconds % e.key.period) < CODE_MIN_VALIDITY_SECONDS) step += 1;
      step = Math.max(step, (e.key.lastStep ?? -1) + 1);
      reserved = { key: e.key, step };
      return { ...e, key: { ...e.key, lastStep: step } };
    })),
  );
  if (issued) return issued;
  if (!reserved) throw new ToolInputError('this item was removed while its code was read');
  // Past the step's start by a little: the clock read is in whole seconds.
  const startsAt = reserved.step * reserved.key.period * 1000 + 250;
  if (ctx.now() < startsAt) await ctx.sleep(startsAt - ctx.now());
  const now = totp(reserved.key, ctx.now());
  return { ...callerOnlyCode(now.code), expires_in_seconds: now.expiresInSeconds };
}

/** Every tool that returns a secret says how to keep it out of the session transcript. */
const SECRETS_TO = ' From the CLI pass --secrets-to <file>: the secrets go to that file, not into your transcript; read one only inside the command that types it ("$(jq -r .password <file>)").';

const ITEM_NAME = {
  id: s('The item id from list_items.'),
  label: s('Its label, or part of it.', { maxLength: NAME_MAX_CHARS }),
  issuer: s('The site, e.g. "GitHub" or "github.com".', { maxLength: NAME_MAX_CHARS }),
  login: s('The login on that site, e.g. the email address.', { maxLength: NAME_MAX_CHARS }),
};
const URL_ARG = { url: s('The page you sign in on, or its domain: finds the item saved for that site.') };
const ITEM_FINDER = { ...ITEM_NAME, ...URL_ARG };
const AGENT = {
  agent: s('People with connector administration only, outside a session: the agent whose vault this goes to (its name in kortix.yaml; "mykortix" is your My Kortix). A person may add items there and change or remove the ones people added; an agent\'s own items can only be removed. An agent leaves it out: it always works in its own vault.', { maxLength: 100 }),
};

/** The vault a call works in, and whether a person is handing items to another vault. */
async function vaultOf(args: Record<string, unknown>, ctx: VaultContext): Promise<{ vault: CallerRing; handing: boolean }> {
  const agent = optStr(args, 'agent');
  if (!agent) return { vault: ctx.ring, handing: false };
  try {
    return { vault: await agentRingFor(ctx.ring, agent, ctx.state.projectId), handing: true };
  } catch (error) {
    if (error instanceof UnknownCaller) throw new ToolInputError(error.message);
    throw error;
  }
}

/**
 * Who may change `target`: its own agent always; a person handing items only
 * when people added it ({@link VaultItem.addedBy}). Throws for anyone else.
 */
function assertMayChange(target: VaultItem, handing: boolean, vault: CallerRing): void {
  if (handing && target.addedBy !== 'person') {
    throw new ToolInputError(`${target.label} is ${vault.owner}'s own login: a person may remove it, not change it`);
  }
}

/** The ownership a write leaves: a person's write keeps a person's item; the agent's own write makes it the agent's. */
const ownedBy = (handing: boolean): Pick<VaultItem, 'addedBy'> => (handing ? { addedBy: 'person' } : { addedBy: undefined });

/** `urls` with the origin of `url` added once; null when `url` is not a web address or a domain. */
function withUrl(urls: readonly string[] | undefined, url: string | undefined): string[] {
  const list = [...(urls ?? [])];
  if (!url) return list;
  const origin = originOf(url);
  if (!origin) throw new ToolInputError('url is not a web address or a domain');
  const text = originText(origin);
  if (!list.includes(text)) list.push(text);
  if (list.length > URLS_MAX) throw new ToolInputError(`an item keeps at most ${URLS_MAX} sign-in addresses`);
  return list;
}

const isFull = (entries: readonly VaultItem[]) => entries.length >= VAULT_MAX_ITEMS;
const FULL = `this vault holds ${VAULT_MAX_ITEMS} items; remove one first`;

/** Drop the `addedBy: undefined` a spread leaves, so stored items stay minimal. */
function tidy(item: VaultItem): VaultItem {
  const out = { ...item };
  if (out.addedBy === undefined) delete out.addedBy;
  if (!out.fields || Object.keys(out.fields).length === 0) delete out.fields;
  if (!out.urls || out.urls.length === 0) delete out.urls;
  return out;
}

export const VAULT_TOOLS: readonly AgentTool<VaultData>[] = [
  {
    name: 'save_item',
    title: 'Save a login or note',
    description:
      'Save a site login (login, password, url) or a secure note in your own vault, encrypted in Kortix; no other agent can read it. When you sign up on a site, call this BEFORE you submit the form with generate_password: true: it returns a new strong password in caller_only.password to type in, and it is already saved. The same id, or the same site (issuer or url) and login, updates that item: only the fields you give change (a new password replaces the old one; secret_fields merge, an empty value removes one). A note with the same label updates that note. Anything else is a new item. Never shows a stored secret back except a password it generated.' + SECRETS_TO,
    inputSchema: schema({
      id: s('The item to update, from list_items.'),
      issuer: s('The site, e.g. "GitHub". Defaults to the url\'s domain.', { maxLength: NAME_MAX_CHARS }),
      login: s('The login: the user name or email address you sign in with.', { maxLength: NAME_MAX_CHARS }),
      password: s('The password. Leave it out to keep the stored one.', { maxLength: PASSWORD_MAX_CHARS }),
      generate_password: b('true: make a new strong password, save it, and return it in caller_only.password. Use it when you sign up or change a password.'),
      password_length: i(`Length of a generated password; ${PASSWORD_DEFAULT_LENGTH} by default, ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH}.`),
      password_symbols: b('false: a generated password has letters and digits only, for sites that refuse symbols.'),
      url: s('The sign-in page or the site\'s domain. Its origin (scheme, host, port; never the path) is added to the item; get_item finds the item by it.'),
      secure_note: s('A secure note: free text kept encrypted, e.g. a license, setup answers, or how this account was made. Replaces the stored note.', { maxLength: NOTE_MAX_CHARS }),
      secret_fields: { type: 'object', additionalProperties: { type: 'string' }, description: 'Other secrets by name, e.g. {"api_key":"…","pin":"…"}. Merged into the stored ones; an empty value removes that field.' },
      label: s('Your own name for it. Default: "<issuer> (<login>)". A note with no site needs one.', { maxLength: NAME_MAX_CHARS }),
      ...AGENT,
    }),
    annotations: WRITE,
    async run(args, ctx) {
      const { vault, handing } = await vaultOf(args, ctx);
      const url = optStr(args, 'url');
      const host = url ? hostOf(url) : null;
      if (url && !host) throw new ToolInputError('url is not a web address or a domain');
      const issuer = capped(optStr(args, 'issuer'), 'issuer') ?? host;
      const login = capped(optStr(args, 'login'), 'login');
      const label = capped(optStr(args, 'label'), 'label');
      const note = capped(optStr(args, 'secure_note'), 'secure_note', NOTE_MAX_CHARS);
      const fields = parseFields(args.secret_fields);
      let password = capped(optStr(args, 'password'), 'password', PASSWORD_MAX_CHARS);
      const generated = args.generate_password === true;
      if (generated && password) throw new ToolInputError('give password or generate_password, not both');
      if (generated) password = generatePassword(optInt(args, 'password_length') ?? PASSWORD_DEFAULT_LENGTH, args.password_symbols !== false);
      const id = optStr(args, 'id');
      const at = new Date(ctx.now()).toISOString();
      let saved: VaultItem | undefined;
      let outcome: 'added' | 'updated' = 'added';
      await ctx.update((data) => {
        const entries = ringOf(data, vault.key);
        const target = id
          ? findEntry(entries, { id })
          : (issuer || url) && login
            ? entries.find((e) => (sameSite(e, issuer) || sameSite(e, url)) && sameText(loginOf(e), login))
            : !issuer && !login && label
              ? entries.find((e) => e.label.toLowerCase() === label.toLowerCase())
              : undefined;
        if (target) assertMayChange(target, handing, vault);
        if (!target && !issuer && !label) throw new ToolInputError('give issuer or url (the site), or label for a note');
        if (!target && isFull(entries)) throw new ToolInputError(FULL);
        const base: VaultItem = target ?? { id: newId(), label: label ?? defaultLabel(issuer, login), addedAt: at };
        const merged = { ...(base.fields ?? {}), ...(fields ?? {}) };
        for (const [k, v] of Object.entries(merged)) if (v === '') delete merged[k];
        if (Object.keys(merged).length > FIELDS_MAX) throw new ToolInputError(`an item keeps at most ${FIELDS_MAX} secret fields`);
        saved = tidy({
          ...base,
          ...(label ? { label } : {}),
          // Matched by its site and login, the item keeps them as stored; an update by id renames.
          ...(issuer && (id || !target) ? { issuer } : {}),
          ...(login && (id || !target) ? { login } : {}),
          ...(password ? { password } : {}),
          ...(note !== null ? { note } : {}),
          urls: withUrl(base.urls, url),
          fields: merged,
          ...(target ? { updatedAt: at } : {}),
          ...ownedBy(handing),
        });
        outcome = target ? 'updated' : 'added';
        return withRing(data, vault.key, target ? entries.map((e) => (e.id === target.id ? saved! : e)) : [...entries, saved]);
      });
      return { ...view(saved!), owner: vault.owner, result: outcome, ...(generated ? callerOnly({ password }) : {}) };
    },
  },
  {
    name: 'get_item',
    title: 'Get a login',
    description:
      'The login, password, secret fields and secure note of one item in your vault, in caller_only: type them into the site at once and never write them anywhere else. Name the item by id, label, issuer or login, or by url: the page you are signing in on (same scheme and port; a subdomain of the saved site matches). For the two-factor code use get_code.' + SECRETS_TO,
    inputSchema: schema(ITEM_FINDER),
    annotations: READ,
    async run(args, ctx) {
      const entry = findEntry(ringOf(ctx.state.data, ctx.ring.key), args);
      const secrets: Record<string, unknown> = {};
      if (loginOf(entry)) secrets.login = loginOf(entry);
      if (entry.password) secrets.password = entry.password;
      if (entry.fields && Object.keys(entry.fields).length) secrets.secret_fields = entry.fields;
      if (entry.note) secrets.secure_note = entry.note;
      return {
        ...view(entry),
        ...callerOnly(secrets),
        ...(entry.key ? { next: 'the site asks for a two-factor code: get_code' } : {}),
      };
    },
  },
  {
    name: 'list_items',
    title: 'List vault items',
    description: 'The items in your vault (owner names whose it is): id, label, issuer, login, sign-in addresses, which secrets each holds (password, note, field names, two-factor key, unused recovery codes), and added_by_person for an item a person handed you. Never a secret. Filter like get_item, or leave every filter out for all.',
    inputSchema: schema({ ...ITEM_FINDER, ...AGENT }),
    annotations: READ,
    async run(args, ctx) {
      const { vault } = await vaultOf(args, ctx);
      const entries = ringOf(ctx.state.data, vault.key);
      return { owner: vault.owner, items: (matchEntries(entries, args) ?? entries).map(view) };
    },
  },
  {
    name: 'remove_item',
    title: 'Remove a vault item',
    description: 'Delete one item and every secret in it: login, password, note, fields, two-factor key and recovery codes. Do it only when the account is closed or the item is wrong. To turn two-factor off but keep the login, use remove_key.',
    inputSchema: schema({ id: s('The item id from list_items.'), ...AGENT }, ['id']),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      const { vault } = await vaultOf(args, ctx);
      let removed: VaultItem | undefined;
      await ctx.update((data) => {
        const entries = ringOf(data, vault.key);
        removed = findEntry(entries, { id: optStr(args, 'id') });
        return withRing(data, vault.key, entries.filter((e) => e.id !== removed!.id));
      });
      return { owner: vault.owner, removed: view(removed!) };
    },
  },
  {
    name: 'add_key',
    title: 'Add a 2FA key',
    description:
      'Store the two-factor key a site shows when you turn on two-factor authentication with an authenticator app (Google Authenticator, Authy, 1Password and the like: any of them works with this one). Give ONE of: uri (the otpauth:// link behind the QR code), qr_image (a screenshot of the QR code), or secret (the "can\'t scan? enter this key" text). It goes on your saved login of that site: the item named by id, else the item whose site (issuer or url, "GitHub" and github.com are one site) and login match; else a new item. Pass url (the page you are on) so it finds the login you saved at sign-up. Returns the current code in caller_only.code: type it into the site to finish the setup. Setting 2FA up again on the same login replaces the old key (sites cancel it). The key itself is never shown again. If the site also shows recovery codes, store them with save_recovery_codes.' + SECRETS_TO,
    inputSchema: schema({
      uri: s('The otpauth://totp/... URI from the QR code.', { maxLength: URI_MAX_CHARS }),
      qr_image: s('A screenshot or image of the QR code: base64, a data: URL, or the ref `kortix connectors upload <file> --connector <slug>` prints.'),
      secret: s('The base32 setup key, when there is no URI or QR code.'),
      id: s('The item to put the key on, from list_items.'),
      ...URL_ARG,
      issuer: s('The site, e.g. "GitHub". Taken from the URI when it has one.', { maxLength: NAME_MAX_CHARS }),
      login: s('The login on that site, e.g. the email address. Taken from the URI when it has one.', { maxLength: NAME_MAX_CHARS }),
      label: s('Your own name for a new item. Default: "<issuer> (<login>)".', { maxLength: NAME_MAX_CHARS }),
      digits: i('6 (default) or 8.'),
      period: i('Seconds per code; 30 by default.'),
      algorithm: s('SHA1 (default), SHA256 or SHA512.'),
      type: s('totp (default, time-based) or hotp (counter-based). Taken from the URI when it has one.'),
      counter: i('hotp only: the counter of the next code; 0 by default.'),
      ...AGENT,
    }),
    annotations: WRITE,
    async run(args, ctx) {
      const { vault, handing } = await vaultOf(args, ctx);
      const key = await keyFrom(args);
      const id = optStr(args, 'id');
      const url = optStr(args, 'url');
      const explicitLabel = capped(optStr(args, 'label'), 'label') ?? undefined;
      const at = new Date(ctx.now()).toISOString();
      let entry: VaultItem | undefined;
      let outcome: 'added' | 'unchanged' | 'replaced' = 'added';
      await ctx.update((data) => {
        const entries = ringOf(data, vault.key);
        // The same key again (a retried call) is the item already stored.
        const same = entries.find((e) => e.key?.secret === key.secret && e.key.type === key.type);
        if (same) {
          entry = same;
          outcome = 'unchanged';
          return data;
        }
        // The saved login of this site, or the item named; setting 2FA up again replaces its key.
        const target = id
          ? findEntry(entries, { id })
          : entries.find((e) => (sameSite(e, key.issuer) || sameSite(e, url)) && (!key.account || !loginOf(e) || sameText(loginOf(e), key.account)));
        if (target) {
          assertMayChange(target, handing, vault);
          outcome = target.key ? 'replaced' : 'added';
          entry = tidy({ ...target, key, issuer: issuerOf(target) ?? key.issuer, login: loginOf(target) ?? key.account, label: explicitLabel ?? target.label, urls: withUrl(target.urls, url), updatedAt: at, ...ownedBy(handing) });
          return withRing(data, vault.key, entries.map((e) => (e.id === target.id ? entry! : e)));
        }
        if (isFull(entries)) throw new ToolInputError(FULL);
        entry = tidy({ id: newId(), label: explicitLabel ?? defaultLabel(key.issuer ?? (url ? hostOf(url) : null), key.account), issuer: key.issuer ?? (url ? hostOf(url) : null), login: key.account, key, urls: withUrl(undefined, url), addedAt: at, ...ownedBy(handing) });
        outcome = 'added';
        return withRing(data, vault.key, [...entries, entry]);
      });
      // The stored key: a retried call keeps the stored HOTP counter.
      const issued = await issueCode(entry!.id, vault, ctx);
      return { ...view(entry!), owner: vault.owner, result: outcome, ...issued };
    },
  },
  {
    name: 'get_code',
    title: 'Get a 2FA code',
    description: `The one-time code to type for one site now, in caller_only.code. Name the item by id, label, issuer, login or url. A time-based code is never one handed out before (a site refuses a code it already accepted) and has at least ${CODE_MIN_VALIDITY_SECONDS} seconds left: when needed, this waits for the next code, at most one period (30 seconds by default). A counter-based (hotp) code is new on every call. Type it at once.` + SECRETS_TO,
    inputSchema: schema(ITEM_FINDER),
    annotations: READ,
    async run(args, ctx) {
      const entry = findEntry(ringOf(ctx.state.data, ctx.ring.key), args);
      if (!entry.key) {
        throw new ToolInputError(`${entry.label} has no authenticator key; use use_recovery_code, or add the key with add_key`);
      }
      return { id: entry.id, label: entry.label, ...(await issueCode(entry.id, ctx.ring, ctx)) };
    },
  },
  {
    name: 'save_recovery_codes',
    title: 'Save 2FA recovery codes',
    description:
      'Store the one-time recovery (backup) codes a site shows when you turn on two-factor authentication. They go on the item named by id, else the one item whose site (issuer or url) and login match; a site with no item yet gets one (give issuer or url, and login). A new set replaces the old one: sites cancel the old codes when they issue new ones. The codes are not shown again; use_recovery_code hands them out one at a time.',
    inputSchema: schema({
      ...ITEM_FINDER,
      recovery_codes: strs('The recovery codes, one string per code, exactly as the site shows them.'),
      ...AGENT,
    }, ['recovery_codes']),
    annotations: WRITE,
    async run(args, ctx) {
      const { vault, handing } = await vaultOf(args, ctx);
      const codes = parseRecoveryCodes(args.recovery_codes);
      const id = optStr(args, 'id');
      const url = optStr(args, 'url');
      const issuer = capped(optStr(args, 'issuer'), 'issuer') ?? (url ? hostOf(url) : null);
      const login = capped(optStr(args, 'login'), 'login');
      const label = capped(optStr(args, 'label'), 'label');
      const at = new Date(ctx.now()).toISOString();
      let saved: VaultItem | undefined;
      await ctx.update((data) => {
        const entries = ringOf(data, vault.key);
        // A write names its item exactly: by id, or by site and login, or by its whole label.
        const hits = id
          ? [findEntry(entries, { id })]
          : entries.filter(
              (e) =>
                ((issuer && (sameSite(e, issuer) || sameSite(e, url))) || (!issuer && label && e.label.toLowerCase() === label.toLowerCase())) &&
                (!login || sameText(loginOf(e), login)),
            );
        if (hits.length > 1) throw new ToolInputError(`${hits.length} items match (${hits.map((h) => `${h.id} ${h.label}`).join(', ')}); give the id`);
        let target = hits[0];
        if (target) assertMayChange(target, handing, vault);
        else {
          if (!issuer && !label) throw new ToolInputError('no item matches; give issuer or url (the site) to create one');
          if (isFull(entries)) throw new ToolInputError(FULL);
          target = { id: newId(), label: label ?? defaultLabel(issuer, login), issuer, login, addedAt: at };
        }
        saved = tidy({ ...target, recoveryCodes: codes.map((code) => ({ code, usedAt: null })), urls: withUrl(target.urls, url), ...(hits[0] ? { updatedAt: at } : {}), ...ownedBy(handing) });
        return withRing(data, vault.key, hits[0] ? entries.map((e) => (e.id === target!.id ? saved! : e)) : [...entries, saved]);
      });
      return { ...view(saved!), owner: vault.owner, saved: codes.length };
    },
  },
  {
    name: 'use_recovery_code',
    title: 'Use a 2FA recovery code',
    description:
      'Hand out one unused recovery code for a site, in caller_only.code, and mark it used: each code works once. Use it only when the site asks for a recovery or backup code, or when no authenticator code is possible. When few are left, generate a new set on the site and store it with save_recovery_codes.' + SECRETS_TO,
    inputSchema: schema(ITEM_FINDER),
    annotations: WRITE,
    async run(args, ctx) {
      let picked: { entry: VaultItem; code: string } | undefined;
      await ctx.update((data) => {
        const entries = ringOf(data, ctx.ring.key);
        const entry = findEntry(entries, args);
        const next = (entry.recoveryCodes ?? []).find((c) => c.usedAt === null);
        if (!next) throw new ToolInputError(`${entry.label} has no unused recovery codes; generate new ones on the site and store them with save_recovery_codes`);
        const usedAt = new Date(ctx.now()).toISOString();
        const updated = { ...entry, recoveryCodes: entry.recoveryCodes!.map((c) => (c === next ? { ...c, usedAt } : c)) };
        picked = { entry: updated, code: next.code };
        return withRing(data, ctx.ring.key, entries.map((e) => (e.id === entry.id ? updated : e)));
      });
      const left = codesLeft(picked!.entry);
      return {
        id: picked!.entry.id,
        label: picked!.entry.label,
        ...callerOnlyCode(picked!.code),
        recovery_codes_left: left,
        ...(left <= 2 ? { warning: `${left} recovery code${left === 1 ? '' : 's'} left: generate a new set on the site and store it with save_recovery_codes` } : {}),
      };
    },
  },
  {
    name: 'remove_key',
    title: 'Remove a 2FA key',
    description: 'Delete an item\'s two-factor key and recovery codes, and keep its login, password and the rest. Do this only after two-factor authentication is turned off on that site. An item with nothing else left is removed.',
    inputSchema: schema({ id: s('The item id from list_items.'), ...AGENT }, ['id']),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      const { vault, handing } = await vaultOf(args, ctx);
      let result: { kept: VaultItem | null; removed: VaultItem } | undefined;
      await ctx.update((data) => {
        // Built from the stored item inside the update: a save that landed a moment ago stays.
        const entries = ringOf(data, vault.key);
        const entry = findEntry(entries, { id: optStr(args, 'id') });
        assertMayChange(entry, handing, vault);
        const { key: _key, recoveryCodes: _codes, ...rest } = entry;
        const keep = !!(rest.password || rest.note || rest.urls?.length || (rest.fields && Object.keys(rest.fields).length));
        const kept = keep ? tidy({ ...rest, updatedAt: new Date(ctx.now()).toISOString() }) : null;
        result = { kept, removed: entry };
        return withRing(data, vault.key, entries.flatMap((e) => (e.id !== entry.id ? [e] : kept ? [kept] : [])));
      });
      return result!.kept ? { owner: vault.owner, removed_key_from: view(result!.kept) } : { owner: vault.owner, removed: view(result!.removed) };
    },
  },
];
