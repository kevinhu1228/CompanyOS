/**
 * `kortix_agent_authenticator`: an authenticator app for an agent. It keeps
 * the two-factor keys (TOTP, RFC 6238, the "Google Authenticator" standard,
 * and counter-based HOTP, RFC 4226) and the one-time recovery codes of the
 * sites the agent signs in to, and gives the current code. The secrets never
 * leave the account's encrypted state: tools return codes and labels only.
 *
 * Every code goes back under `caller_only` (`CALLER_ONLY_KEY`): the gateway
 * keeps it out of a held call's stored outcome and gives it to the caller only.
 * Each tool reads its declared arguments only, so no other field name can carry
 * a secret past the approval preview's redaction (../args-preview.ts).
 */
import { randomBytes } from 'node:crypto';
import { CALLER_ONLY_KEY } from '../args-preview';
import { decodeQrImage, QrImageError } from './qr';
import { base32Decode, hotp, parseTotpKey, totp, TotpInputError, type TotpKey } from './totp';
import { type AgentTool, DESTRUCTIVE, i, optInt, optStr, READ, s, schema, strs, ToolInputError, WRITE } from './tool';

/** At most this many keys (sites) per authenticator account. */
export const AUTHENTICATOR_MAX_KEYS = 200;
/** At most this many recovery codes per entry. */
export const RECOVERY_CODES_MAX = 50;
/** `get_code` never hands out a code with less validity left than this: it waits for the next one. */
export const CODE_MIN_VALIDITY_SECONDS = 8;
/** Longest label, issuer or login an entry keeps. */
export const NAME_MAX_CHARS = 200;
/** Longest otpauth:// URI and base32 secret accepted (a 512-bit key is 103 base32 characters). */
const URI_MAX_CHARS = 2048;
const SECRET_MAX_CHARS = 128;

export interface RecoveryCode {
  code: string;
  usedAt: string | null;
}

export interface AuthenticatorEntry {
  id: string;
  /** What the agent calls it; defaults to "<issuer> (<login>)". */
  label: string;
  issuer?: string | null;
  /** The login on the site (the otpauth URI's account name). */
  login?: string | null;
  /** The TOTP or HOTP key; absent on an entry that holds recovery codes only. */
  key?: TotpKey;
  recoveryCodes?: RecoveryCode[];
  addedAt: string;
}

export interface AuthenticatorData {
  entries?: AuthenticatorEntry[];
}

const issuerOf = (e: AuthenticatorEntry) => e.issuer ?? e.key?.issuer ?? null;
const loginOf = (e: AuthenticatorEntry) => e.login ?? e.key?.account ?? null;
const codesLeft = (e: AuthenticatorEntry) => (e.recoveryCodes ?? []).filter((c) => c.usedAt === null).length;

function view(entry: AuthenticatorEntry) {
  return {
    id: entry.id,
    label: entry.label,
    issuer: issuerOf(entry),
    login: loginOf(entry),
    key: entry.key ? (entry.key.type === 'hotp' ? { type: 'hotp', digits: entry.key.digits } : { type: 'totp', digits: entry.key.digits, period: entry.key.period }) : null,
    recovery_codes_left: codesLeft(entry),
    added_at: entry.addedAt,
  };
}

const defaultLabel = (issuer: string | null | undefined, login: string | null | undefined) =>
  [issuer, login && `(${login})`].filter(Boolean).join(' ') || 'Unnamed key';

/** `value`, or a {@link ToolInputError} when it is longer than {@link NAME_MAX_CHARS}. */
function capped(value: string | null | undefined, name: string): string | null {
  if (value && value.length > NAME_MAX_CHARS) throw new ToolInputError(`${name} is longer than ${NAME_MAX_CHARS} characters`);
  return value ?? null;
}

/** A one-time code as every tool returns it: for the caller only. */
const callerOnlyCode = (code: string) => ({ [CALLER_ONLY_KEY]: { code } });

const sameText = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The entries `args` names by id, or by label, issuer and login. Each name
 * matches its own field only (an issuer never matches a login's email
 * domain), every name given must match, and an exact value beats a partial
 * one: "Git" matches GitHub and GitLab, "GitHub" only GitHub. Pure.
 */
