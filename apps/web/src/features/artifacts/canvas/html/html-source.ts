/**
 * An artboard's HTML as the design editor changes it. The file is the only
 * truth: every edit here is made to the parsed source (never to the live page,
 * whose scripts may have rewritten it) and the source is written back whole.
 *
 * An element is named by its `tid`: its number among the source's elements in
 * document order, from 0 (`<html>`), as an HTML parser reads them — the same
 * addressing Claude's Design canvas uses. The page a person sees is drawn from
 * a copy of the source with `data-kx-tid` on each element, so a click on the
 * live page names a source element; an element a script made has no tid and
 * resolves to its nearest source ancestor.
 */

export const TID_ATTR = 'data-kx-tid';

export interface HtmlSource {
  doc: Document;
  /** What came before `<html>` in the file (the doctype, comments), kept as written. */
  prolog: string;
}

/** Elements that hold text a person retypes in place. */
const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'span', 'a', 'button', 'li', 'label', 'strong', 'em', 'b', 'i', 'small', 'blockquote', 'figcaption', 'td', 'th', 'dt', 'dd', 'code', 'pre', 'summary', 'caption', 'legend']);
const VOID_OR_MEDIA = new Set(['img', 'video', 'svg', 'canvas', 'iframe', 'picture', 'input', 'textarea', 'select', 'hr', 'br']);

export function parseSource(html: string): HtmlSource {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const at = html.search(/<html[\s>]/i);
  const prolog = at > 0 ? html.slice(0, at) : /^\s*<!doctype/i.test(html) ? '' : '';
  const doctype = /<!doctype[^>]*>/i.exec(html)?.[0];
  return { doc, prolog: at > 0 ? prolog : doctype ? `${doctype}\n` : '<!doctype html>\n' };
}

/** The source as a file: its prolog, `<html>…</html>`, then any comments written after it. */
export function serializeSource(src: HtmlSource): string {
  const after: string[] = [];
  for (let node = src.doc.documentElement.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType === 8) after.push(`<!--${(node as Comment).data}-->`);
  }
  return `${src.prolog}${src.doc.documentElement.outerHTML}${after.length ? `\n${after.join('\n')}` : ''}\n`;
}

/** Every element of the source in document order: index = tid. */
export function elements(doc: Document): Element[] {
  return [doc.documentElement, ...Array.from(doc.documentElement.querySelectorAll('*'))];
}

export function byTid(doc: Document, tid: number): Element | null {
  return elements(doc)[tid] ?? null;
}

export function tidOf(doc: Document, el: Element): number {
  return elements(doc).indexOf(el);
}

/**
 * The page to draw: the source with a tid on every element, a `<base>` so its
 * relative files load from the artifact, and the bridge script first in
 * `<head>`. Never saved.
 */
export function renderForEditing(src: HtmlSource, baseHref: string, bridge: string): string {
  const copy = src.doc.cloneNode(true) as Document;
  elements(copy).forEach((el, i) => el.setAttribute(TID_ATTR, String(i)));
  const head = copy.head ?? copy.documentElement.insertBefore(copy.createElement('head'), copy.body);
  if (!copy.querySelector('base')) {
    const base = copy.createElement('base');
    base.setAttribute('href', baseHref);
    head.insertBefore(base, head.firstChild);
  }
  const script = copy.createElement('script');
  script.setAttribute('data-kx-ui', '');
  script.textContent = bridge;
  head.insertBefore(script, head.firstChild);
  return `${src.prolog}${copy.documentElement.outerHTML}`;
}

export type ElementKind = 'text' | 'image' | 'shape' | 'other';

export function kindOf(el: Element): ElementKind {
  const tag = el.tagName.toLowerCase();
  if (tag === 'img' || tag === 'picture' || tag === 'video' || tag === 'svg') return 'image';
  if (TEXT_TAGS.has(tag)) return 'text';
  if (!VOID_OR_MEDIA.has(tag) && el.children.length === 0 && (el.textContent ?? '').trim()) return 'text';
  if (['div', 'section', 'main', 'header', 'footer', 'nav', 'article', 'aside', 'figure', 'ul', 'ol', 'form'].includes(tag)) return 'shape';
  return 'other';
}

