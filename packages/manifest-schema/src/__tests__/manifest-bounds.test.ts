/**
 * kortix.yaml is read on the API's shared event loop: its parse, its checks
 * and its compile cost at most a bounded time, whatever a repository holds
 * (KRTX-5222).
 */
import { describe, expect, test } from 'bun:test';
import { Alias, parseDocument } from 'yaml';
import {
  fixManifestText,
  isManifestSyntaxError,
  MANIFEST_COLLECTION_LIMITS,
  MANIFEST_TOO_MANY_ISSUES_PATH,
  MANIFEST_VALIDATION_ISSUE_MAX,
  ManifestImportError,
  parseLegacyToml,
  parseManifestText,
  parseYamlDocument,
  parseYamlText,
  resolveManifestImports,
  serializeManifestObject,
  usableManifest,
  validateManifest,
  YAML_TEXT_MAX_CHARS,
} from '../index';

const positions = (errors: ReadonlyArray<{ code: string; linePos?: Array<{ line: number; col: number }> }>) =>
  errors.map((error) => [error.code, error.linePos?.[0]?.line, error.linePos?.[0]?.col]);

describe('parseYamlDocument: the yaml library without its quadratic key check', () => {
  const FIXTURES = [
    'a: 1\nb: 2\n',
    'a: 1\na: 2\n',
    'agents:\n  x:\n    prompt: one\n  y:\n    prompt: two\n  x:\n    prompt: three\n',
    'flow: { c: 1, d: 2, c: 3 }\n',
    'list:\n  - k: 1\n    k: 2\n  - k: 3\n',
    '1: number\n"1": string\n',
    '.nan: a\n.nan: b\n',
    'a: 1\nb: [unclosed\na: 2\n',
    'a: 1\na: 2\nb: "unclosed\n',
    '<<: 1\n<<: 2\n',
  ];

  test('every document gets the errors the library reports, at the same line and column', () => {
    for (const text of FIXTURES) {
      const ours = parseYamlDocument(text);
      const library = parseDocument(text);
      expect({ text, errors: positions(ours.errors) }).toEqual({ text, errors: positions(library.errors) });
      if (library.errors.length === 0) expect(ours.toJS()).toEqual(library.toJS());
    }
  });

  test('a map of 40,000 keys does not scan earlier keys for each new key', () => {
    const count = 40_000;
    const text = Array.from({ length: count }, (_, i) => `k${i}: 1`).join('\n') + '\nk7: again\n';
    // yaml's default duplicate check uses items.some for every key. Count
    // callback visits, not elapsed time; abort a quadratic regression early.
    const some = Array.prototype.some;
    let visits = 0;
    const budget = 4 * (count + 1);
    Array.prototype.some = function (callback, thisArg) {
      return some.call(this, (value, index, array) => {
        if (++visits > budget) throw new Error('YAML key scan exceeded linear operation budget');
        return callback.call(thisArg, value, index, array);
      });
    };
    let doc: ReturnType<typeof parseYamlDocument>;
    try {
      // Calibrate against the upstream path so a library change cannot silently
      // make this instrumentation stop observing its duplicate-key scans.
      parseDocument(Array.from({ length: 32 }, (_, i) => `k${i}: 1`).join('\n'));
      expect(visits).toBeGreaterThanOrEqual((32 * 31) / 2);
      visits = 0;
      doc = parseYamlDocument(text);
    } finally {
      Array.prototype.some = some;
    }
    expect(visits).toBeLessThanOrEqual(budget);
    expect(positions(doc.errors)).toEqual([['DUPLICATE_KEY', count + 1, 1]]);
  });
});

