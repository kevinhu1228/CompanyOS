/**
 * How the agent sounds on a phone call in `agent` mode. The call runs on the
 * session's voice relay (`@kortix/voice`, port 6902, `/stream`), and these are
 * the per-call options that relay reads from its query string
 * (`packages/voice/src/server.ts` `open()`):
 *
 *   language → `lang`    the language the call starts in (speech, disclosure)
 *   voice    → `voice`   a voice id of the speech catalog, like `Ashley`
 *   name     → `agent`   what the assistant calls itself
 *   style    → `style`   how it talks: persona and instructions
 *   greeting → `hello`   its first line, said after the AI disclosure
 *   model    → `llm`     the agent model of the call (`kortix/<provider>/<model>`)
 *
 * A number stores its settings in its account metadata (`voice`) for every
 * agent call it takes or places. `place_call` may override them for one call.
 * A field left unset keeps the relay's default.
 */
export interface PhoneCallVoice {
  language?: string;
  voice?: string;
  name?: string;
  style?: string;
  greeting?: string;
  model?: string;
}

/** A change to the settings: a string sets a field, null clears it, a missing key keeps it. */
export type PhoneCallVoicePatch = { [K in keyof PhoneCallVoice]?: string | null };

const FIELDS = ['language', 'voice', 'name', 'style', 'greeting', 'model'] as const;

export const PHONE_VOICE_LIMITS = { style: 600, greeting: 300 } as const;

const RULES: Record<(typeof FIELDS)[number], { test: (v: string) => boolean; error: string }> = {
  language: { test: (v) => /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/i.test(v), error: 'voice.language is a language code, like en, de or pt-BR' },
  voice: { test: (v) => /^[\w.-]{1,80}$/.test(v), error: 'voice.voice is a voice id, like Ashley (letters, digits, _ . -, up to 80)' },
  name: { test: (v) => /^\p{L}[\p{L}\p{N} .'-]{0,31}$/u.test(v), error: "voice.name is a name of up to 32 letters, digits, spaces and . ' -" },
  style: { test: (v) => v.length <= PHONE_VOICE_LIMITS.style, error: `voice.style is at most ${PHONE_VOICE_LIMITS.style} characters` },
  greeting: { test: (v) => v.length <= PHONE_VOICE_LIMITS.greeting, error: `voice.greeting is at most ${PHONE_VOICE_LIMITS.greeting} characters` },
  model: { test: (v) => /^(kortix\/)?[\w.-]+\/[\w.:-]+$/.test(v), error: 'voice.model is a model id, like kortix/anthropic/claude-haiku-5.5' },
};

/** The relay takes only `kortix/<provider>/<model>`: `anthropic/x` is stored as `kortix/anthropic/x`. */
function normalize(field: (typeof FIELDS)[number], value: string): string {
  if (field === 'language') return value.toLowerCase();
  if (field === 'model' && !/^kortix\/[\w.-]+\/[\w.:-]+$/.test(value)) return `kortix/${value}`;
  return value;
}

/**
 * A `voice` object from a request. A string sets the field (an empty one
 * clears it), null clears it. Unknown keys are refused, so a misspelled field
 * never saves silently. `null` for the whole object clears every field.
 */
export function parsePhoneCallVoice(raw: unknown): { voice: PhoneCallVoicePatch | null } | { error: string; code: string } {
  if (raw === null) return { voice: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'voice is an object: language, voice, name, style, greeting, model', code: 'invalid_voice' };
  const out: PhoneCallVoicePatch = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = FIELDS.find((f) => f === key);
    if (!field) return { error: `voice has no field "${key}": use language, voice, name, style, greeting, model`, code: 'invalid_voice' };
    if (value === null || value === undefined) {
      out[field] = null;
      continue;
    }
    if (typeof value !== 'string') return { error: `voice.${field} is a string`, code: 'invalid_voice' };
    const text = value.trim();
    if (!text) {
      out[field] = null;
      continue;
    }
    if (!RULES[field].test(text)) return { error: RULES[field].error, code: 'invalid_voice' };
    out[field] = normalize(field, text);
  }
  return { voice: out };
}

/** `base` changed by `patch` (a null patch changes nothing); null when no field is left. */
export function mergePhoneCallVoice(base: PhoneCallVoice | null, patch: PhoneCallVoicePatch | null): PhoneCallVoice | null {
  const out: PhoneCallVoice = {};
  for (const field of FIELDS) {
    const value = patch && field in patch ? patch[field] : base?.[field];
    if (typeof value === 'string' && value) out[field] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** The settings stored on a number (or carried in a call's token), with every unknown or malformed field dropped. */
export function readPhoneCallVoice(raw: unknown): PhoneCallVoice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: PhoneCallVoice = {};
  for (const field of FIELDS) {
    const value = (raw as Record<string, unknown>)[field];
    if (typeof value === 'string' && value && RULES[field].test(value)) out[field] = value;
  }
  return Object.keys(out).length ? out : null;
}

const RELAY_PARAM: Record<(typeof FIELDS)[number], string> = {
  language: 'lang',
  voice: 'voice',
  name: 'agent',
  style: 'style',
  greeting: 'hello',
  model: 'llm',
};

/**
 * The relay query parameters of a call's voice, each `&key=value` with the
 * value URL-encoded: the call's own override first, then the number's.
 * Empty when neither sets anything.
 */
export function phoneVoiceRelayQuery(number: PhoneCallVoice | null, call: PhoneCallVoice | null): string {
  const voice = { ...number, ...call };
  return FIELDS.filter((field) => voice[field])
    .map((field) => `&${RELAY_PARAM[field]}=${encodeURIComponent(voice[field]!)}`)
    .join('');
}