export function matchEntries(entries: readonly AuthenticatorEntry[], args: Record<string, unknown>): AuthenticatorEntry[] | null {
  const id = optStr(args, 'id');
  if (id) return entries.filter((e) => e.id === id);
  const filters: Array<{ query: string; fields: (e: AuthenticatorEntry) => Array<string | null | undefined> }> = [];
  const label = optStr(args, 'label')?.toLowerCase();
  const issuer = optStr(args, 'issuer')?.toLowerCase();
  const login = optStr(args, 'login')?.toLowerCase();
  if (label) filters.push({ query: label, fields: (e) => [e.label] });
  // The default label holds the login: an issuer reads the label only on an entry with no issuer.
  if (issuer) filters.push({ query: issuer, fields: (e) => [issuerOf(e) ?? e.label] });
  if (login) filters.push({ query: login, fields: (e) => [loginOf(e)] });
  if (filters.length === 0) return null;
  const hits = entries.filter((e) => filters.every((f) => f.fields(e).some((v) => v?.toLowerCase().includes(f.query))));
  const exact = hits.filter((e) => filters.every((f) => f.fields(e).some((v) => v?.toLowerCase() === f.query)));
  return exact.length > 0 ? exact : hits;
}

/** The one entry `args` names. Throws a {@link ToolInputError} that tells the agent what to do. Pure. */
export function findEntry(entries: readonly AuthenticatorEntry[], args: Record<string, unknown>): AuthenticatorEntry {
  const hits = matchEntries(entries, args);
  if (hits === null) throw new ToolInputError('give id, or label, issuer or login');
  if (hits.length === 1) return hits[0]!;
  const named = ['id', 'label', 'issuer', 'login'].map((k) => optStr(args, k)).filter(Boolean).join(' / ');
  if (hits.length === 0) throw new ToolInputError(`no key matches "${named}"; list_keys names them`);
  throw new ToolInputError(`"${named}" matches ${hits.length} keys (${hits.map((h) => `${h.id} ${h.label}`).join(', ')}); give the id`);
}

/** Recovery codes from a list, trimmed and deduplicated. Spaces inside a code stay. */
export function parseRecoveryCodes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  const codes = [...new Set(raw.map((c) => c.trim().replace(/\s+/g, ' ')).filter(Boolean))];
  if (codes.length === 0) throw new ToolInputError('recovery_codes is empty: give the recovery codes as a list of strings');
  if (codes.length > RECOVERY_CODES_MAX) throw new ToolInputError(`at most ${RECOVERY_CODES_MAX} recovery codes per site`);
  const long = codes.find((c) => c.length > 64);
  if (long) throw new ToolInputError(`"${long.slice(0, 20)}…" is longer than 64 characters: not a recovery code`);
  return codes;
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

const KEY_NAME = {
  id: s('The key id from list_keys.'),
  label: s('Its label, or part of it.', { maxLength: NAME_MAX_CHARS }),
  issuer: s('The site, e.g. "GitHub".', { maxLength: NAME_MAX_CHARS }),
  login: s('The login on that site, e.g. the email address.', { maxLength: NAME_MAX_CHARS }),
};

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
async function issueCode(
  entryId: string,
  ctx: { now(): number; sleep(ms: number): Promise<void>; update(mutate: (data: AuthenticatorData) => AuthenticatorData): Promise<AuthenticatorData> },
): Promise<IssuedCode> {
  let reserved: { key: TotpKey; step: number } | undefined;
  let issued: IssuedCode | undefined;
  await ctx.update((data) => ({
    ...data,
    entries: (data.entries ?? []).map((e) => {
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
    }),
  }));
  if (issued) return issued;
  if (!reserved) throw new ToolInputError('this key was removed while its code was read');
  // Past the step's start by a little: the clock read is in whole seconds.
  const startsAt = reserved.step * reserved.key.period * 1000 + 250;
  if (ctx.now() < startsAt) await ctx.sleep(startsAt - ctx.now());
  const now = totp(reserved.key, ctx.now());
  return { ...callerOnlyCode(now.code), expires_in_seconds: now.expiresInSeconds };
}

const isFull = (entries: readonly AuthenticatorEntry[]) => entries.length >= AUTHENTICATOR_MAX_KEYS;
const FULL = `this authenticator holds ${AUTHENTICATOR_MAX_KEYS} keys; remove one first`;