describe('kortix.yaml larger than YAML_TEXT_MAX_CHARS is not read', () => {
  const big = `agents:\n  a:\n    prompt: "${'y'.repeat(YAML_TEXT_MAX_CHARS)}"\n`;

  test('validation names the size as a syntax error, and the file is not applied', () => {
    const { valid, parsed, issues } = validateManifest(big);
    expect(valid).toBe(false);
    expect(issues).toEqual([expect.objectContaining({ path: '<yaml>', message: expect.stringContaining('more than 1,048,576 characters') })]);
    expect(usableManifest(parsed, issues)).toEqual({});
    expect(() => parseManifestText(big)).toThrow(/more than 1,048,576 characters/);
  });

  test('the root and its imports together hold at most YAML_TEXT_MAX_CHARS', async () => {
    const half = `agents:\n  big:\n    prompt: "${'z'.repeat(YAML_TEXT_MAX_CHARS / 2)}"\n`;
    const files: Record<string, string> = { 'one.yaml': half, 'two.yaml': half.replace('big', 'bigger') };
    const reader = {
      list: async (path: string) => (path in files ? [{ path }] : []),
      read: async (path: string) => files[path]!,
    };
    const root = { path: 'kortix.yaml', raw: { imports: ['one.yaml', 'two.yaml'] }, text: 'imports: [one.yaml, two.yaml]\n' };
    await expect(resolveManifestImports(root, reader)).rejects.toThrow(ManifestImportError);
    await expect(resolveManifestImports(root, reader)).rejects.toThrow(/kortix.yaml and its imports hold more than 1,048,576 characters/);
    files['two.yaml'] = 'agents:\n  small:\n    prompt: hi\n';
    expect(Object.keys((await resolveManifestImports(root, reader)).raw.agents as object)).toEqual(['big', 'small']);
  });

  test('an import of a directory with more YAML files than one resolve merges is refused before any is read', async () => {
    const listing = Array.from({ length: 201 }, (_, i) => ({ path: `teams/f${i}.yaml` }));
    let reads = 0;
    const reader = {
      list: async (path: string) => (path === 'teams' ? listing : []),
      read: async () => {
        reads += 1;
        return 'agents: {}\n';
      },
    };
    await expect(resolveManifestImports({ path: 'kortix.yaml', raw: { imports: ['teams'] } }, reader)).rejects.toThrow(/matches more than 200 .yaml or .yml files/);
    expect(reads).toBe(0);
  });
});

describe('a legacy kortix.toml', () => {
  test('past YAML_TEXT_MAX_CHARS is refused before it is parsed', () => {
    const toml = `name = "x"\ndescription = "${'d'.repeat(YAML_TEXT_MAX_CHARS)}"\n`;
    const started = performance.now();
    expect(() => parseLegacyToml(toml)).toThrow(/more than 1,048,576 characters/);
    expect(performance.now() - started).toBeLessThan(100);
    expect(parseLegacyToml('name = "x"\n')).toEqual({ name: 'x' });
  });
});

