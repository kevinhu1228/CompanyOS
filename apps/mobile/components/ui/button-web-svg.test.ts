/**
 * A Button never resizes the SVG it holds on web (KRTX-5422). The web build
 * draws `KortixLoader`'s spinner as an SVG inside a spinning 20 pt box; a
 * Button rule that shrank every descendant SVG to 16 pt left the glyph in the
 * box's top-left corner, so it orbited the button's centre instead of sitting
 * on it. Native ignores these web-only classes; this keeps web the same.
 *
 * The classes go through the app's own Tailwind config, so the check reads the
 * CSS the web build ships, not the class string.
 */
import { describe, expect, mock, test } from 'bun:test';
import { createRequire } from 'node:module';
import tailwind from 'tailwindcss';

// Tailwind's own PostCSS (the app has no direct postcss dependency), typed to
// the part this test reads.
type CssRule = { selector: string; walkDecls(prop: RegExp, visit: (decl: { prop: string; value: string }) => void): void };
type PostCss = (plugins: unknown[]) => {
  process(css: string, options: { from: undefined }): Promise<{ root: { walkRules(visit: (rule: CssRule) => void): void } }>;
};
const postcss: PostCss = createRequire(require.resolve('tailwindcss'))('postcss');

mock.module('react-native', () => ({
  Platform: { OS: 'web', select: (o: Record<string, unknown>) => o.web ?? o.default },
  Pressable: () => null,
}));
// The real `cn` (`lib/utils/utils.ts`), without the barrel's native imports.
mock.module('@/lib/utils/index', () => import('@/lib/utils/utils'));
mock.module('@/components/ui/text', () => ({ TextClassContext: { Provider: () => null } }));

const { buttonVariants } = await import('./button');
const config = require('../../tailwind.config.js');

const SIZES = ['default', 'sm', 'lg', 'xl', 'icon', 'icon-lg', 'icon-xl', 'icon-md', 'icon-sm'] as const;
const VARIANTS = ['default', 'destructive', 'outline', 'secondary', 'ghost', 'link'] as const;

async function svgSizingRules(classes: string): Promise<string[]> {
  const { root } = await postcss([tailwind({ ...config, content: [{ raw: classes }] })]).process('@tailwind utilities;', {
    from: undefined,
  });
  const rules: string[] = [];
  root.walkRules((rule) => {
    if (!/\bsvg\b/.test(rule.selector)) return;
    rule.walkDecls(/^(width|height)$/, (decl) => rules.push(`${rule.selector} { ${decl.prop}: ${decl.value} }`));
  });
  return rules;
}

describe('Button on web', () => {
  test('no size or variant sets the width or height of an SVG inside it', async () => {
    const classes = SIZES.flatMap((size) => VARIANTS.map((variant) => buttonVariants({ size, variant }))).join(' ');
    expect(await svgSizingRules(classes)).toEqual([]);
  });

  test('the check sees a descendant SVG sizing rule when one is there', async () => {
    expect(await svgSizingRules("[&_svg:not([class*='size-'])]:size-4")).toHaveLength(2);
  });
});
