/**
 * An agent's Markdown answer → Slack Block Kit, for every reply the platform
 * posts into a Slack thread.
 *
 * Agents write GitHub-flavored Markdown. A regex pass to `mrkdwn` cut into
 * 3,000-character `section` blocks showed it as a wall of text: tables as raw
 * pipes, flattened lists, every long section behind "Show more". This renders
 * each Markdown element as the block Slack built for it:
 *
 *   # H1, ## H2          → `header` (plain text, ≤150 chars)
 *   ### H3 and deeper    → a bold line on top of the paragraph that follows
 *   paragraphs           → `rich_text` sections (bold, italic, strike, code,
 *                          links, mentions, emoji as real elements)
 *   - / 1. lists         → `rich_text_list`, nested by `indent`, numbering kept
 *   - [ ] task lists     → list items marked ☐ / ☑
 *   > quotes             → `rich_text_quote`
 *   ```code```           → `rich_text_preformatted`, with the fence language
 *   | tables |           → a native `table` block: bold header row, numeric
 *                          columns right-aligned. Slack's skill allows one
 *                          table per message, so a second table becomes
 *                          monospace text.
 *   ---                  → `divider`
 *   ![alt](https://…)    → `image` (alone in its paragraph)
 *
 * Slack's own syntax passes through: `<https://…|label>` links, `<@U…>`,
 * `<#C…>`, `<!here>`, `<!subteam^…>` and `<!date^…>` become their rich_text
 * elements, `:emoji:` becomes an emoji element, and `*bold*` (single
 * asterisks, the mrkdwn the Slack skill taught) stays bold.
 *
 * Why `rich_text` and not Slack's `markdown` block: rich_text is the
 * composer's own format, so an answer reads like any message in the channel;
 * it carries real mention elements; and it has no 12,000-character cap per
 * message. Each element gets its own block, so spacing never depends on how a
 * client joins adjacent sections.
 *
 * The renderer is pure and bounded: `maxBlocks` and `maxChars` cap the output,
 * and what does not fit is reported as `truncated` for the caller to say so.
 */
import { Lexer, getDefaults, type Token, type Tokens } from 'marked';

type Json = Record<string, unknown>;

export type SlackBlock = Json;

/** Slack's documented limits that the renderer and the sanitizer enforce. */
export const SLACK_LIMITS = {
  /** Blocks in one message. */
  messageBlocks: 50,
  /** A `header` block's plain text. */
  headerText: 150,
  /** A `section` text object, and every mrkdwn/plain text object. */
  sectionText: 3000,
  /** `section.fields`: count and each field's text. */
  sectionFields: 10,
  fieldText: 2000,
  /** `context` elements. */
  contextElements: 10,
  /** `actions` elements. */
  actionsElements: 25,
  /** A button's label. */
  buttonText: 75,
  /** A `table`: rows including the header, cells per row, chars across all cells. */
  tableRows: 100,
  tableColumns: 20,
  tableChars: 10_000,
  /** `rich_text_list.indent`, as `blocks.validate` enforces it. */
  listIndent: 8,
  /** `image.alt_text` and `image.image_url`. */
  imageAltText: 2000,
  imageUrl: 3000,
  /** `block_id`, `action_id`. */
  blockId: 255,
  actionId: 255,
  /** Every `markdown` block of a message together. */
  markdownChars: 12_000,
  /** `card` fields and actions; `carousel` cards. */
  cardTitle: 150,
  cardBody: 200,
  cardActions: 3,
  carouselCards: 10,
  /** `data_visualization` blocks in one message. */
  dataVisualizations: 2,
  /** A message's `blocks` as JSON: `blocks.validate` rejects 100,001 characters or more. */
  blocksJson: 100_000,
} as const;

/** How much text one rendered answer carries before it is cut. */
const DEFAULT_MAX_CHARS = 12_000;
/** One rich_text block's text. Slack documents no cap; a section's is 3,000. */
const RICH_TEXT_BLOCK_CHARS = 3000;
/**
 * Markdown lexed per answer: twice the character budget, at most 24,000.
 * Marked is quadratic on some inputs (`_a` × 16,000: 76 ms; × 32,000: 284 ms),
 * and source past twice the budget cannot reach the output anyway.
 */
const SOURCE_MAX = 24_000;
/**
 * Container markers on one line past this depth are dropped before lexing:
 * marked recurses once per `>` or `1.`, and 16,000 of them overflowed the stack.
 */
const MAX_NESTING = 8;
const NEST_MARKER = '(?:>|[-*+](?=[ \\t])|\\d{1,9}[.)](?=[ \\t]))[ \\t]*';
/**
 * JSON the rendered blocks may take. Every styled run is its own element, so
 * 12,000 characters of `*a* *a*` serialize to ~240,000; the rest of
 * `blocksJson` is left for the caller's own blocks.
 */
const RENDER_JSON_MAX = SLACK_LIMITS.blocksJson - 20_000;
const DEEP_NESTING = new RegExp(`^([ \\t]*(?:${NEST_MARKER}){${MAX_NESTING}})(?:${NEST_MARKER})+`, 'gm');