describe('a collection past MANIFEST_COLLECTION_LIMITS', () => {
  const agents = (count: number) =>
    `agents:\n${Array.from({ length: count }, (_, i) => `  a${i}:\n    prompt: Agent ${i}.\n    tools: "*"\n`).join('')}`;

  test('every reader refuses it: parseManifestText and the imports merge too', async () => {
    expect(() => parseManifestText(agents(MANIFEST_COLLECTION_LIMITS.agents + 1))).toThrow(/`agents` declares 251 entries, more than the 250/);
    expect(() => parseManifestText(`sandboxes:\n${Array.from({ length: 251 }, (_, i) => `  - slug: t${i}\n    image: ubuntu:24.04\n`).join('')}`)).toThrow(/`environments` declares 251 entries/);
    const files: Record<string, string> = {
      'a.yaml': agents(200),
      'b.yaml': agents(60).replace(/ {2}a(\d+):/g, '  b$1:'),
    };
    const reader = { list: async (path: string) => (path in files ? [{ path }] : []), read: async (path: string) => files[path]! };
    await expect(resolveManifestImports({ path: 'kortix.yaml', raw: { imports: ['a.yaml', 'b.yaml'] } }, reader)).rejects.toThrow(/kortix.yaml and its imports: `agents` declares 260 entries/);
  });

  test('is one error at the collection, and the file is not applied', () => {
    const limit = MANIFEST_COLLECTION_LIMITS.agents;
    expect(validateManifest(agents(limit)).valid).toBe(true);
    const { valid, parsed, issues } = validateManifest(agents(limit + 1));
    expect(valid).toBe(false);
    expect(issues).toEqual([expect.objectContaining({ path: 'agents', line: 1, message: expect.stringContaining(`declares ${limit + 1} entries, more than the ${limit}`) })]);
    expect(usableManifest(parsed, issues)).toEqual({});
  });

  test('each collection has its limit', () => {
    expect(MANIFEST_COLLECTION_LIMITS).toEqual({
      agents: 250,
      commands: 250,
      skills: 500,
      extensions: 100,
      tools: 1000,
      triggers: 1000,
      connectors: 500,
      apps: 500,
      environments: 250,
      spaces: 100,
    });
    const commands = Object.fromEntries(Array.from({ length: 251 }, (_, i) => [`c${i}`, { prompt: 'x' }]));
    expect(validateManifest({ commands }).issues).toEqual([expect.objectContaining({ path: 'commands', severity: 'error' })]);
  });

  test('older keys that a rewrite turns into environments count toward the environments limit', () => {
    const templates = (count: number) => Array.from({ length: count }, (_, i) => ({ slug: `t${i}`, image: 'ubuntu:24.04' }));
    for (const manifest of [{ sandboxes: templates(251) }, { sandbox: { templates: templates(251) } }, { environments: { own: {} }, sandboxes: templates(250) }]) {
      const { valid, issues } = validateManifest(manifest);
      expect(valid).toBe(false);
      expect(issues).toEqual([expect.objectContaining({ path: 'environments', message: expect.stringContaining('more than the 250') })]);
    }
  });
});

