import { INTERFACE_THEME_OPTIONS } from '@/features/layout/interface-theme';
import { TERMINAL_THEMES } from '@/lib/interface-themes';
import { WALLPAPERS } from '@kortix/ui/theme';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AppearanceTabView,
  COPY_KEY_ALIASES,
  DEFAULT_APPEARANCE_TAB_COPY,
  themeRowValue,
} from './appearance-tab';

/** A row's expected trigger label: the catalog entry for a Kortix row, the
 *  terminal theme's own name verbatim otherwise — mirrors `nameFor` in
 *  `appearance-tab.tsx`, which is not exported. */
const labelFor = (option: (typeof INTERFACE_THEME_OPTIONS)[number]): string =>
  option.kind === 'labelled' ? DEFAULT_APPEARANCE_TAB_COPY.themes[option.labelKey] : option.name;

/** Every heading in document order, as `h<level>:<text>` — the LEVEL is the
 *  point: the pane title is the one `h2`, every section an `h3` under it. */
const headings = (html: string): string[] =>
  [...html.matchAll(/<(h[23])[^>]*>([^<]*)<\/\1>/g)].map((m) => `${m[1]}:${m[2]}`);

const html = () => renderToStaticMarkup(<AppearanceTabView />);

// Theme, Rich answers and Fold finished work are rows of one card (row
// labels, not headings); the picker sections keep their own `h3`.
const EXPECTED_HEADINGS = ['h2:Appearance', 'h3:Conversation density', 'h3:Wallpaper'];

describe('AppearanceTabView', () => {
  test('renders injected locale copy instead of fixed English labels', () => {
    const out = renderToStaticMarkup(
      <AppearanceTabView
        copy={{
          theme: 'Тема',
          themeDescription: 'Изаберите изглед.',
          conversationDensity: 'Густина разговора',
          conversationDensityDescription: 'Колико детаља се приказује.',
          richAnswers: 'Богати одговори',
          richAnswersDescription: 'Прикажи поређења као визуелне приказе.',
          foldFinishedWork: 'Скупи завршени рад',
          foldFinishedWorkDescription: 'Кораци завршеног одговора се скупљају.',
          wallpaper: 'Позадина',
          wallpaperDescription: 'Позадина радног простора.',
          themes: {
            system: 'Системска',
            light: 'Светла',
            pureLight: 'Чиста светла',
            dark: 'Тамна',
            pureDark: 'Чиста тамна',
          },
          themeGroups: {
            kortix: 'Kortix',
            lightThemes: 'Светле теме',
            darkThemes: 'Тамне теме',
          },
          themeSearch: { placeholder: 'Претражи теме…', empty: 'Нема пронађених тема' },
          densities: { normal: 'Нормално', minimal: 'Минимално' },
          wallpapers: {
            dither: 'Дитеринг',
            ember: 'Жар',
            prism: 'Призма',
            tide: 'Плима',
            aurora: 'Аурора',
            dusk: 'Сумрак',
            eclipse: 'Помрачење',
            lagoon: 'Лагуна',
            cumulus: 'Кумулус',
            moss: 'Маховина',
            iris: 'Ирис',
            custom: 'Прилагођено',
            blank: 'Празно',
          },
          custom: DEFAULT_APPEARANCE_TAB_COPY.custom,
          defaultWallpaper: 'Подразумевано',
        }}
      />,
    );
    expect(out).toContain('Тема');
    expect(out).toContain('Густина разговора');
    expect(out).toContain('Богати одговори');
    expect(out).toContain('Системска');
    expect(out).toContain('Помрачење');
    expect(out).not.toContain('>Theme<');
  });

  test('theme leads, then density, rich answers, fold finished work, wallpaper — one h2, the rest h3', () => {
    expect(headings(html())).toEqual(EXPECTED_HEADINGS);
  });

  // The Select's own option list renders in a portal, which static
  // markup cannot reach — `INTERFACE_THEME_OPTIONS` is locked in
  // user-menu.test.tsx. What IS reachable is the trigger: it names and
  // previews the selection, for every one of the 117 rows (System, the 4
  // Kortix palettes, and all 39 terminal themes).
  test('the theme trigger names and previews every selectable theme', () => {
    expect(INTERFACE_THEME_OPTIONS.length).toBe(1 + 4 + TERMINAL_THEMES.length);
    for (const option of INTERFACE_THEME_OPTIONS) {
      const out = renderToStaticMarkup(<AppearanceTabView theme={option.value} />);
      expect(out).toContain(`>${labelFor(option)}<`);
      expect(out).toContain('id="appearance-theme"');
    }
  });

  // Every terminal theme's label is its own proper noun, sourced from the
  // generated JSON, never a translated `settings.appearance.themes` entry —
  // "Iceberg Dark" must never be looked up as a catalog key. (Sample ids avoid
  // names that are also Shiki code-theme ids; see code-theme.test.ts.)
  test('a terminal theme shows its own name, not a translation lookup', () => {
    const iceberg = INTERFACE_THEME_OPTIONS.find((o) => o.value === 'iceberg-dark');
    expect(iceberg?.kind).toBe('named');
    const out = renderToStaticMarkup(<AppearanceTabView theme="iceberg-dark" />);
    expect(out).toContain('>Iceberg Dark<');
  });

  test('each swatch previews its own palette scope', () => {
    const blue = renderToStaticMarkup(<AppearanceTabView theme="pure-dark" />);
    expect(blue).toContain('data-theme-preview="pure-dark"');
    // System previews both sides at the chosen palettes.
    const system = renderToStaticMarkup(
      <AppearanceTabView theme="system" themeChoice={{ light: 'light', dark: 'dark' }} />,
    );
    expect(system).toContain('data-theme-preview="light"');
    expect(system).toContain('data-theme-preview="dark"');
  });

  test('renders every wallpaper option', () => {
    const out = html();
    for (const wp of WALLPAPERS) expect(out).toContain(wp.name);
  });

  test('Theme, Rich answers and Fold finished work share one card of rows', () => {
    const out = html();
    const group = out.slice(out.indexOf('data-slot="settings-row-group"'));
    const card = group.slice(0, group.indexOf('Conversation density'));
    for (const label of ['Theme', 'Rich answers', 'Fold finished work']) expect(card).toContain(`>${label}<`);
  });

  /**
   * `data-density` scopes these assertions to the density cards — a bare
   * `role="radio"` match would also catch other radio groups on the pane.
   */
  const densityChecks = (out: string): Record<string, string> =>
    Object.fromEntries(
      [...out.matchAll(/aria-checked="(true|false)" data-density="(normal|minimal)"/g)].map((m) => [
        m[2],
        m[1],
      ]),
    );

  test('conversation density offers both modes as an exclusive radio pair, Normal selected by default', () => {
    const out = html();
    expect(densityChecks(out)).toEqual({ normal: 'true', minimal: 'false' });
    expect(out).toContain('>Normal</span>');
    expect(out).toContain('>Minimal</span>');
  });

  test('conversation density marks the selected card', () => {
    const minimal = renderToStaticMarkup(<AppearanceTabView conversationDensity="minimal" />);
    expect(densityChecks(minimal)).toEqual({ normal: 'false', minimal: 'true' });
  });
});

