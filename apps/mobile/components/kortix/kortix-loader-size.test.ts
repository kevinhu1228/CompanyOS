import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Guards the loader size rule (KRTX-559, `CLAUDE.md` → Loading): the loader is
 * `KortixLoader` at its default `small` size everywhere. A bigger preset is
 * allowed only where the loader is the whole screen's content:
 * - `large` on the boot screens, the size of the 80 pt native splash mark;
 * - `medium` on the session-wake screen.
 * `customSize` (inline status glyphs in rows and tool cards) is not checked.
 *
 * And the branded loader rule (KRTX-5412): only the start-route screens right
 * after the native splash draw `KortixBrandLoader`, the animated Kortix mark,
 * and only `kortix-loader.tsx` imports Lottie. Every other loader is the
 * native spinner `KortixLoader`.
 */

type SourceFile = { path: string; source: string };

const MOBILE_ROOT = join(import.meta.dir, '..', '..');
const SOURCE_DIRS = ['app', 'components', 'lib', 'hooks'];

const ALLOWED_SIZES: Record<string, string> = {
  'app/+not-found.tsx': 'large',
  'components/session/SessionConnecting.tsx': 'medium',
};

export function findLoaderSizeViolations(files: SourceFile[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    for (const m of file.source.matchAll(/<KortixLoader\b[^]*?\/>/g)) {
      const size = /\bsize=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/.exec(m[0]);
      if (!size) continue;
      const value = size[1] ?? size[2];
      if (value === 'small' || (value !== undefined && ALLOWED_SIZES[file.path] === value)) continue;
      violations.push(`${file.path}: ${size[0]} — use the default small loader (KRTX-559)`);
    }
  }
  return violations;
}

const BRAND_LOADER_SITES = new Set(['app/index.tsx', 'app/welcome.tsx', 'components/kortix/kortix-loader.tsx']);
const LOTTIE_SITES = new Set(['components/kortix/kortix-loader.tsx']);

export function findBrandLoaderViolations(files: SourceFile[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (/\bKortixBrandLoader\b/.test(file.source) && !BRAND_LOADER_SITES.has(file.path)) {
      violations.push(`${file.path}: KortixBrandLoader — use KortixLoader, the native spinner (KRTX-5412)`);
    }
    if (/['"]lottie-react-native['"]/.test(file.source) && !LOTTIE_SITES.has(file.path)) {
      violations.push(`${file.path}: lottie-react-native — use KortixLoader, the native spinner (KRTX-5412)`);
    }
  }
  return violations;
}

function readSourceTree(): SourceFile[] {
  const files: SourceFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) files.push({ path: relative(MOBILE_ROOT, path), source: readFileSync(path, 'utf8') });
    }
  };
  for (const dir of SOURCE_DIRS) walk(join(MOBILE_ROOT, dir));
  return files;
}

describe('KortixLoader size and brand guard', () => {
  it('allows the default, small, customSize, and the allowlisted full-screen sites', () => {
    expect(
      findLoaderSizeViolations([
        { path: 'components/a.tsx', source: '<KortixLoader />\n<KortixLoader size="small" />\n<KortixLoader customSize={16} />' },
        { path: 'app/+not-found.tsx', source: '<KortixLoader size="large" />' },
        { path: 'components/session/SessionConnecting.tsx', source: '<KortixLoader size="medium" />' },
      ]),
    ).toEqual([]);
  });

  it('reports a bigger preset outside its allowlisted site', () => {
    expect(
      findLoaderSizeViolations([
        { path: 'components/b.tsx', source: "<View>\n  <KortixLoader\n    size=\"large\"\n    forceTheme={isDark ? 'light' : 'dark'}\n  />\n</View>" },
        { path: 'components/c.tsx', source: "<KortixLoader size={busy ? 'medium' : 'small'} />" },
        { path: 'app/index.tsx', source: '<KortixLoader size="large" />' },
      ]),
    ).toEqual([
      'components/b.tsx: size="large" — use the default small loader (KRTX-559)',
      "components/c.tsx: size={busy ? 'medium' : 'small'} — use the default small loader (KRTX-559)",
      'app/index.tsx: size="large" — use the default small loader (KRTX-559)',
    ]);
  });

  it('allows the branded loader only on the start-route screens', () => {
    expect(
      findBrandLoaderViolations([
        { path: 'app/index.tsx', source: "import { KortixBrandLoader } from '@/components/kortix/kortix-loader';\n<KortixBrandLoader />" },
        { path: 'app/welcome.tsx', source: '<KortixBrandLoader />' },
        { path: 'components/kortix/kortix-loader.tsx', source: "import LottieView from 'lottie-react-native';\nexport function KortixBrandLoader() {}" },
        { path: 'components/kortix/composer.tsx', source: '<KortixLoader size="small" />' },
      ]),
    ).toEqual([]);
  });

  it('reports the branded loader or Lottie anywhere else', () => {
    expect(
      findBrandLoaderViolations([
        { path: 'components/kortix/composer.tsx', source: '{sending ? <KortixBrandLoader /> : null}' },
        { path: 'app/+not-found.tsx', source: "import LottieView from 'lottie-react-native';" },
      ]),
    ).toEqual([
      'components/kortix/composer.tsx: KortixBrandLoader — use KortixLoader, the native spinner (KRTX-5412)',
      'app/+not-found.tsx: lottie-react-native — use KortixLoader, the native spinner (KRTX-5412)',
    ]);
  });

  it('the app source tree has no violations', () => {
    const files = readSourceTree();
    expect(files.some((f) => f.path === 'components/kortix/kortix-loader.tsx')).toBe(true);
    expect(files.filter((f) => /<KortixBrandLoader\b/.test(f.source)).map((f) => f.path).sort()).toEqual([
      'app/index.tsx',
      'app/welcome.tsx',
    ]);
    expect(findLoaderSizeViolations(files)).toEqual([]);
    expect(findBrandLoaderViolations(files)).toEqual([]);
  });
});