/** A short name for an element: its words, an image's alt, else its tag. */
export function labelOf(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag === 'img') return el.getAttribute('alt') || 'Image';
  const words = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return words ? (words.length > 60 ? `${words.slice(0, 59)}…` : words) : `<${tag}>`;
}

/** Whether a person may edit this element: in `<body>`, not a script or style. */
export function editable(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return !!el.closest('body') && tag !== 'body' && !['script', 'style', 'link', 'meta', 'template', 'noscript'].includes(tag);
}

// ── Edits ─────────────────────────────────────────────────────────────────────
// Each takes the source and returns the tid to select afterwards (or null).

function need(src: HtmlSource, tid: number): Element {
  const el = byTid(src.doc, tid);
  if (!el) throw new Error(`No element ${tid}`);
  return el;
}

/**
 * Inline style as declarations, split on `;` outside parentheses and quotes
 * (`url(a;b)`, `"x;y"`). Read and written as text, never through CSSOM, so a
 * value stays exactly as typed (`#ff0000` is not turned into `rgb(…)`).
 */
export function parseStyle(style: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let depth = 0, quote = '', start = 0;
  const push = (part: string) => {
    const i = part.indexOf(':');
    if (i > 0) out.push([part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim()]);
  };
  for (let i = 0; i < style.length; i++) {
    const c = style[i]!;
    if (quote) { if (c === quote && style[i - 1] !== '\\') quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) { push(style.slice(start, i)); start = i + 1; }
  }
  push(style.slice(start));
  return out;
}

export function styleOf(el: Element): Record<string, string> {
  return Object.fromEntries(parseStyle(el.getAttribute('style') ?? ''));
}

/** Set one inline style property; an empty value removes it. Inline style is what the panel edits, as in Claude's editor. */
export function setStyle(src: HtmlSource, tid: number, prop: string, value: string): number {
  const el = need(src, tid);
  const decls = parseStyle(el.getAttribute('style') ?? '');
  const name = prop.trim().toLowerCase();
  const at = decls.findIndex(([p]) => p === name);
  if (value.trim()) {
    if (at >= 0) decls[at] = [name, value.trim()];
    else decls.push([name, value.trim()]);
  } else if (at >= 0) decls.splice(at, 1);
  if (decls.length) el.setAttribute('style', decls.map(([p, v]) => `${p}: ${v}`).join('; '));
  else el.removeAttribute('style');
  return tid;
}

export function setStyles(src: HtmlSource, tid: number, styles: Record<string, string>): number {
  for (const [prop, value] of Object.entries(styles)) setStyle(src, tid, prop, value);
  return tid;
}

export function setAttr(src: HtmlSource, tid: number, name: string, value: string | null): number {
  const el = need(src, tid);
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
  return tid;
}

/**
 * Text typed in place: the element's children become `html`, cleaned to text
 * and inline marks (what contenteditable produces), never scripts or handlers.
 */
export function setText(src: HtmlSource, tid: number, html: string): number {
  const el = need(src, tid);
  const scratch = src.doc.createElement('div');
  scratch.innerHTML = html;
  for (const bad of Array.from(scratch.querySelectorAll('script, style, iframe, object, embed, link, meta'))) bad.remove();
  for (const node of Array.from(scratch.querySelectorAll('*'))) {
    for (const attr of Array.from(node.attributes)) {
      if (attr.name.startsWith('on') || attr.name === TID_ATTR || attr.name === 'contenteditable' || (attr.name === 'href' && /^\s*javascript:/i.test(attr.value))) node.removeAttribute(attr.name);
    }
  }
  el.innerHTML = scratch.innerHTML;
  return tid;
}

export function remove(src: HtmlSource, tid: number): number | null {
  const el = need(src, tid);
  const parent = el.parentElement;
  el.remove();
  return parent && editable(parent) ? tidOf(src.doc, parent) : null;
}

export function duplicate(src: HtmlSource, tid: number): number {
  const el = need(src, tid);
  const copy = el.cloneNode(true) as Element;
  el.after(copy);
  return tidOf(src.doc, copy);
}

/** Move among its siblings: -1 earlier, +1 later. */
export function move(src: HtmlSource, tid: number, by: -1 | 1): number {
  const el = need(src, tid);
  if (by < 0 && el.previousElementSibling) el.previousElementSibling.before(el);
  if (by > 0 && el.nextElementSibling) el.nextElementSibling.after(el);
  return tidOf(src.doc, el);
}

