/**
 * The per-agent file list over large modules (`agentReleaseFiles`): long
 * import specifiers, large and many modules, the parse bound.
 * Each case is a repository built to break one bound that a Strix review
 * found missing (#13024, #13028): it must end in a release or "too large",
 * fast, and never stall the event loop. The fixture is
 * `__tests__/git-bounds-fixture.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { buildConfigRelease } from './builder';
import { commit, longestStall, project, store, useGitBoundsFixture } from './__tests__/git-bounds-fixture';

useGitBoundsFixture();

describe('agentReleaseFiles bounds on large modules', () => {
  // Strix review 2 of #13028: a charged unit must not hide work a repository string controls,
  // and no build may stall the event loop.
  test('a multi-MiB import specifier at hundreds of paths never stalls the event loop', async () => {
    const hostile = `import '../${'a'.repeat(2 * 1024 * 1024)}'\nexport const x = 1\n`;
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  fan: tools/fan.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      'tools/fan.ts': Array.from({ length: 300 }, (_, at) => `import './h/m${at}'`).join('\n') + '\nexport default {}\n',
    };
    for (let at = 0; at < 300; at += 1) entries[`tools/h/m${at}.ts`] = hostile;
    const sha = commit(entries, 'long specifiers');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(500);
    // 300 copies of a 2 MiB module are over the tar bound: too large, never a stall.
    expect(result.release_id).toBeNull();
    expect(result.reason).toContain('exceed');
  }, 60_000);

  test('parsing many large modules gives the event loop back between modules', async () => {
    const big = (at: number) => {
      const lines = [`import './m${at + 1}'`];
      for (let line = 0; line < 6_000; line += 1) lines.push(`export const v${line} = { k: 'value', n: ${line}, f: () => ${line} + 1 }`);
      return `${lines.join('\n')}\n`;
    };
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  big: tools/m0.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
    };
    for (let at = 0; at < 40; at += 1) entries[`tools/m${at}.ts`] = big(at);
    entries['tools/m40.ts'] = 'export const end = 1\n';
    expect(entries['tools/m0.ts']!.length).toBeGreaterThan(300 * 1024);
    expect(entries['tools/m0.ts']!.length).toBeLessThan(512 * 1024);
    const sha = commit(entries, 'large modules');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(150);
    expect(result.reason).toBeNull();
    expect(result.files!.length).toBe(41);
  }, 120_000);

  test('a tool importing 20,000 tiny modules never stalls the event loop', async () => {
    const entries: Record<string, string> = {
      'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  fan: tools/fan.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
      'tools/fan.ts': Array.from({ length: 20_000 }, (_, at) => `import './t/m${at}'`).join('\n') + '\n',
    };
    for (let at = 0; at < 20_000; at += 1) entries[`tools/t/m${at}.ts`] = `export const v${at} = ${at}\n`;
    const sha = commit(entries, 'tiny modules');
    const { result, stallMs } = await longestStall(() => buildConfigRelease(project, sha, 'agent:kortix', { store }));
    expect(stallMs).toBeLessThan(300);
    if (result.release_id) expect(result.files!.length).toBe(20_001);
    else expect(result.reason).toContain('exceed');
  }, 120_000);

  test('a tool module over the parse bound ships but is not parsed for imports', async () => {
    const big = `import { side } from './side'\nexport const blob = "${'a'.repeat(11 * 1024 * 1024)}"\nexport default { description: "b", parameters: { type: "object" }, execute: () => side }\n`;
    const sha = commit(
      {
        'kortix.yaml': ['project:', '  name: builder-test', 'default_agent: kortix', 'tools:', '  big: tools/big.ts', 'agents:', '  kortix:', '    prompt: Main.', ''].join('\n'),
        'tools/big.ts': big,
        'tools/side.ts': 'export const side = 1\n',
      },
      'big module',
    );
    const release = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(release.reason).toBeNull();
    expect(release.files?.map(([path]) => path)).toEqual(['tools/big.ts']);
  }, 60_000);
});
