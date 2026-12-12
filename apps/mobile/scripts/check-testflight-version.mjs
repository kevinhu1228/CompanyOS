#!/usr/bin/env node
// Check a dev push before starting a TestFlight build. EAS autoIncrement only
// advances the build number; the marketing version and runtime are committed.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readVersions } from './set-version.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

function versionParts(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid mobile version: ${version}`);
  return version.split('.').map(BigInt);
}

try {
  const before = process.argv[2];
  if (!/^[a-f0-9]{40}$/.test(before ?? '')) throw new Error('Expected the previous dev commit SHA');
  const changed = git(['diff', '--name-only', '--no-renames', '-z', before, 'HEAD', '--', 'apps/mobile/']).split('\0');
  const appChanged = changed.some((path) => path && !/^apps\/mobile\/scripts\/|\.md$|\.test\.[cm]?[jt]sx?$/.test(path));
  if (appChanged) {
    const previous = JSON.parse(git(['show', `${before}:apps/mobile/app.json`])).expo.version;
    const versions = new Set(readVersions().map(({ version }) => version));
    if (versions.size !== 1) throw new Error('Mobile version and runtime fields disagree. Run apps/mobile/scripts/set-version.mjs to synchronize them.');
    const [current] = versions;
    const old = versionParts(previous);
    const next = versionParts(current);
    const firstDifference = next.findIndex((part, i) => part !== old[i]);
    if (firstDifference === -1 || next[firstDifference] < old[firstDifference]) {
      throw new Error(`Mobile app changed without a newer version (${previous} → ${current}). Run node apps/mobile/scripts/set-version.mjs --next and merge the version bump.`);
    }
    console.log(`Mobile version advanced: ${previous} → ${current}`);
  } else {
    console.log('No app changes in this push require a mobile version bump.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