/**
 * KRTX-2468: cmdk marks the HIGHLIGHTED row `aria-selected`, and it highlights
 * the first row (System) when the list opens. A screen reader announced System
 * while Dark was applied. The list now opens with the applied theme's row
 * highlighted, as a native listbox does.
 */
describe('theme picker opening highlight', () => {
  const copy = DEFAULT_APPEARANCE_TAB_COPY;
  const option = (value: string) => INTERFACE_THEME_OPTIONS.find((o) => o.value === value)!;

  test('the list opens on the applied theme', () => {
    const source = readFileSync(join(import.meta.dir, 'appearance-tab.tsx'), 'utf8');
    expect(source).toContain('defaultValue={themeRowValue(theme, copy)}');
  });

  test('a row value names the theme, its id and its group: what search reads and the highlight names', () => {
    expect(themeRowValue('dark', copy)).toBe(`${labelFor(option('dark'))} dark ${copy.themeGroups.kortix}`);
    expect(themeRowValue('system', copy)).toBe(`${labelFor(option('system'))} system ${copy.themeGroups.kortix}`);
    const darkTerminal = INTERFACE_THEME_OPTIONS.find((o) => o.kind === 'named' && o.group === 'dark')!;
    const lightTerminal = INTERFACE_THEME_OPTIONS.find((o) => o.kind === 'named' && o.group === 'light')!;
    expect(themeRowValue(darkTerminal.value, copy)).toBe(`${labelFor(darkTerminal)} ${darkTerminal.value} ${copy.themeGroups.darkThemes}`);
    expect(themeRowValue(lightTerminal.value, copy)).toBe(`${labelFor(lightTerminal)} ${lightTerminal.value} ${copy.themeGroups.lightThemes}`);
  });
});

describe('Appearance catalogs', () => {
  // Every leaf of the default copy is looked up under `settings.appearance`.
  // A key that lands anywhere else renders as its raw path.
  const leaves = (value: unknown, prefix = ''): string[] =>
    typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key))
      : [prefix];
  const paths = leaves(DEFAULT_APPEARANCE_TAB_COPY).map((key) => COPY_KEY_ALIASES[key] ?? key);

  for (const locale of ['en', 'de', 'es', 'fr', 'it', 'ja', 'pt', 'sr', 'zh']) {
    test(`${locale} has every Appearance label`, () => {
      const catalog = JSON.parse(
        readFileSync(join(import.meta.dir, `../../../../../translations/${locale}.json`), 'utf8'),
      ) as { settings: { appearance: Record<string, unknown> } };
      const missing = paths.filter(
        (path) =>
          typeof path
            .split('.')
            .reduce<unknown>(
              (node, key) => (node as Record<string, unknown> | undefined)?.[key],
              catalog.settings.appearance,
            ) !== 'string',
      );
      expect(missing).toEqual([]);
    });
  }
});
