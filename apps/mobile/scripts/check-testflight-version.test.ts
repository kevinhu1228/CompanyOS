import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setVersion, VERSION_SITES } from './set-version.mjs';

const source = join(import.meta.dir, '..');

test.each([
  ['app change without a bump', 'components/example.ts', '1.6.99', false, 1, 'without a newer version'],
  ['app change with a numeric bump', 'components/example.ts', '1.6.100', false, 0, 'version advanced'],
  ['version-only recovery', '', '1.6.107', false, 0, 'version advanced'],
  ['app change with a lower version', 'components/example.ts', '1.6.98', false, 1, 'without a newer version'],
  ['app change with mismatched runtime', 'components/example.ts', '1.6.100', true, 1, 'fields disagree'],
  ['documentation only', 'BUILD_GUIDE.md', '1.6.99', false, 0, 'No app changes'],
  ['test only', 'components/example.test.tsx', '1.6.99', false, 0, 'No app changes'],
  ['release tooling only', 'scripts/store-release.mjs', '1.6.99', false, 0, 'No app changes'],
] as const)('%s', (_name, changed, version, mismatch, status, message) => {
  const repo = mkdtempSync(join(tmpdir(), 'mobile-version-check-'));
  const mobile = join(repo, 'apps/mobile');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', 'apps/mobile');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  };
  try {
    for (const file of [...new Set(VERSION_SITES.map(([file]) => file)), 'scripts/set-version.mjs', 'scripts/check-testflight-version.mjs']) {
      mkdirSync(dirname(join(mobile, file)), { recursive: true });
      cpSync(join(source, file), join(mobile, file));
    }
    git('init', '-q');
    setVersion('1.6.99', mobile);
    const before = commit();
    if (version !== '1.6.99') setVersion(version, mobile);
    if (changed) {
      mkdirSync(dirname(join(mobile, changed)), { recursive: true });
      writeFileSync(join(mobile, changed), 'fixture\n');
    }
    if (mismatch) writeFileSync(join(mobile, 'ios/Kortix/Supporting/Expo.plist'), '<key>EXUpdatesRuntimeVersion</key><string>1.6.99</string>');
    commit();
    const result = spawnSync('node', [join(mobile, 'scripts/check-testflight-version.mjs'), before], { encoding: 'utf8' });
    expect(result.status).toBe(status);
    expect(status === 0 ? result.stdout : result.stderr).toContain(message);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