describe('YAML aliases', () => {
  test('kortix.yaml refuses an alias at its line; Kortix never writes one', () => {
    const text = 'agents:\n  a:\n    prompt: &p Hello\n  b:\n    prompt: *p\n';
    expect(() => parseManifestText(text)).toThrow(/does not read YAML aliases \(\*name\).* at line 5, column 13/);
    expect(validateManifest(text).issues).toEqual([expect.objectContaining({ path: '<yaml>', line: 5, column: 13, severity: 'error' })]);
    const shared = { prompt: 'Hello' };
    expect(serializeManifestObject({ agents: { a: shared, b: shared } })).not.toContain('*');
  });

  test('a value that holds itself is refused at once, not walked forever', () => {
    const text = 'loop: &loop ["", *loop]\n';
    const started = performance.now();
    expect(() => parseManifestText(text)).toThrow(/does not read YAML aliases/);
    expect(() => parseYamlText(text)).toThrow(/once its aliases \(\*name\) are written out/);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('other text: aliases nested under anchors convert without the library walking the document per alias', () => {
    const filler = Array.from({ length: 80_000 }, (_, i) => `f${i}: 1`);
    const pairs = Array.from({ length: 25 }, (_, i) => `y${i}: &y${i} 1\nx${i}: &x${i} [ *y${i} ]\nu${i}: *x${i}`);
    // 25 pairs: 2 anchors and 2 aliases each, MAX_YAML_ANCHORS in all. The library's own conversion took ~0.8 s for this 770 KB text.
    // The slow path: `Alias.resolve` called with no context walks the whole document to find the anchor.
    const resolve = Alias.prototype.resolve;
    let walks = 0;
    Alias.prototype.resolve = function (this: Alias, ...args: Parameters<Alias['resolve']>) {
      if (args[1] === undefined) walks += 1;
      return resolve.apply(this, args);
    };
    let value: Record<string, unknown>;
    try {
      value = parseYamlText(`${[...filler, ...pairs].join('\n')}\n`) as Record<string, unknown>;
    } finally {
      Alias.prototype.resolve = resolve;
    }
    expect(walks).toBe(0);
    expect(value.u24).toEqual([1]);
    // One more anchor: past MAX_YAML_ANCHORS.
    expect(() => parseYamlText(`${[...filler, ...pairs, 'z: &z 1'].join('\n')}\n`)).toThrow(/more than 100 YAML anchors/);
  });

  test('aliases in other text write out to at most its length or YAML_TEXT_MAX_CHARS', () => {
    const lines = [`big: &long "${'x'.repeat(100_000)}"`, ...Array.from({ length: 20 }, (_, i) => `c${i}: *long`)];
    expect(() => parseYamlText(`${lines.join('\n')}\n`)).toThrow(/once its aliases \(\*name\) are written out/);
  });

  test('`%YAML 1.1` does not turn on merge keys: `<<` is a key, nothing is copied', () => {
    expect(parseYamlText('%YAML 1.1\n---\nshared: &s { model: m }\nother:\n  <<: *s\n')).toEqual({ shared: { model: 'm' }, other: { '<<': { model: 'm' } } });
  });
});

describe('validation stops past MANIFEST_VALIDATION_ISSUE_MAX issues', () => {
  test('6,000 unknown keys are 5,000 issues and one more that says so', () => {
    const text = Array.from({ length: 6_000 }, (_, i) => `junk${i}: 1`).join('\n');
    const { valid, parsed, issues } = validateManifest(text);
    expect(valid).toBe(false);
    expect(issues).toHaveLength(MANIFEST_VALIDATION_ISSUE_MAX + 1);
    expect(issues.at(-1)).toMatchObject({ path: MANIFEST_TOO_MANY_ISSUES_PATH, severity: 'error' });
    expect(usableManifest(parsed, issues)).toEqual({});
    // The list a caller gets is a plain array.
    issues.push({ path: 'x', message: 'y', severity: 'warning' });
  });
});

describe('parseManifestText keeps its last results', () => {
  test('each call returns an object of its own, also for the same text', () => {
    const text = 'agents:\n  a:\n    prompt: Hello\n';
    const first = parseManifestText(text);
    (first.agents as Record<string, unknown>).b = { prompt: 'changed by a caller' };
    expect(Object.keys(parseManifestText(text).agents as object)).toEqual(['a']);
  });

  test('a syntax error is thrown again, with its position', () => {
    for (let i = 0; i < 2; i++) {
      try {
        parseManifestText('a: 1\na: 2\n');
        throw new Error('parsed');
      } catch (error) {
        expect(isManifestSyntaxError(error)).toBe(true);
        expect(error).toMatchObject({ line: 2, column: 1 });
      }
    }
  });
});

describe('fixManifestText on a long file', () => {
  test('a million blank lines are not a million rows of a table', () => {
    const text = `agents:\n  a:\n    prompt: x\n    tools: all\n${'\n'.repeat(1_000_000)}`;
    const { text: fixed } = fixManifestText(text, { canonical: true });
    expect(fixed).toContain('tools: "*"');
    expect(parseYamlText(fixed)).toEqual({ agents: { a: { prompt: 'x', tools: '*' } } });
  });

  test('pairs the unchanged lines at both ends at once, keeping every comment', () => {
    const comments = (from: number) => Array.from({ length: 20_000 }, (_, i) => `# note ${from + i}`).join('\n');
    // 20,000 lines on each side: a table of every line pair would hold 1.6 billion cells.
    const text = `${comments(0)}\nagents:\n  a:\n    prompt: x\n    tools: all # every tool\n${comments(20_000)}\n`;
    const { text: fixed } = fixManifestText(text, { canonical: true });
    // Every line is kept as written but the rewritten one (the renderer adds a blank line before the trailing comments).
    expect(fixed.split('\n').filter((line) => line !== '')).toEqual(text.replace('tools: all # every tool', 'tools: "*" # every tool').split('\n').filter((line) => line !== ''));
  });
});