/**
 * Move an element to another place in the page: into `parent`, before the
 * child `before` (null: as its last child). Refused into itself or inside
 * itself. Returns the element's new tid.
 */
export function moveTo(src: HtmlSource, tid: number, parentTid: number, beforeTid: number | null): number {
  const el = need(src, tid);
  const parent = need(src, parentTid);
  const before = beforeTid === null ? null : need(src, beforeTid);
  if (parent === el || el.contains(parent)) throw new Error('Cannot move an element into itself');
  if (!parent.closest('body')) throw new Error('Elements move only within the page body');
  if (before && before.parentElement !== parent) throw new Error('`before` is not a child of `parent`');
  if (before === el) return tidOf(src.doc, el);
  parent.insertBefore(el, before);
  return tidOf(src.doc, el);
}

/** Wrap in a flex row, flex column or grid: the editor's "Wrap in flex / grid". */
export function wrap(src: HtmlSource, tid: number, as: 'row' | 'column' | 'grid'): number {
  const el = need(src, tid);
  const box = src.doc.createElement('div');
  box.setAttribute('style', as === 'grid'
    ? 'display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px'
    : `display: flex; flex-direction: ${as}; gap: 16px`);
  el.before(box);
  box.appendChild(el);
  return tidOf(src.doc, box);
}

const HEADING_TEMPLATE = '<h2 style="margin: 0; font-size: 32px; line-height: 1.2">Heading</h2>';

export const INSERTS = {
  heading: HEADING_TEMPLATE,
  text: '<p style="margin: 0">Body text goes here.</p>',
  button: '<a href="#" style="display: inline-block; padding: 12px 20px; border-radius: 10px; background: #1d1d1b; color: #ffffff; text-decoration: none; font-weight: 600">Button</a>',
  image: '<img src="https://placehold.co/600x400/eeeeec/9a9a95?text=Image" alt="" style="display: block; width: 100%; height: auto; border-radius: 12px">',
  box: '<div style="padding: 24px; border-radius: 12px; background: #f3f3f1; min-height: 80px"></div>',
  row: '<div style="display: flex; flex-direction: row; gap: 16px"></div>',
  grid: '<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px"></div>',
} as const;
export type InsertKind = keyof typeof INSERTS;

/**
 * Insert a new element: inside the selected element when it can hold children
 * (as its last child), else right after it; with nothing selected, at the end
 * of `<body>`.
 */
export function insert(src: HtmlSource, tid: number | null, kind: InsertKind): number {
  const scratch = src.doc.createElement('div');
  scratch.innerHTML = INSERTS[kind];
  const node = scratch.firstElementChild!;
  const target = tid === null ? null : byTid(src.doc, tid);
  const container = target && editable(target) && kindOf(target) === 'shape' ? target : null;
  if (container) container.appendChild(node);
  else if (target && editable(target)) target.after(node);
  else (src.doc.body ?? src.doc.documentElement).appendChild(node);
  return tidOf(src.doc, node);
}

/** The `:root` custom properties the page declares in its `<style>`s: the page's levers (Tweaks). */
export function rootVariables(src: HtmlSource): Array<{ name: string; value: string }> {
  const out = new Map<string, string>();
  for (const style of Array.from(src.doc.querySelectorAll('style'))) {
    const css = style.textContent ?? '';
    for (const block of css.matchAll(/(^|})\s*:root\s*\{([^}]*)\}/g)) {
      for (const decl of block[2]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) {
        if (!out.has(decl[1]!)) out.set(decl[1]!, decl[2]!.trim());
      }
    }
  }
  return [...out].map(([name, value]) => ({ name, value }));
}

/** Change a `:root` custom property where it is declared (its first plain `:root` block). */
export function setRootVariable(src: HtmlSource, name: string, value: string): void {
  const esc = name.replace(/[-]/g, '\\-');
  for (const style of Array.from(src.doc.querySelectorAll('style'))) {
    const css = style.textContent ?? '';
    const re = new RegExp(`((?:^|})\\s*:root\\s*\\{[^}]*?${esc}\\s*:\\s*)([^;}]+)`);
    if (re.test(css)) {
      style.textContent = css.replace(re, (_m, head: string) => `${head}${value}`);
      return;
    }
  }
}
