import { readFileSync } from 'node:fs';
import { ApiError } from '../api/client.ts';
import { toWorkspaceAlias } from '../command-argv.ts';
import { emitJson, fail, query, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';
import { confirm } from '../prompts.ts';
import { C, pad, status } from '../style.ts';
import type { ExtraFlags } from './channels.ts';

// The phone channel (Telnyx). Each number is an account of the workspace's
// `kortix_phone` connector. Routes: apps/api/src/projects/routes/channel-phone.ts.

export type PhoneInboundCalls = 'agent' | 'stream' | 'socket' | 'forward' | 'voicemail' | 'reject';
export type PhoneOutbound = 'replies_only' | 'any';

export interface PhoneNumberView {
  connection_id: string;
  phone_number: string;
  label: string;
  country: string;
  type: 'local' | 'toll_free';
  share: 'me' | 'project';
  is_default: boolean;
  agent_name: string | null;
  sender_policy: { mode: 'allow_all' | 'restricted'; allowed_numbers: string[] };
  inbound_calls: PhoneInboundCalls;
  forward_to: string | null;
  stream_port?: number;
  stream_path?: string;
  outbound: PhoneOutbound;
  greeting: string | null;
  /** How the agent sounds on the number's agent calls; null or absent: the defaults. */
  voice?: Partial<Record<(typeof VOICE_FLAGS)[number][1], string>> | null;
  /** kortix: on Kortix's Telnyx account, paid from credits; own: the workspace's own Telnyx account. */
  carrier_account?: 'kortix' | 'own';
  created_at: string;
  delivery?: {
    failing_since: string | null;
    failure_count: number;
    last_failure_code: string | null;
    last_failure_message: string | null;
  };
}

export interface PhoneNumbersResponse {
  numbers: PhoneNumberView[];
  /** The workspace's `phone_channel` flag. */
  enabled: boolean;
  /** The server has a phone carrier configured. */
  available: boolean;
}

interface AvailableNumber {
  phone_number: string;
  region: string | null;
  features: string[];
}

/** The `--voice-*` flags and the `voice` field each sets. */
const VOICE_FLAGS = [
  ['voiceLanguage', 'language'],
  ['voiceId', 'voice'],
  ['voiceName', 'name'],
  ['voiceStyle', 'style'],
  ['voiceGreeting', 'greeting'],
  ['voiceModel', 'model'],
] as const;

const INBOUND_CALLS: readonly PhoneInboundCalls[] = ['agent', 'stream', 'socket', 'forward', 'voicemail', 'reject'];
const OUTBOUND: readonly PhoneOutbound[] = ['replies_only', 'any'];
const NUMBER_TYPES = ['local', 'toll_free'] as const;
const SEARCH_LIMIT_MAX = 50;

/** The workspace flag the phone channel sits behind. */
export const PHONE_FLAG = 'phone_channel';
export const PHONE_ENABLE_COMMAND = `kortix workspaces features enable ${PHONE_FLAG}`;
const PHONE_OFF_REASON = `off for this workspace: the ${PHONE_FLAG} feature flag is off. Turn it on: ${PHONE_ENABLE_COMMAND}`;
const PHONE_OFF_LINE = `Phone is ${PHONE_OFF_REASON}`;

/** The E.164 shape the API accepts (apps/api/src/channels/phone/numbers.ts). */
const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * A typed number in E.164, with the API's own rule (`normalizeE164`): spaces,
 * dashes, dots and parentheses go; 10 digits without `+` are a US/Canada
 * number (`+1`); other digits without `+` get one. Null when the result is not
 * E.164.
 */
export function normalizePhoneNumber(value: string): string | null {
  const compact = value.trim().replace(/[\s().-]/g, '');
  if (!compact) return null;
  const withPlus = compact.startsWith('+') ? compact : compact.length === 10 ? `+1${compact}` : `+${compact}`;
  return E164.test(withPlus) ? withPlus : null;
}

/**
 * The `--allow` values: repeatable, each a comma-separated list. Returns the
 * E.164 numbers, de-duplicated in input order, or the first value that is no
 * phone number.
 */
export function parseAllowedNumbers(values: string[]): { numbers: string[] } | { invalid: string } {
  const numbers: string[] = [];
  for (const raw of values.flatMap((v) => v.split(','))) {
    if (!raw.trim()) continue;
    const number = normalizePhoneNumber(raw);
    if (!number) return { invalid: raw.trim() };
    if (!numbers.includes(number)) numbers.push(number);
  }
  return { numbers };
}

/**
 * The PATCH body `set` sends: only the fields the caller named. Returns a
 * usage error instead when two flags contradict or a value is invalid.
 */
export function buildPhonePatch(extra: ExtraFlags): { body: Record<string, unknown> } | { error: string } {
  const body: Record<string, unknown> = {};
  if (extra.agent && extra.noAgent) return { error: 'Pass --agent <name> or --no-agent, not both.' };
  if (extra.agent) body.agent_name = extra.agent;
  if (extra.noAgent) body.agent_name = null;

  if (extra.inboundCalls !== undefined) {
    if (!INBOUND_CALLS.includes(extra.inboundCalls as PhoneInboundCalls)) {
      return { error: `--inbound-calls is ${INBOUND_CALLS.join(', ')}.` };
    }
    body.inbound_calls = extra.inboundCalls;
  }

  if (extra.forwardTo !== undefined && extra.noForwardTo) return { error: 'Pass --forward-to <+number> or --no-forward-to, not both.' };
  if (extra.forwardTo !== undefined) {
    const to = normalizePhoneNumber(extra.forwardTo);
    if (!to) return { error: `--forward-to "${extra.forwardTo}" is not a phone number. Use E.164, e.g. +14155550123.` };
    body.forward_to = to;
  }
  if (extra.noForwardTo) body.forward_to = null;

  if (extra.streamPort !== undefined) {
    const port = Number(extra.streamPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return { error: `--stream-port "${extra.streamPort}" is not a port from 1024 to 65535.` };
    body.stream_port = port;
  }
  if (extra.streamPath !== undefined) {
    if (!extra.streamPath.startsWith('/')) return { error: `--stream-path "${extra.streamPath}" must start with /.` };
    body.stream_path = extra.streamPath;
  }

  if (extra.outbound !== undefined) {
    if (!OUTBOUND.includes(extra.outbound as PhoneOutbound)) return { error: `--outbound is ${OUTBOUND.join(' or ')}.` };
    body.outbound = extra.outbound;
  }

  if (extra.greeting !== undefined && extra.noGreeting) return { error: 'Pass --greeting <text> or --no-greeting, not both.' };
  // `--greeting=` (empty) resets it, the same as --no-greeting.
  if (extra.greeting !== undefined) body.greeting = extra.greeting.trim() ? extra.greeting : null;
  if (extra.noGreeting) body.greeting = null;

  // The call voice: only the fields named; an empty value clears one, --no-voice all.
  const voice: Record<string, string | null> = {};
  for (const [flag, field] of VOICE_FLAGS) {
    const value = extra[flag];
    if (value !== undefined) voice[field] = value.trim() || null;
  }
  if (extra.noVoice && Object.keys(voice).length > 0) return { error: 'Pass --voice-* options or --no-voice, not both.' };
  if (Object.keys(voice).length > 0) body.voice = voice;
  if (extra.noVoice) body.voice = null;

  if (extra.allowAll && extra.allow.length > 0) return { error: 'Pass --allow <+number,…> or --allow-all, not both.' };
  if (extra.allow.length > 0) {
    const parsed = parseAllowedNumbers(extra.allow);
    if ('invalid' in parsed) return { error: `--allow "${parsed.invalid}" is not a phone number. Use E.164, e.g. +14155550123.` };
    if (parsed.numbers.length === 0) return { error: '--allow needs at least one phone number.' };
    body.sender_policy = { mode: 'restricted', allowed_numbers: parsed.numbers };
  }
  if (extra.allowAll) body.sender_policy = { mode: 'allow_all', allowed_numbers: [] };

  if (extra.label !== undefined) {
    if (!extra.label.trim()) return { error: '--label cannot be empty.' };
    body.label = extra.label;
  }
  return { body };
}

/** The call voice in one line: `Ava · Ashley · de · "Thanks for calling."`, or the defaults. */
function voiceLabel(n: PhoneNumberView): string {
  const v = n.voice;
  if (!v) return 'default';
  return [v.name, v.voice, v.language, v.model, v.greeting && `"${v.greeting}"`, v.style && `style: ${v.style}`].filter(Boolean).join(' · ') || 'default';
}

function shareLabel(share: PhoneNumberView['share']): string {
  return share === 'me' ? 'only you' : toWorkspaceAlias(share);
}

function sendersLabel(n: PhoneNumberView): string {
  return n.sender_policy.mode === 'restricted' ? `only ${n.sender_policy.allowed_numbers.join(', ') || 'nobody'}` : 'anyone';
}

function callsLabel(n: PhoneNumberView): string {
  if (n.inbound_calls === 'stream') return `stream → :${n.stream_port ?? 8090}${n.stream_path ?? '/'}`;
  return n.inbound_calls === 'forward' ? `forward → ${n.forward_to ?? '(no number)'}` : n.inbound_calls;
}

function printNumbersTable(numbers: PhoneNumberView[]): void {
  const numW = Math.max(...numbers.map((n) => n.phone_number.length), 6);
  const labelW = Math.max(...numbers.map((n) => n.label.length), 5);
  const callsW = Math.max(...numbers.map((n) => callsLabel(n).length), 5);
  const agentW = Math.max(...numbers.map((n) => (n.agent_name ?? 'default').length), 5);
  process.stdout.write(
    `  ${C.dim}${pad('NUMBER', numW)}  ${pad('LABEL', labelW)}  ${pad('SHARE', 9)}  ${pad('CALLS', callsW)}  ${pad('OUTBOUND', 12)}  ${pad('AGENT', agentW)}  DEFAULT${C.reset}\n`,
  );
  for (const n of numbers) {
    process.stdout.write(
      `  ${C.bold}${pad(n.phone_number, numW)}${C.reset}  ${pad(n.label, labelW)}  ${pad(shareLabel(n.share), 9)}  ` +
        `${pad(callsLabel(n), callsW)}  ${pad(n.outbound, 12)}  ${pad(n.agent_name ?? `${C.faded}default${C.reset}`, agentW)}  ` +
        `${n.is_default ? `${C.green}yes${C.reset}` : `${C.faded}no${C.reset}`}\n`,
    );
  }
  for (const n of numbers) {
    if (!n.delivery?.failing_since) continue;
    process.stdout.write(
      `  ${C.yellow}!${C.reset} ${n.phone_number}: delivery fails since ${n.delivery.failing_since}` +
        `${n.delivery.last_failure_message ? ` ${C.dim}(${n.delivery.last_failure_message})${C.reset}` : ''}\n`,
    );
  }
}

function printNumber(n: PhoneNumberView): void {
  const row = (k: string, v: string) => `         ${pad(k, 10)} ${C.dim}${v}${C.reset}\n`;
  process.stdout.write(
    `${status.ok('phone')}  ${C.bold}${n.phone_number}${C.reset}${n.is_default ? `  ${C.green}default${C.reset}` : ''}\n` +
      row('label', n.label) +
      row('share', shareLabel(n.share)) +
      row('agent', n.agent_name ?? 'workspace default') +
      row('senders', sendersLabel(n)) +
      row('calls', callsLabel(n)) +
      row('outbound', n.outbound === 'any' ? 'any number' : 'replies only') +
      row('greeting', n.greeting ?? '—') +
      row('voice', voiceLabel(n)) +
      row('id', n.connection_id),
  );
}

/** The positional arguments after the action, joined: `set 415 555 0123` names one number. */
function refArg(positionals: string[]): string | undefined {
  const joined = positionals.join(' ').trim();
  return joined || undefined;
}

/** A refusal code the API puts in the error body. */
function errorCode(err: unknown): string | undefined {
  const body = err instanceof ApiError ? err.body : (err as { body?: unknown } | null)?.body;
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The phone refusals with a next step; every other error goes to surfaceApiError. */
function phoneApiError(err: unknown): number {
  const feature = ((err as { body?: { feature?: unknown } } | null)?.body)?.feature;
  if (feature === PHONE_FLAG) {
    process.stderr.write(`${status.err(PHONE_OFF_LINE)}\n`);
    return 1;
  }
  const message = err instanceof Error ? err.message : String(err);
  const hint: Record<string, string> = {
    phone_unavailable: 'This server cannot buy numbers. Kortix Cloud has a carrier; a self-hosted server needs Telnyx configured.',
    insufficient_credits: 'Add credits, then try again. See the balance: kortix billing status',
    phone_number_unavailable: 'Search again: kortix channels phone search',
    phone_carrier_error: 'Nothing was bought or changed. Try again.',
  };
  const code = errorCode(err);
  if (code && hint[code]) {
    process.stderr.write(`${status.err(message)}\n  ${C.dim}${hint[code]}${C.reset}\n`);
    return 1;
  }
  return surfaceApiError(err);
}

function interactive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

export async function phoneCommand(
  ctxOpts: { projectArg?: string; hostArg?: string },
  rest: string[],
  extra: ExtraFlags,
  json: boolean,
): Promise<number> {
  // runChannels took every flag and the `phone` word out of `rest`.
  const [action = 'numbers', ...args] = rest.filter((a) => !a.startsWith('-'));
  const ref = refArg(args);

  // Usage errors before any request.
  if (action === 'search') {
    if (extra.numberType && !NUMBER_TYPES.includes(extra.numberType as (typeof NUMBER_TYPES)[number])) {
      return fail('--type is local or toll_free.');
    }
    if (extra.country && !/^[A-Za-z]{2}$/.test(extra.country)) return fail('--country is a 2-letter ISO code, e.g. US.');
    if (extra.limit !== undefined) {
      const n = Number(extra.limit);
      if (!Number.isInteger(n) || n < 1 || n > SEARCH_LIMIT_MAX) return fail(`--limit is a whole number from 1 to ${SEARCH_LIMIT_MAX}.`);
    }
  } else if (action === 'add' || action === 'buy') {
    if (ref && !normalizePhoneNumber(ref)) return fail(`"${ref}" is not a phone number. Use E.164, e.g. +14155550123.`);
    if (extra.share && extra.share !== 'me' && extra.share !== 'project') return fail('--share is me or workspace.');
    if (extra.numberType && !NUMBER_TYPES.includes(extra.numberType as (typeof NUMBER_TYPES)[number])) {
      return fail('--type is local or toll_free.');
    }
    if (extra.country && !/^[A-Za-z]{2}$/.test(extra.country)) return fail('--country is a 2-letter ISO code, e.g. US.');
    if (!extra.yes && (json || !interactive())) {
      return fail(
        extra.apiKey
          ? '`add --api-key` attaches the number from your Telnyx account, or buys one there that Telnyx bills you for. Pass --yes to go ahead.'
          : '`add` buys a real phone number. Workspace credits pay its setup and its rent every 30 days until you release it. Pass --yes to buy it.',
      );
    }
  } else if (action === 'set') {
    if (!ref) return fail('Usage: kortix channels phone set <number|connection_id> [options]');
  } else if (action === 'rm' || action === 'remove' || action === 'release') {
    if (!ref) return fail('Usage: kortix channels phone rm <number|connection_id> --yes');
    if (!extra.yes) {
      return fail(
        `\`rm\` removes ${ref} from this workspace. A number Kortix bought goes back to the carrier and cannot be recovered; a number from your own Telnyx account stays there. Pass --yes to remove it.`,
      );
    }
  } else if (!['numbers', 'ls', 'list', 'status'].includes(action)) {
    return fail(`unknown phone action "${action}": numbers|search|add|set|rm`);
  }

  const patch = action === 'set' ? buildPhonePatch(extra) : null;
  if (patch && 'error' in patch) return fail(patch.error);
  if (patch && Object.keys(patch.body).length === 0) {
    return fail(
      'Pass at least one of --agent, --no-agent, --inbound-calls, --stream-port, --stream-path, --forward-to, --no-forward-to, --outbound, --greeting, --no-greeting, --voice-language, --voice, --voice-name, --voice-style, --voice-greeting, --voice-model, --no-voice, --allow, --allow-all, --label.',
    );
  }

  const ctx = await resolveProjectContext(ctxOpts);
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}/channels/phone`;
  const list = () => ctx.client.get<PhoneNumbersResponse>(`${base}/numbers`);
  /**
   * The number `ref` names: its phone number (any notation), connection id or label.
   * Listed with the flag off too, so `rm` gives back a number the workspace still holds.
   */
  const pick = async (): Promise<PhoneNumberView | number> => {
    const resp = await list();
    const wanted = normalizePhoneNumber(ref!);
    const found = resp.numbers.find(
      (n) => n.connection_id === ref || (wanted !== null && n.phone_number === wanted) || n.label.toLowerCase() === ref!.toLowerCase(),
    );
    if (!found) {
      process.stderr.write(`${status.err(`No phone number "${ref}" in this workspace. List them: kortix channels phone numbers`)}\n`);
      return 1;
    }
    return found;
  };

  try {
    switch (action) {
      case 'search': {
        const resp = await ctx.client.get<{ numbers: AvailableNumber[] }>(
          `${base}/available${query({
            country: extra.country?.toUpperCase(),
            type: extra.numberType,
            area_code: extra.areaCode,
            contains: extra.contains,
            limit: extra.limit,
          })}`,
        );
        if (json) {
          emitJson(resp);
          return 0;
        }
        if (resp.numbers.length === 0) {
          process.stdout.write(`${C.dim}No numbers match. Try another --area-code, --contains or --country.${C.reset}\n`);
          return 0;
        }
        const numW = Math.max(...resp.numbers.map((n) => n.phone_number.length), 6);
        const regionW = Math.max(...resp.numbers.map((n) => (n.region ?? '—').length), 6);
        process.stdout.write(`  ${C.dim}${pad('NUMBER', numW)}  ${pad('REGION', regionW)}  FEATURES${C.reset}\n`);
        for (const n of resp.numbers) {
          process.stdout.write(`  ${C.bold}${pad(n.phone_number, numW)}${C.reset}  ${pad(n.region ?? '—', regionW)}  ${C.dim}${n.features.join(', ')}${C.reset}\n`);
        }
        process.stdout.write(
          `\n  Buy one: ${C.cyan}kortix channels phone add ${resp.numbers[0]!.phone_number} --yes${C.reset} ${C.dim}(workspace credits pay setup and rent every 30 days)${C.reset}\n`,
        );
        return 0;
      }
      case 'add':
      case 'buy': {
        const phoneNumber = ref ? normalizePhoneNumber(ref)! : undefined;
        if (!extra.yes) {
          const what = phoneNumber ?? `the first ${extra.numberType === 'toll_free' ? 'toll-free' : 'local'} number${extra.areaCode ? ` in area code ${extra.areaCode}` : ''} (${(extra.country ?? 'US').toUpperCase()})`;
          const ok = await confirm(
            `Buy ${C.bold}${what}${C.reset}? Workspace credits pay its setup and its rent every 30 days until you release it.`,
            false,
            { onEndOfInput: false },
          );
          if (!ok) {
            process.stdout.write(`${C.dim}Cancelled. Nothing was bought.${C.reset}\n`);
            return 0;
          }
        }
        const body: Record<string, unknown> = {};
        if (phoneNumber) body.phone_number = phoneNumber;
        if (extra.country) body.country = extra.country.toUpperCase();
        if (extra.numberType) body.type = extra.numberType;
        if (extra.areaCode) body.area_code = extra.areaCode;
        if (extra.share) body.share = extra.share;
        if (extra.label) body.label = extra.label;
        if (extra.agent) body.agent_name = extra.agent;
        // Your own Telnyx account: the number is attached (or bought) there, and Telnyx bills you directly.
        const apiKey = extra.apiKey === '-' ? readFileSync(0, 'utf-8').trim() : extra.apiKey;
        if (apiKey) body.api_key = apiKey;
        const added = await ctx.client.post<PhoneNumberView>(`${base}/numbers`, body);
        if (json) {
          emitJson(added);
          return 0;
        }
        process.stdout.write(`${status.ok(`Bought ${added.phone_number}`)}\n`);
        printNumber(added);
        process.stdout.write(`\n  Configure it: ${C.cyan}kortix channels phone set ${added.phone_number} --inbound-calls agent${C.reset}\n`);
        return 0;
      }
      case 'set': {
        const target = await pick();
        if (typeof target === 'number') return target;
        const body = (patch as { body: Record<string, unknown> }).body;
        const forwardTo = 'forward_to' in body ? body.forward_to : target.forward_to;
        if (body.inbound_calls === 'forward' && !forwardTo) {
          return fail('--inbound-calls forward needs a number to forward to: add --forward-to <+number>.');
        }
        const updated = await ctx.client.patch<PhoneNumberView>(`${base}/numbers/${encodeURIComponent(target.connection_id)}`, body);
        if (json) {
          emitJson(updated);
          return 0;
        }
        process.stdout.write(`${status.ok(`Updated ${updated.phone_number}`)}\n`);
        printNumber(updated);
        return 0;
      }
      case 'rm':
      case 'remove':
      case 'release': {
        const target = await pick();
        if (typeof target === 'number') return target;
        await ctx.client.delete(`${base}/numbers/${encodeURIComponent(target.connection_id)}`);
        if (json) {
          emitJson({ ok: true, connection_id: target.connection_id, phone_number: target.phone_number });
          return 0;
        }
        process.stdout.write(`${status.ok(`Released ${target.phone_number}`)} ${C.dim}to the carrier. Its rent stops.${C.reset}\n`);
        return 0;
      }
      default: {
        const resp = await list();
        if (json) {
          emitJson(resp);
          return 0;
        }
        if (!resp.enabled) {
          process.stdout.write(`${C.dim}phone${C.reset}  ${PHONE_OFF_REASON}\n`);
          if (resp.numbers.length === 0) return 0;
          // Off, the workspace still holds its numbers: they stay listed so they can be removed.
          printNumbersTable(resp.numbers);
          process.stdout.write(`${C.dim}Texts and calls to these numbers are ignored. Remove one:${C.reset} ${C.cyan}kortix channels phone rm <number> --yes${C.reset}\n`);
          return 0;
        }
        if (resp.numbers.length === 0) {
          process.stdout.write(
            resp.available
              ? `${C.dim}No phone numbers yet.${C.reset} Find one: ${C.cyan}kortix channels phone search --area-code 415${C.reset}\n`
              : `${C.dim}No phone numbers. This server has no phone carrier, so it cannot buy one.${C.reset}\n`,
          );
          return 0;
        }
        printNumbersTable(resp.numbers);
        return 0;
      }
    }
  } catch (err) {
    return phoneApiError(err);
  }
}