export interface RenderOptions {
  /** Blocks the answer may use; the caller reserves room for its own. */
  maxBlocks?: number;
  /** Characters of answer text across all blocks. */
  maxChars?: number;
  /** False renders images as links: Slack rejects a whole message when it cannot fetch one. */
  images?: boolean;
  /** False renders every table as monospace text (the message already holds a `table`). */
  table?: boolean;
}

export interface RenderedAnswer {
  blocks: SlackBlock[];
  /** Some of the answer did not fit in `maxBlocks` / `maxChars`. */
  truncated: boolean;
}

// ── Slack's own `<…>` syntax ─────────────────────────────────────────────────
// Marked would read `<https://x|label>` as a link to "https://x|label" and
// `<@U1>` as text. The tokens are swapped for private-use placeholders before
// lexing and resolved into elements afterwards; inside code they read raw.

const SLOT_OPEN = '';
const SLOT_CLOSE = '';
const SLOT = new RegExp(`${SLOT_OPEN}(\\d+)${SLOT_CLOSE}`, 'g');
// Each class excludes the delimiter that ends it and the `<` that opens the
// next token, so an unclosed `<` costs one bounded scan and never backtracks
// across the rest of the answer.
const SLACK_TOKEN = /<((?:https?:\/\/|mailto:)[^|<>\s]{1,3000}|@[UW][A-Z0-9]{2,30}|#[CG][A-Z0-9]{2,30}|![a-z]{2,20}(?:\^[^|<>\n]{0,200})?)(?:\|([^<>\n]{0,500}))?>/g;

interface Slotted {
  text: string;
  slots: string[];
}

function stashSlackTokens(markdown: string): Slotted {
  const slots: string[] = [];
  const text = markdown.replace(SLACK_TOKEN, (m) => `${SLOT_OPEN}${slots.push(m) - 1}${SLOT_CLOSE}`);
  return { text, slots };
}

/** Placeholders back to the agent's raw text (code, plain-text fields). */
function unslot(text: string, slots: string[]): string {
  return text.replace(SLOT, (_, i) => slots[Number(i)] ?? '');
}

/** A Slack token's label as plain text: `<url|label>` → label, `<@U1>` → @U1. */
function slotPlain(raw: string): string {
  const m = /^<([^|>]*)(?:\|([^>]*))?>$/.exec(raw);
  if (!m) return raw;
  const [, target = '', label] = m;
  if (label) return target.startsWith('@') || target.startsWith('#') ? `${target[0]}${label}` : label;
  if (target.startsWith('!')) return `@${target.slice(1).split('^')[0]}`;
  return target;
}

// ── Inline → rich_text elements ──────────────────────────────────────────────

interface Style {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
}

type Inline = Json & { type: string };

const ENTITY: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decodeEntities = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITY[e] ?? e);

function styleOf(style: Style): Json | undefined {
  const out: Json = {};
  if (style.bold) out.bold = true;
  if (style.italic) out.italic = true;
  if (style.strike) out.strike = true;
  if (style.code) out.code = true;
  return Object.keys(out).length ? out : undefined;
}

function textEl(text: string, style: Style): Inline {
  const s = styleOf(style);
  return s ? { type: 'text', text, style: s } : { type: 'text', text };
}

