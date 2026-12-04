/**
 * Who a config save is for and why, cleaned into values Platinum stores.
 *
 * Platinum's rule (PR #3899, `docs/volumes.md`, "Fields" and "Characters")
 * answers 400 and writes nothing for: `kind` over 32 code points, `id` over
 * 128, `label` over 200, `message` over 2,000; a blank value; a control
 * character (only a message keeps `\n` and `\t`); a lone surrogate; and, in
 * `kind`, `id` and `label`, a bidi control (U+202A to U+202E, U+2066 to
 * U+2069) or a line or paragraph separator (U+2028, U+2029). A value is blank
 * when nothing is left after the general categories Z and C and the fillers
 * U+115F, U+1160, U+3164, U+FFA0 and U+2800 are taken out.
 *
 * A person's display name or an agent's name must never make a config save
 * fail, so this removes what Platinum refuses instead of refusing the save:
 * it drops the refused characters, trims, caps the length by code points, and
 * falls back when the value is blank (label → id → kind). A blank message is
 * not sent. The save keeps a second net for a rule this file does not know
 * yet (config-volume/index.ts: a plan Platinum answers 400 is sent once more
 * with the label replaced by the id and no message).
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import type { VolumeAttribution } from '../../drives/volumes';

/** Unicode code points each field may hold (Platinum's `ATTRIBUTION_LIMITS`). */
export const ATTRIBUTION_LIMITS = { kind: 32, id: 128, label: 200, message: 2000 } as const;

// The character classes are built from code points: Platinum's own list, in one place.
const chars = (...points: number[]) => points.map((p) => String.fromCodePoint(p)).join('');
const range = (from: number, to: number) => `${chars(from)}-${chars(to)}`;
const FILLERS = chars(0x115f, 0x1160, 0x3164, 0xffa0, 0x2800);
const NAME_FORMAT = `${range(0x202a, 0x202e)}${range(0x2066, 0x2069)}${chars(0x2028, 0x2029)}`;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Refused in `kind`, `id` and `label`: every control character, the bidi controls, the line and paragraph separators. */
const NAME_REFUSED = new RegExp(`[\\p{Cc}${NAME_FORMAT}]`, 'gu');
/** Refused in a message: every control character but a newline and a tab. */
const MESSAGE_REFUSED = /[^\P{Cc}\n\t]/gu;
/** A code point a reader sees: not in the general categories C or Z, not a filler. */
const VISIBLE = new RegExp(`[^\\p{C}\\p{Z}${FILLERS}]`, 'u');

function clean(value: string, refused: RegExp, max: number): string | null {
  const kept = value.replace(LONE_SURROGATE, '').replace(refused, '').trim();
  const points = [...kept];
  const capped = points.length <= max ? kept : points.slice(0, max).join('').trim();
  return VISIBLE.test(capped) ? capped : null;
}

const name = (value: string | null | undefined, max: number) => (value ? clean(value, NAME_REFUSED, max) : null);

/** An author's id cleaned as Platinum stores it; null when nothing visible is left (null, empty, or only refused characters). */
export function cleanAuthorId(id: string | null | undefined): string | null {
  return name(id, ATTRIBUTION_LIMITS.id);
}

const AUTHOR_KINDS: ReadonlySet<string> = new Set<ConfigAuthor['kind']>(['person', 'agent', 'system']);

/**
 * A stored author kind as a reader shows it. Platinum types
 * `on_behalf_of.kind` as any string: a kind the API does not know is
 * Kortix's (`system`), as a version that names no author is.
 */
export function authorKindOf(kind: string | null | undefined): ConfigAuthor['kind'] {
  return kind && AUTHOR_KINDS.has(kind) ? (kind as ConfigAuthor['kind']) : 'system';
}

/** `on_behalf_of` and `message` for a config save by `author`, every value one Platinum accepts. */
export function configAttribution(author: ConfigAuthor, message: string | null | undefined): VolumeAttribution {
  const kind = name(author.kind, ATTRIBUTION_LIMITS.kind) ?? 'system';
  // A system author has no id: its kind names it, because Platinum needs one.
  const id = cleanAuthorId(author.id) ?? kind;
  const label = name(author.label, ATTRIBUTION_LIMITS.label) ?? id;
  const said = message ? clean(message, MESSAGE_REFUSED, ATTRIBUTION_LIMITS.message) : null;
  return { on_behalf_of: { kind, id, label }, ...(said ? { message: said } : {}) };
}

/** The plainest attribution: the label is the id, no message. What a save sends after Platinum refused the cleaned one. */
export function plainAttribution(said: VolumeAttribution): VolumeAttribution {
  return { on_behalf_of: { ...said.on_behalf_of, label: said.on_behalf_of.id } };
}
