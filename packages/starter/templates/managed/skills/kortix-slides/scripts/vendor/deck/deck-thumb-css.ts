/**
 * What a thumbnail and the page take from a deck's CSS. Framework-free.
 *
 * A thumbnail draws its slide in a shadow root. The deck's document selectors (`:root`, `html`,
 * `body`) are aimed at a wrapper inside that root (`THUMB_DOC`), never at `:host`: a `:host`
 * rule with `!important` beats the host's own style and can cover the whole app.
 *
 * The page receives only the deck's web fonts: stylesheets from the font hosts below, and the
 * `@font-face` rules of its inline CSS with font descriptors only. The browser's CSSOM parses
 * the CSS; this file filters the rules it returns.
 */
import { absoluteCssUrls, absoluteUrl } from './deck-urls';

/** The class of the wrapper that stands for the deck's `<html>` and `<body>` in a thumbnail. */
export const THUMB_DOC = 'kx-doc';

const DOC = `.${THUMB_DOC}`;

/** Selectors of a deck's CSS with `:root`, `html`, `body` and any `:host` aimed at `THUMB_DOC`. */
export function scopeSelectors(selector: string): string {
  let out = selector
    // `:host`, `:host(…)` and `:host-context(…)` (one level of parentheses).
    .replace(/:host(?:-context)?(?:\((?:[^()]|\([^()]*\))*\))?/gi, DOC)
    .replace(/(^|[\s,>+~(])(:root|html|body)(?=$|[\s,>+~:.[#)])/gi, `$1${DOC}`);
  // `html body`, `html > body`: one wrapper stands for both.
  const twice = new RegExp(
    `${DOC.replace('.', '\\.')}\\s*(?:[>+~]\\s*)?${DOC.replace('.', '\\.')}`,
    'g',
  );
  while (twice.test(out)) out = out.replace(twice, DOC);
  return out;
}

/** A CSSOM rule list (a sheet or a grouping rule) as `retargetRules` reads it. */
export interface CssRuleListLike {
  cssRules: ArrayLike<object>;
  deleteRule(index: number): void;
}

/** Grouping rules whose style rules are retargeted in place. */
const RECURSE = new Set([
  'CSSStyleRule',
  'CSSMediaRule',
  'CSSSupportsRule',
  'CSSContainerRule',
  'CSSLayerBlockRule',
]);
/** Rules that hold no selector: kept as they are. */
const KEEP = new Set([
  'CSSFontFaceRule',
  'CSSKeyframesRule',
  'CSSLayerStatementRule',
  'CSSPropertyRule',
  'CSSPageRule',
  'CSSCounterStyleRule',
  'CSSFontFeatureValuesRule',
  'CSSFontPaletteValuesRule',
  'CSSNamespaceRule',
  'CSSImportRule',
  'CSSNestedDeclarations',
]);

/**
 * Aim a deck sheet's selectors at `THUMB_DOC`, in place, through every grouping rule in
 * `RECURSE`. Any other rule that can hold selectors (`@scope`, whose `:scope` can be the host,
 * `@starting-style`, a rule this list does not know) is deleted, and so is a style rule the
 * browser leaves aimed at `:host`.
 */
export function retargetRules(list: CssRuleListLike): void {
  for (let i = list.cssRules.length - 1; i >= 0; i--) {
    const rule = list.cssRules[i] as {
      constructor: { name: string };
      selectorText?: string;
      cssRules?: ArrayLike<object>;
    };
    const kind = rule.constructor.name;
    if (KEEP.has(kind)) continue;
    if (!RECURSE.has(kind)) {
      list.deleteRule(i);
      continue;
    }
    if (kind === 'CSSStyleRule' && typeof rule.selectorText === 'string') {
      const next = scopeSelectors(rule.selectorText);
      if (next !== rule.selectorText) rule.selectorText = next;
      if (/:host\b/i.test(rule.selectorText)) {
        list.deleteRule(i);
        continue;
      }
    }
    if (rule.cssRules) retargetRules(rule as unknown as CssRuleListLike);
  }
}

const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.bunny.net', 'use.typekit.net']);

/** True for an https stylesheet URL on one of the font hosts. */
export function isFontStylesheet(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && FONT_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** The parts of a CSSOM rule this file reads (`CSSRule` in a browser). */
export interface CssRuleLike {
  type: number;
  href?: string;
  style?: { length: number; item(index: number): string; getPropertyValue(name: string): string };
  cssRules?: Iterable<CssRuleLike> | ArrayLike<CssRuleLike>;
}

const IMPORT_RULE = 3;
const FONT_FACE_RULE = 5;

const FONT_DESCRIPTORS = new Set([
  'font-family',
  'src',
  'font-style',
  'font-weight',
  'font-stretch',
  'font-display',
  'unicode-range',
  'font-feature-settings',
  'font-variation-settings',
  'font-named-instance',
  'ascent-override',
  'descent-override',
  'line-gap-override',
  'size-adjust',
]);

/** A font family name as a comparable key: quotes and case dropped. */
export const familyKey = (family: string) => family.trim().replace(/^['"]|['"]$/g, '').toLowerCase();

function fontFace(style: NonNullable<CssRuleLike['style']>, base: string, reserved: ReadonlySet<string>): string | null {
  // A family the page already declares (the app's own fonts): the deck's face would restyle the app.
  if (reserved.has(familyKey(style.getPropertyValue('font-family')))) return null;
  const decls: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const name = style.item(i).toLowerCase();
    if (!FONT_DESCRIPTORS.has(name)) continue;
    const value = style.getPropertyValue(name).trim();
    // CSSOM serializes values; a brace or a semicolon outside a string still never passes.
    if (!value || /[{};]/.test(value.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ''))) continue;
    decls.push(`${name}:${name === 'src' ? absoluteCssUrls(value, base) : value}`);
  }
  const has = (n: string) => decls.some((d) => d.startsWith(`${n}:`));
  return has('font-family') && has('src') ? `@font-face{${decls.join(';')}}` : null;
}

/**
 * The deck's web fonts from its parsed CSS: `stylesheets` are the `@import`s on a font host;
 * `css` holds its `@font-face` rules, rebuilt from font descriptors only. Nothing else passes,
 * and no face for a family in `reserved` (keys of `familyKey`: the page's own fonts).
 */
export function deckFontCss(
  rules: Iterable<CssRuleLike> | ArrayLike<CssRuleLike>,
  base: string,
  reserved: ReadonlySet<string> = new Set(),
): { stylesheets: string[]; css: string } {
  const stylesheets: string[] = [];
  const faces: string[] = [];
  const walk = (list: Iterable<CssRuleLike> | ArrayLike<CssRuleLike>) => {
    for (const rule of Array.from(list)) {
      if (rule.type === IMPORT_RULE && rule.href) {
        const url = absoluteUrl(rule.href, base);
        if (isFontStylesheet(url)) stylesheets.push(url);
      } else if (rule.type === FONT_FACE_RULE && rule.style) {
        const face = fontFace(rule.style, base, reserved);
        if (face) faces.push(face);
      } else if (rule.cssRules) {
        walk(rule.cssRules);
      }
    }
  };
  walk(rules);
  return { stylesheets, css: faces.join('\n') };
}

/**
 * Remove every `<style>` and `<link>` from a slide's markup and return the CSS text of its
 * `<style>` elements. A slide's own sheet must never sit in the thumbnail's shadow root as is:
 * the caller parses this text into a constructed sheet (no `@import`) and runs `retargetRules`
 * over it, like the deck's head sheet. A `<link>` cannot be retargeted, so it is dropped.
 */
export function takeSlideStyles(root: ParentNode): string {
  const css: string[] = [];
  for (const el of [...root.querySelectorAll('style, link')]) {
    if (el.localName.toLowerCase() === 'style') css.push(el.textContent ?? '');
    el.remove();
  }
  return css.join('\n');
}

/** The thumbnail host's box. Written after `all:initial`, which would reset it otherwise. */
const HOST_BOX =
  'display:block;position:relative;contain:strict;overflow:hidden;pointer-events:none;width:100%;height:100%';

/** Each declaration of `css` with `!important`: a rule from the shadow root never outranks it. */
const important = (css: string) =>
  css
    .split(';')
    .filter(Boolean)
    .map((decl) => `${decl}!important;`)
    .join('');

/**
 * The inline style of a thumbnail host: it cuts the shadow root off from the page, so a slide
 * draws as it does in the stage iframe. Inherited properties flow into a shadow root (a host in
 * a `<button>` passed `text-align:center` and the app's line height to every slide), so
 * `all:initial` resets them. `all` does not touch custom properties: each page variable in
 * `names` (read from the host's computed style) is set to `initial`, so a deck variable the
 * deck does not define stays undefined, as in the iframe. The deck's own `:root` variables
 * land on `.kx-doc` below the host and win. Every declaration is `!important`, so no CSS
 * from the shadow root can restyle the host.
 */
export function isolationCss(names: readonly string[]): string {
  const vars = [...new Set(names)].filter((n) => /^--[\w-]+$/.test(n)).map((n) => `${n}:initial;`);
  return important(`all:initial;${vars.join('')}${HOST_BOX}`);
}