export const AUTHENTICATOR_TOOLS: readonly AgentTool<AuthenticatorData>[] = [
  {
    name: 'add_key',
    title: 'Add a 2FA key',
    description:
      'Store the two-factor key a site shows when you turn on two-factor authentication with an authenticator app (Google Authenticator, Authy, 1Password and the like: any of them works with this one). Give ONE of: uri (the otpauth:// link behind the QR code), qr_image (a screenshot of the QR code), or secret (the "can\'t scan? enter this key" text). Returns the current code in caller_only.code: type it into the site to finish the setup. The same issuer and login again replaces the old key (sites cancel it when you set 2FA up again). The key itself is never shown again. If the site also shows recovery codes, store them with save_recovery_codes.',
    inputSchema: schema({
      uri: s('The otpauth://totp/... URI from the QR code.', { maxLength: URI_MAX_CHARS }),
      qr_image: s('A screenshot or image of the QR code: base64, a data: URL, or the ref `kortix connectors upload <file> --connector <slug>` prints.'),
      secret: s('The base32 setup key, when there is no URI or QR code.'),
      issuer: s('The site, e.g. "GitHub". Taken from the URI when it has one.', { maxLength: NAME_MAX_CHARS }),
      login: s('The login on that site, e.g. the email address. Taken from the URI when it has one.', { maxLength: NAME_MAX_CHARS }),
      label: s('Your own name for this key. Default: "<issuer> (<login>)".', { maxLength: NAME_MAX_CHARS }),
      digits: i('6 (default) or 8.'),
      period: i('Seconds per code; 30 by default.'),
      algorithm: s('SHA1 (default), SHA256 or SHA512.'),
      type: s('totp (default, time-based) or hotp (counter-based). Taken from the URI when it has one.'),
      counter: i('hotp only: the counter of the next code; 0 by default.'),
    }),
    annotations: WRITE,
    async run(args, ctx) {
      if (isFull(ctx.state.data.entries ?? [])) throw new ToolInputError(FULL);
      const key = await keyFrom(args);
      const explicitLabel = capped(optStr(args, 'label'), 'label') ?? undefined;
      const fresh: AuthenticatorEntry = {
        id: `totp_${randomBytes(5).toString('hex')}`,
        label: explicitLabel ?? defaultLabel(key.issuer, key.account),
        issuer: key.issuer,
        login: key.account,
        key,
        addedAt: new Date(ctx.now()).toISOString(),
      };
      let entry = fresh;
      let outcome: 'added' | 'unchanged' | 'replaced' = 'added';
      await ctx.update((data) => {
        const entries = data.entries ?? [];
        // The same key again (a retried call) is the entry already stored.
        const same = entries.find((e) => e.key?.secret === key.secret && e.key.type === key.type);
        if (same) {
          entry = same;
          outcome = 'unchanged';
          return data;
        }
        // Setting 2FA up again on the same login gives a new secret and cancels the old one.
        const relogin = entries.find((e) => sameText(issuerOf(e), key.issuer) && sameText(loginOf(e), key.account));
        if (relogin) {
          entry = { ...relogin, key, label: explicitLabel ?? relogin.label };
          outcome = 'replaced';
          return { ...data, entries: entries.map((e) => (e.id === relogin.id ? entry : e)) };
        }
        if (isFull(entries)) throw new ToolInputError(FULL);
        entry = fresh;
        outcome = 'added';
        return { ...data, entries: [...entries, fresh] };
      });
      // The stored key: a retried call keeps the stored HOTP counter.
      const issued = await issueCode(entry.id, ctx);
      return { ...view(entry), result: outcome, ...issued };
    },
  },
  {
    name: 'get_code',
    title: 'Get a 2FA code',
    description: `The one-time code to type for one site now, in caller_only.code. Name the key by id, or by label, issuer or login. A time-based code is never one handed out before (a site refuses a code it already accepted) and has at least ${CODE_MIN_VALIDITY_SECONDS} seconds left: when needed, this waits for the next code, at most one period (30 seconds by default). A counter-based (hotp) code is new on every call. Type it at once.`,
    inputSchema: schema(KEY_NAME),
    annotations: READ,
    async run(args, ctx) {
      const entry = findEntry(ctx.state.data.entries ?? [], args);
      if (!entry.key) {
        throw new ToolInputError(`${entry.label} has recovery codes only, no authenticator key; use use_recovery_code, or add the key with add_key`);
      }
      return { id: entry.id, label: entry.label, ...(await issueCode(entry.id, ctx)) };
    },
  },
  {
    name: 'list_keys',
    title: 'List 2FA keys',
    description: 'The sites this authenticator account holds: id, label, issuer, login, its key type (totp or hotp, or null for recovery codes only), and how many recovery codes are unused. Never the secrets or the codes.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      return { keys: (ctx.state.data.entries ?? []).map(view) };
    },
  },
  {
    name: 'save_recovery_codes',
    title: 'Save 2FA recovery codes',
    description:
      'Store the one-time recovery (backup) codes a site shows when you turn on two-factor authentication. Name the site like get_code does; a site with no entry yet gets one (give issuer, and login). A new set replaces the old one: sites cancel the old codes when they issue new ones. The codes are not shown again; use_recovery_code hands them out one at a time.',
    inputSchema: schema({
      ...KEY_NAME,
      recovery_codes: strs('The recovery codes, one string per code, exactly as the site shows them.'),
    }, ['recovery_codes']),
    annotations: WRITE,
    async run(args, ctx) {
      const codes = parseRecoveryCodes(args.recovery_codes);
      const issuer = capped(optStr(args, 'issuer'), 'issuer');
      const login = capped(optStr(args, 'login'), 'login');
      const label = capped(optStr(args, 'label'), 'label');
      const fresh = (): AuthenticatorEntry => {
        if (!issuer && !label) throw new ToolInputError('no entry matches; give issuer (the site) to create one');
        return { id: `totp_${randomBytes(5).toString('hex')}`, label: label ?? defaultLabel(issuer, login), issuer, login, addedAt: new Date(ctx.now()).toISOString() };
      };
      let saved: AuthenticatorEntry | undefined;
      await ctx.update((data) => {
        const entries = data.entries ?? [];
        const hits = matchEntries(entries, args);
        if (hits && hits.length > 1) findEntry(entries, args);
        const target = hits?.[0] ?? (isFull(entries) ? null : fresh());
        if (!target) throw new ToolInputError(FULL);
        saved = { ...target, recoveryCodes: codes.map((code) => ({ code, usedAt: null })) };
        const exists = entries.some((e) => e.id === target.id);
        return { ...data, entries: exists ? entries.map((e) => (e.id === target.id ? saved! : e)) : [...entries, saved] };
      });
      return { ...view(saved!), saved: codes.length };
    },
  },
  {
    name: 'use_recovery_code',
    title: 'Use a 2FA recovery code',
    description:
      'Hand out one unused recovery code for a site, in caller_only.code, and mark it used: each code works once. Use it only when the site asks for a recovery or backup code, or when no authenticator code is possible. When few are left, generate a new set on the site and store it with save_recovery_codes.',
    inputSchema: schema(KEY_NAME),
    annotations: WRITE,
    async run(args, ctx) {
      let picked: { entry: AuthenticatorEntry; code: string } | undefined;
      await ctx.update((data) => {
        const entries = data.entries ?? [];
        const entry = findEntry(entries, args);
        const next = (entry.recoveryCodes ?? []).find((c) => c.usedAt === null);
        if (!next) throw new ToolInputError(`${entry.label} has no unused recovery codes; generate new ones on the site and store them with save_recovery_codes`);
        const usedAt = new Date(ctx.now()).toISOString();
        const updated = { ...entry, recoveryCodes: entry.recoveryCodes!.map((c) => (c === next ? { ...c, usedAt } : c)) };
        picked = { entry: updated, code: next.code };
        return { ...data, entries: entries.map((e) => (e.id === entry.id ? updated : e)) };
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
    description: 'Delete one site: its key and its recovery codes. Do this only after two-factor authentication is turned off on that site, or the login is lost for good.',
    inputSchema: schema({ id: s('The key id from list_keys.') }, ['id']),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      const entry = findEntry(ctx.state.data.entries ?? [], { id: optStr(args, 'id') });
      await ctx.update((data) => ({ ...data, entries: (data.entries ?? []).filter((e) => e.id !== entry.id) }));
      return { removed: view(entry) };
    },
  },
];