// `:name:` outside a word, so `10:30:00` stays a time; `:a::b:` is two emoji.
// A name needs a letter (or is +1 / -1).
const EMOJI = /(?<!\w):([a-z0-9_+'-]{1,60}):(?::skin-tone-([2-6]):)?(?!\w)/gi;

function emojiOk(name: string): boolean {
  return /[a-z]/i.test(name) || name === '+1' || name === '-1';
}

/** One Slack `<…>` token as its rich_text element. */
function slotElement(raw: string, style: Style): Inline {
  const m = /^<([^|>]*)(?:\|([^>]*))?>$/.exec(raw);
  const target = m?.[1] ?? '';
  const label = m?.[2];
  const s = styleOf(style);
  if (target.startsWith('@')) return { type: 'user', user_id: target.slice(1) };
  if (target.startsWith('#')) return { type: 'channel', channel_id: target.slice(1) };
  if (target.startsWith('!')) {
    const [name = '', ...rest] = target.slice(1).split('^');
    if (name === 'here' || name === 'channel' || name === 'everyone') return { type: 'broadcast', range: name };
    if (name === 'subteam' && rest[0]) return { type: 'usergroup', usergroup_id: rest[0] };
    if (name === 'date' && rest[0] && /^\d+$/.test(rest[0]) && rest[1]) {
      return {
        type: 'date',
        timestamp: Number(rest[0]),
        format: rest[1],
        ...(rest[2] ? { url: rest[2] } : {}),
        fallback: label || rest[1],
      };
    }
    return textEl(label || `@${name}`, style);
  }
  const link: Inline = { type: 'link', url: target };
  if (label) link.text = label;
  if (s && !style.code) link.style = s;
  return link;
}

/** Plain text with Slack tokens and emoji split out into their elements. */
function textElements(text: string, style: Style, slots: string[]): Inline[] {
  const out: Inline[] = [];
  const pushText = (t: string) => {
    if (!t) return;
    if (style.code) {
      out.push(textEl(t, style));
      return;
    }
    let last = 0;
    for (const m of t.matchAll(EMOJI)) {
      const name = m[1] ?? '';
      if (!emojiOk(name)) continue;
      const idx = m.index ?? 0;
      if (idx > last) out.push(textEl(t.slice(last, idx), style));
      const emoji: Inline = { type: 'emoji', name: name.toLowerCase() };
      if (m[2]) emoji.skin_tone = Number(m[2]);
      out.push(emoji);
      last = idx + m[0].length;
    }
    if (last < t.length) out.push(textEl(t.slice(last), style));
  };
  const decoded = decodeEntities(text);
  let last = 0;
  for (const m of decoded.matchAll(SLOT)) {
    const idx = m.index ?? 0;
    pushText(decoded.slice(last, idx));
    const raw = slots[Number(m[1])] ?? '';
    out.push(style.code ? textEl(raw, style) : slotElement(raw, style));
    last = idx + m[0].length;
  }
  pushText(decoded.slice(last));
  return out;
}

/** The plain text of inline tokens: link labels, code, Slack tokens as labels. */
function plainText(tokens: Token[] | undefined, slots: string[]): string {
  if (!tokens) return '';
  let out = '';
  for (const t of tokens) {
    const tok = t as Tokens.Generic;
    if (tok.type === 'br') out += '\n';
    else if (tok.type === 'image') out += (tok as Tokens.Image).text || (tok as Tokens.Image).href;
    else if (tok.type === 'codespan') out += unslot((tok as Tokens.Codespan).text, slots);
    else if (Array.isArray(tok.tokens) && tok.tokens.length) out += plainText(tok.tokens as Token[], slots);
    else out += typeof tok.text === 'string' ? decodeEntities(tok.text) : '';
  }
  return out.replace(SLOT, (_, i) => slotPlain(slots[Number(i)] ?? ''));
}

function inlineElements(tokens: Token[] | undefined, style: Style, slots: string[]): Inline[] {
  const out: Inline[] = [];
  for (const t of tokens ?? []) {
    const tok = t as Tokens.Generic;
    switch (tok.type) {
      case 'strong':
        out.push(...inlineElements(tok.tokens, { ...style, bold: true }, slots));
        break;
      case 'em': {
        // `*x*` is bold in Slack's mrkdwn, which agents were taught to write;
        // `_x_` is italic in both dialects.
        const single = typeof tok.raw === 'string' && /^\*(?!\*)/.test(tok.raw);
        out.push(...inlineElements(tok.tokens, single ? { ...style, bold: true } : { ...style, italic: true }, slots));
        break;
      }
      case 'del':
        out.push(...inlineElements(tok.tokens, { ...style, strike: true }, slots));
        break;
      case 'codespan':
        // Marked leaves code text raw: `&amp;` in backticks is what the agent typed.
        out.push(textEl(unslot((tok as Tokens.Codespan).text, slots), { ...style, code: true }));
        break;
      case 'br':
        out.push(textEl('\n', {}));
        break;
      case 'link': {
        const link = tok as Tokens.Link;
        // `[label](<https://…>)`: the destination's angle brackets were stashed
        // as a Slack token; the URL is what is inside them.
        const href = unslot(link.href, slots).replace(/^<([^<>|]+)>$/, '$1');
        const label = plainText(link.tokens, slots);
        if (/^(https?:\/\/|mailto:)/i.test(href)) {
          const el: Inline = { type: 'link', url: href.slice(0, SLACK_LIMITS.imageUrl) };
          if (label && label !== href) el.text = label;
          const s = styleOf({ bold: style.bold, italic: style.italic, strike: style.strike });
          if (s) el.style = s;
          out.push(el);
        } else {
          out.push(...textElements(label || href, style, slots));
        }
        break;
      }
      case 'image': {
        const img = tok as Tokens.Image;
        const href = unslot(img.href, slots).replace(/^<([^<>|]+)>$/, '$1');
        if (/^https?:\/\//i.test(href)) out.push({ type: 'link', url: href, text: img.text || href });
        else out.push(...textElements(img.text || href, style, slots));
        break;
      }
      case 'html':
        out.push(...textElements(/^<br\s*\/?>$/i.test(tok.raw.trim()) ? '\n' : tok.raw, style, slots));
        break;
      default:
        if (Array.isArray(tok.tokens) && tok.tokens.length) {
          out.push(...inlineElements(tok.tokens as Token[], style, slots));
        } else if (typeof tok.text === 'string') {
          out.push(...textElements(tok.text, style, slots));
        }
    }
  }
  return mergeText(out);
}

/** Adjacent text elements of one style become one. */
function mergeText(elements: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const el of elements) {
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text' && el.type === 'text' && JSON.stringify(prev.style) === JSON.stringify(el.style)) {
      prev.text = `${prev.text as string}${el.text as string}`;
    } else {
      out.push({ ...el });
    }
  }
  return out;
}

function elementsChars(elements: Inline[]): number {
  let n = 0;
  for (const el of elements) {
    if (typeof el.text === 'string') n += el.text.length;
    else if (typeof el.url === 'string') n += el.url.length;
    else n += 8;
  }
  return n;
}

/** Trim trailing/leading whitespace-only text so blocks carry no blank lines. */
function trimElements(elements: Inline[]): Inline[] {
  const out = elements.map((e) => ({ ...e }));
  while (out.length && out[0]!.type === 'text' && !(out[0]!.text as string).trim()) out.shift();
  while (out.length && out[out.length - 1]!.type === 'text' && !(out[out.length - 1]!.text as string).trim()) out.pop();
  const first = out[0];
  if (first?.type === 'text') first.text = (first.text as string).replace(/^\s+/, '');
  const last = out[out.length - 1];
  if (last?.type === 'text') last.text = (last.text as string).replace(/\s+$/, '');
  return out;
}

/** Cut elements to `max` characters of text, at a word when one is near. */
function cutElements(elements: Inline[], max: number): Inline[] {
  const out: Inline[] = [];
  let left = max;
  for (const el of elements) {
    if (left <= 0) break;
    const len = typeof el.text === 'string' ? el.text.length : typeof el.url === 'string' ? el.url.length : 8;
    if (len <= left || el.type !== 'text') {
      out.push(el);
      left -= len;
      continue;
    }
    const text = el.text as string;
    const space = text.lastIndexOf(' ', left);
    out.push({ ...el, text: `${text.slice(0, space > left * 0.6 ? space : left)}…` });
    left = 0;
  }
  return out;
}

// ── Blocks ───────────────────────────────────────────────────────────────────

function section(elements: Inline[]): Json {
  return { type: 'rich_text_section', elements };
}

function richText(...elements: Json[]): SlackBlock {
  return { type: 'rich_text', elements };
}

function preformatted(text: string, language?: string): SlackBlock {
  const el: Json = { type: 'rich_text_preformatted', elements: [{ type: 'text', text }] };
  if (language) el.language = language;
  return richText(el);
}

const NUMERIC_CELL = /^[-+−]?[$€£¥₹]?\s?\d[\d,.\s]*(?:%|[kKmMbB]|x)?$/;

function isNumericColumn(cells: string[]): boolean {
  const filled = cells.map((c) => c.trim()).filter((c) => c && c !== '-' && c !== '—');
  return filled.length > 0 && filled.every((c) => NUMERIC_CELL.test(c));
}

/** A table as monospace text, columns padded to their widest cell. */
function tableAsText(header: string[], rows: string[][]): string {
  const cols = Math.max(header.length, ...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) =>
    Math.min(40, Math.max(header[i]?.length ?? 0, ...rows.map((r) => r[i]?.length ?? 0))),
  );
  const line = (cells: string[]) =>
    // Widths stop at 40 so one long cell cannot push every column right; the
    // cell itself is never cut.
    widths.map((w, i) => (cells[i] ?? '').padEnd(w)).join('  ').trimEnd();
  return [line(header), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

interface Ctx {
  slots: string[];
  blocks: SlackBlock[];
  maxBlocks: number;
  charsLeft: number;
  truncated: boolean;
  images: boolean;
  tableUsed: boolean;
  /** A `###` heading waiting to sit on top of the next paragraph. */
  lead: Inline[] | null;
  /** Paragraph elements gathered into one rich_text section. */
  para: Inline[];
}

function room(ctx: Ctx): boolean {
  if (ctx.blocks.length >= ctx.maxBlocks || ctx.charsLeft <= 0) {
    ctx.truncated = true;
    return false;
  }
  return true;
}

function push(ctx: Ctx, block: SlackBlock, chars: number): boolean {
  if (!room(ctx)) return false;
  ctx.blocks.push(block);
  ctx.charsLeft -= chars;
  return true;
}

function flushPara(ctx: Ctx): void {
  const lead = ctx.lead;
  ctx.lead = null;
  let elements = ctx.para;
  ctx.para = [];
  if (lead) elements = elements.length ? [...lead, textEl('\n', {}), ...elements] : lead;
  elements = trimElements(mergeText(elements));
  if (!elements.length) return;
  // A long run of paragraphs splits at paragraph breaks into blocks of
  // RICH_TEXT_BLOCK_CHARS, then is cut to what the answer has left.
  for (const chunk of splitElements(elements, RICH_TEXT_BLOCK_CHARS)) {
    if (!room(ctx)) return;
    const fitted = elementsChars(chunk) > ctx.charsLeft ? cutElements(chunk, ctx.charsLeft) : chunk;
    if (fitted !== chunk) ctx.truncated = true;
    push(ctx, richText(section(trimElements(fitted))), elementsChars(fitted));
  }
}

/** Split elements into runs of at most `max` text characters, at "\n\n" when possible. */
function splitElements(elements: Inline[], max: number): Inline[][] {
  if (elementsChars(elements) <= max) return [elements];
  const runs: Inline[][] = [];
  let cur: Inline[] = [];
  let size = 0;
  for (const el of elements) {
    const parts =
      el.type === 'text' ? (el.text as string).split(/(?<=\n\n)/).map((text) => ({ ...el, text })) : [el];
    for (const part of parts) {
      const len = elementsChars([part]);
      if (size + len > max && cur.length) {
        runs.push(cur);
        cur = [];
        size = 0;
      }
      if (len > max && part.type === 'text') {
        // One paragraph longer than a block: cut it hard at a space.
        let text = part.text as string;
        while (text.length > max) {
          const space = text.lastIndexOf(' ', max);
          const at = space > max * 0.6 ? space : max;
          runs.push([{ ...part, text: text.slice(0, at) }]);
          text = text.slice(at);
        }
        cur = [{ ...part, text }];
        size = text.length;
        continue;
      }
      cur.push(part);
      size += len;
    }
  }
  if (cur.length) runs.push(cur);
  return runs.map(trimElements).filter((r) => r.length);
}

/** The inline content of a list item, and its nested lists. */
function itemContent(item: Tokens.ListItem, ctx: Ctx): { inline: Inline[]; nested: Tokens.List[]; trailing: Inline[] } {
  const head: Inline[] = [];
  const tail: Inline[] = [];
  const nested: Tokens.List[] = [];
  for (const t of item.tokens) {
    if (t.type === 'list') {
      nested.push(t as Tokens.List);
      continue;
    }
    if (t.type === 'space') continue;
    // Text after a nested list stays after it (`trailing`), never above it.
    const inline = nested.length ? tail : head;
    if (inline.length) inline.push(textEl('\n', {}));
    if (t.type === 'text' || t.type === 'paragraph' || t.type === 'heading') {
      inline.push(...inlineElements((t as Tokens.Text).tokens ?? [t], {}, ctx.slots));
    } else if (t.type === 'code') {
      inline.push(textEl(unslot((t as Tokens.Code).text, ctx.slots), { code: true }));
    } else if (t.type === 'table') {
      // A list item holds no table block: the table reads as aligned code text.
      const table = t as Tokens.Table;
      const header = table.header.map((c) => plainText(c.tokens, ctx.slots).trim());
      const rows = table.rows.map((r) => r.map((c) => plainText(c.tokens, ctx.slots).trim()));
      inline.push(textEl(tableAsText(header, rows), { code: true }));
    } else {
      inline.push(...textElements(unslot(String((t as Tokens.Generic).raw ?? '').trim(), ctx.slots), {}, ctx.slots));
    }
  }
  if (item.task) head.unshift(textEl(item.checked ? '☑ ' : '☐ ', {}));
  return { inline: trimElements(mergeText(head)), nested, trailing: trimElements(mergeText(tail)) };
}

/**
 * A list as `rich_text_list` elements: one per run of items at one depth, as
 * Slack's composer writes nesting. An ordered run that resumes after a nested
 * list keeps counting through `offset`.
 */
function listElements(list: Tokens.List, indent: number, ctx: Ctx, out: Json[]): void {
  const style = list.ordered ? 'ordered' : 'bullet';
  const start = list.ordered && typeof list.start === 'number' ? list.start : 1;
  let run: Json[] = [];
  let emitted = 0;
  const flush = () => {
    if (!run.length) return;
    const el: Json = { type: 'rich_text_list', style, elements: run };
    if (indent > 0) el.indent = Math.min(indent, SLACK_LIMITS.listIndent);
    const offset = list.ordered ? start - 1 + emitted : 0;
    if (offset > 0) el.offset = offset;
    emitted += run.length;
    out.push(el);
    run = [];
  };
  for (const item of list.items) {
    const { inline, nested, trailing } = itemContent(item, ctx);
    run.push(section(inline.length ? inline : [textEl(' ', {})]));
    if (nested.length) {
      flush();
      for (const sub of nested) listElements(sub, indent + 1, ctx, out);
      if (trailing.length) {
        const el: Json = { type: 'rich_text_list', style: 'bullet', elements: [section(trailing)] };
        el.indent = Math.min(indent + 1, SLACK_LIMITS.listIndent);
        out.push(el);
      }
    }
  }
  flush();
}

function listChars(elements: Json[]): number {
  let n = 0;
  for (const list of elements) {
    for (const item of (list.elements as Json[]) ?? []) n += elementsChars((item.elements as Inline[]) ?? []);
  }
  return n;
}

function renderList(list: Tokens.List, ctx: Ctx): void {
  flushPara(ctx);
  const elements: Json[] = [];
  listElements(list, 0, ctx, elements);
  // Cut a list that would overrun the answer at whole items, then cut the one
  // item left when it alone is too long.
  let chars = listChars(elements);
  while (chars > ctx.charsLeft && (elements.length > 1 || ((elements[0]?.elements as Json[]) ?? []).length > 1)) {
    const items = elements[elements.length - 1]!.elements as Json[];
    const dropped = items.pop();
    if (!items.length) elements.pop();
    ctx.truncated = true;
    chars -= elementsChars((dropped?.elements as Inline[]) ?? []);
  }
  const only = (elements[0]?.elements as Json[] | undefined)?.[0];
  if (chars > ctx.charsLeft && only) {
    only.elements = cutElements((only.elements as Inline[]) ?? [], ctx.charsLeft);
    ctx.truncated = true;
    chars = listChars(elements);
  }
  if (elements.length) push(ctx, richText(...elements), chars);
}

function renderQuote(quote: Tokens.Blockquote, ctx: Ctx): void {
  flushPara(ctx);
  const inline: Inline[] = [];
  const walk = (tokens: Token[], prefix: string) => {
    for (const t of tokens) {
      if (t.type === 'space') continue;
      // A nested quote adds its own line break before its first line.
      if (inline.length && t.type !== 'blockquote') inline.push(textEl('\n', {}));
      if (t.type === 'paragraph' || t.type === 'text' || t.type === 'heading') {
        if (prefix) inline.push(textEl(prefix, {}));
        inline.push(...inlineElements((t as Tokens.Paragraph).tokens, t.type === 'heading' ? { bold: true } : {}, ctx.slots));
      } else if (t.type === 'list') {
        // A quote holds text only: list items become marked lines, nested
        // lists indented under their item.
        const quoteList = (list: Tokens.List, indent: string) => {
          const start = list.ordered && typeof list.start === 'number' ? list.start : 1;
          list.items.forEach((item, i) => {
            if (inline.length) inline.push(textEl('\n', {}));
            inline.push(textEl(`${prefix}${indent}${list.ordered ? `${start + i}. ` : '• '}`, {}));
            const { inline: content, nested, trailing } = itemContent(item, ctx);
            inline.push(...content);
            for (const sub of nested) quoteList(sub, `${indent}    `);
            if (trailing.length) inline.push(textEl(`\n${prefix}${indent}    `, {}), ...trailing);
          });
        };
        quoteList(t as Tokens.List, '');
      } else if (t.type === 'blockquote') {
        walk((t as Tokens.Blockquote).tokens, `${prefix}› `);
      } else if (t.type === 'code') {
        inline.push(textEl(unslot((t as Tokens.Code).text, ctx.slots), { code: true }));
      } else {
        inline.push(...textElements(String((t as Tokens.Generic).raw ?? '').trim(), {}, ctx.slots));
      }
    }
  };
  walk(quote.tokens, '');
  let elements = trimElements(mergeText(inline));
  if (!elements.length) return;
  if (elementsChars(elements) > Math.min(ctx.charsLeft, RICH_TEXT_BLOCK_CHARS)) {
    elements = cutElements(elements, Math.min(ctx.charsLeft, RICH_TEXT_BLOCK_CHARS));
    ctx.truncated = true;
  }
  push(ctx, richText({ type: 'rich_text_quote', elements }), elementsChars(elements));
}

function renderCode(code: Tokens.Code, ctx: Ctx): void {
  flushPara(ctx);
  let text = unslot(code.text, ctx.slots).replace(/\n+$/, '');
  if (!text.trim()) return;
  const cap = Math.min(ctx.charsLeft, RICH_TEXT_BLOCK_CHARS);
  if (text.length > cap) {
    const nl = text.lastIndexOf('\n', cap);
    text = `${text.slice(0, nl > cap * 0.5 ? nl : cap)}\n…`;
    ctx.truncated = true;
  }
  const lang = (code.lang ?? '').trim().split(/\s/)[0]?.toLowerCase() ?? '';
  push(ctx, preformatted(text, /^[a-z0-9+#.-]{1,24}$/.test(lang) ? lang : undefined), text.length);
}

function cellElements(cell: Tokens.TableCell, ctx: Ctx, header: boolean): Inline[] {
  return trimElements(inlineElements(cell.tokens, header ? { bold: true } : {}, ctx.slots));
}

function renderTable(table: Tokens.Table, ctx: Ctx, allowTable: boolean): void {
  flushPara(ctx);
  const headerText = table.header.map((c) => plainText(c.tokens, ctx.slots).trim());
  const rowText = table.rows.map((r) => r.map((c) => plainText(c.tokens, ctx.slots).trim()));
  const cols = Math.max(table.header.length, ...table.rows.map((r) => r.length));
  // Only the rows a `table` block can show count against its character cap.
  const chars = [...headerText, ...rowText.slice(0, SLACK_LIMITS.tableRows - 1).flat()].reduce((n, s) => n + s.length, 0);

  const asText = () => {
    let text = tableAsText(headerText, rowText);
    const cap = Math.min(ctx.charsLeft, RICH_TEXT_BLOCK_CHARS);
    if (text.length > cap) {
      const nl = text.lastIndexOf('\n', cap);
      text = `${text.slice(0, nl > 0 ? nl : cap)}\n…`;
      ctx.truncated = true;
    }
    push(ctx, preformatted(text), text.length);
  };

  // One `table` per message, ≤20 columns, ≤10,000 characters: anything else
  // reads as aligned monospace text instead of being dropped.
  if (!allowTable || ctx.tableUsed || cols > SLACK_LIMITS.tableColumns || chars > Math.min(SLACK_LIMITS.tableChars, ctx.charsLeft)) {
    asText();
    return;
  }

  const bodyRows = table.rows.slice(0, SLACK_LIMITS.tableRows - 1);
  const cut = table.rows.length - bodyRows.length;
  const pad = (cells: Json[]) => {
    while (cells.length < cols) cells.push({ type: 'raw_text', text: ' ' });
    return cells;
  };
  const cell = (c: Tokens.TableCell, header: boolean): Json => {
    const elements = cellElements(c, ctx, header);
    const plain = elements.length === 1 && elements[0]!.type === 'text' && !elements[0]!.style;
    if (!elements.length) return { type: 'raw_text', text: ' ' };
    if (plain) return { type: 'raw_text', text: elements[0]!.text as string };
    return { type: 'rich_text', elements: [section(elements)] };
  };
  const rows = [pad(table.header.map((c) => cell(c, true))), ...bodyRows.map((r) => pad(r.map((c) => cell(c, false))))];
  const columnSettings = Array.from({ length: cols }, (_, i) => {
    const declared = table.align[i];
    const body = rowText.map((r) => r[i] ?? '');
    const align = declared ?? (isNumericColumn(body) ? 'right' : 'left');
    const setting: Json = { align };
    const avg = body.reduce((n, s) => n + s.length, 0) / Math.max(1, body.length);
    if (avg > 32) setting.is_wrapped = true;
    return setting;
  });
  if (push(ctx, { type: 'table', column_settings: columnSettings, rows }, chars)) {
    ctx.tableUsed = true;
    if (cut > 0) {
      ctx.truncated = true;
      push(ctx, { type: 'context', elements: [{ type: 'mrkdwn', text: `_${cut} more row${cut === 1 ? '' : 's'} not shown._` }] }, 24);
    }
  }
}

function renderHeading(heading: Tokens.Heading, ctx: Ctx): void {
  flushPara(ctx);
  const text = plainText(heading.tokens, ctx.slots).replace(/\s+/g, ' ').trim();
  if (!text) return;
  if (heading.depth <= 2 && text.length <= SLACK_LIMITS.headerText) {
    push(ctx, { type: 'header', text: { type: 'plain_text', text, emoji: true } }, text.length);
    return;
  }
  ctx.lead = trimElements(inlineElements(heading.tokens, { bold: true }, ctx.slots));
}

function renderParagraph(p: Tokens.Paragraph, ctx: Ctx): void {
  const only = p.tokens.filter((t) => !(t.type === 'text' && !(t as Tokens.Text).text.trim()));
  if (ctx.images && only.length === 1 && only[0]!.type === 'image') {
    const img = only[0] as Tokens.Image;
    const url = unslot(img.href, ctx.slots).replace(/^<([^<>|]+)>$/, '$1');
    if (/^https:\/\//i.test(url) && url.length <= SLACK_LIMITS.imageUrl) {
      flushPara(ctx);
      const alt = (img.text || 'Image').slice(0, SLACK_LIMITS.imageAltText);
      push(ctx, { type: 'image', image_url: url, alt_text: alt }, alt.length);
      return;
    }
  }
  const elements = inlineElements(p.tokens, {}, ctx.slots);
  if (ctx.para.length) ctx.para.push(textEl('\n\n', {}));
  ctx.para.push(...elements);
}

function renderTokens(tokens: Token[], ctx: Ctx, allowTable: boolean): void {
  for (const t of tokens) {
    // Blank lines and link definitions render nothing, so they never mark the
    // answer truncated.
    if (t.type === 'space' || t.type === 'def') continue;
    if (!room(ctx)) return;
    switch (t.type) {
      case 'heading':
        renderHeading(t as Tokens.Heading, ctx);
        break;
      case 'paragraph':
        renderParagraph(t as Tokens.Paragraph, ctx);
        break;
      case 'text':
        // A bare text token at block level (rare): treat as a paragraph.
        renderParagraph({ type: 'paragraph', raw: t.raw, text: (t as Tokens.Text).text, tokens: (t as Tokens.Text).tokens ?? [t] } as Tokens.Paragraph, ctx);
        break;
      case 'list':
        renderList(t as Tokens.List, ctx);
        break;
      case 'blockquote':
        renderQuote(t as Tokens.Blockquote, ctx);
        break;
      case 'code':
        renderCode(t as Tokens.Code, ctx);
        break;
      case 'table':
        renderTable(t as Tokens.Table, ctx, allowTable);
        break;
      case 'hr': {
        flushPara(ctx);
        const prev = ctx.blocks[ctx.blocks.length - 1];
        if (prev && prev.type !== 'divider') push(ctx, { type: 'divider' }, 0);
        break;
      }
      case 'html': {
        const raw = unslot(t.raw, ctx.slots).trim();
        if (raw && !/^<!--[\s\S]*-->$/.test(raw)) {
          if (ctx.para.length) ctx.para.push(textEl('\n\n', {}));
          ctx.para.push(...textElements(stripTags(raw.replace(/<br\s*\/?>/gi, '\n')), {}, ctx.slots));
        }
        break;
      }
      default: {
        const raw = String((t as Tokens.Generic).raw ?? '').trim();
        if (raw) {
          if (ctx.para.length) ctx.para.push(textEl('\n\n', {}));
          ctx.para.push(...textElements(raw, {}, ctx.slots));
        }
      }
    }
  }
  flushPara(ctx);
}

/** Remove HTML tags until none is left: one pass turns `<<a>script>` into `<script>`. */
function stripTags(text: string): string {
  let out = text;
  for (let previous = ''; out !== previous; ) {
    previous = out;
    out = out.replace(/<\/?[a-z][^>]*>/gi, '');
  }
  return out;
}

const jsonSize = (v: unknown) => JSON.stringify(v).length;

/** The longest prefix of `items` for which `make(prefix)` serializes within `max`; null when none does. */
function longestFit<T>(items: T[], max: number, make: (prefix: T[]) => Json): Json | null {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonSize(make(items.slice(0, mid))) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? make(items.slice(0, lo)) : null;
}

/** A block cut down to `max` characters of JSON, or null when nothing of it fits. */
function shrinkBlock(block: SlackBlock, max: number): SlackBlock | null {
  if (block.type === 'table') {
    const [header, ...body] = block.rows as Json[][];
    return longestFit(body, max, (rows) => ({ ...block, rows: [header, ...rows] }));
  }
  if (block.type !== 'rich_text') return null;
  // Whole containers while they fit, then the leaves (or list items) of the next one.
  const containers = block.elements as Json[];
  const kept: Json[] = [];
  for (const c of containers) {
    if (jsonSize(richText(...kept, c)) <= max) {
      kept.push(c);
      continue;
    }
    const cut = longestFit((c.elements as Json[]) ?? [], max, (els) => richText(...kept, { ...c, elements: els }));
    return cut ?? (kept.length ? richText(...kept) : null);
  }
  return richText(...kept);
}

/** Keep the blocks within `RENDER_JSON_MAX` characters of JSON, cutting the one that crosses it. */
function fitJson(ctx: Ctx): void {
  // The array's brackets, and a comma after each block.
  let left = RENDER_JSON_MAX - 2;
  for (let i = 0; i < ctx.blocks.length; i++) {
    const size = jsonSize(ctx.blocks[i]) + 1;
    if (size <= left) {
      left -= size;
      continue;
    }
    ctx.truncated = true;
    const cut = shrinkBlock(ctx.blocks[i]!, left - 1);
    ctx.blocks.length = i;
    if (cut) ctx.blocks.push(cut);
    return;
  }
}

/**
 * Render a Markdown answer as Block Kit blocks.
 *
 * Empty input renders no blocks. A divider never opens or closes the answer.
 */
export function renderAnswerBlocks(markdown: string, opts: RenderOptions = {}): RenderedAnswer {
  const source = (typeof markdown === 'string' ? markdown : '').replace(/\r\n?/g, '\n').trim();
  const ctx: Ctx = {
    slots: [],
    blocks: [],
    maxBlocks: Math.max(1, opts.maxBlocks ?? SLACK_LIMITS.messageBlocks),
    charsLeft: Math.max(1, opts.maxChars ?? DEFAULT_MAX_CHARS),
    truncated: false,
    images: opts.images !== false,
    tableUsed: false,
    lead: null,
    para: [],
  };
  if (!source) return { blocks: [], truncated: false };
  let bounded = source;
  const cap = Math.min(SOURCE_MAX, Math.max(4_000, ctx.charsLeft * 2));
  if (bounded.length > cap) {
    const nl = bounded.lastIndexOf('\n', cap);
    bounded = bounded.slice(0, nl > cap / 2 ? nl : cap);
    ctx.truncated = true;
  }
  // Fenced code is literal: deep `>` / `1.` runs inside it stay as written.
  const flattened = bounded
    .split(/(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/m)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(DEEP_NESTING, '$1')))
    .join('');
  const stashed = stashSlackTokens(flattened);
  ctx.slots = stashed.slots;
  let tokens: Token[];
  try {
    // `breaks`: a single newline inside a paragraph stays a line break, as
    // agents stack `**Owner:** …` lines one under the other.
    tokens = Lexer.lex(stashed.text, { ...getDefaults(), gfm: true, breaks: true });
  } catch {
    // Marked threw on input it could not parse: show the answer as plain text.
    tokens = [{ type: 'paragraph', raw: stashed.text, text: stashed.text, tokens: [{ type: 'text', raw: stashed.text, text: stashed.text }] }];
  }
  renderTokens(tokens, ctx, opts.table !== false);
  fitJson(ctx);
  while (ctx.blocks.length && ctx.blocks[ctx.blocks.length - 1]!.type === 'divider') ctx.blocks.pop();
  while (ctx.blocks.length && ctx.blocks[0]!.type === 'divider') ctx.blocks.shift();
  return { blocks: ctx.blocks, truncated: ctx.truncated };
}


