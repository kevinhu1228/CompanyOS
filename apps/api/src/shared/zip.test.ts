/**
 * `zipArchive` against a real zip tool: `unzip` tests the archive's CRCs,
 * reads every entry back byte for byte (a deflated entry and a stored one),
 * and lists the unix mode of an executable. And the build leaves the event
 * loop free while it deflates.
 */
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipArchive } from './zip';

const dir = mkdtempSync(join(tmpdir(), 'kortix-zip-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('unzip reads every entry back: deflated text, stored bytes deflate cannot shrink, and an executable mode', async () => {
  const modified = new Date('2026-01-02T03:04:06Z');
  const text = Buffer.from('synthetic config line\n'.repeat(50));
  // Random bytes do not deflate smaller: the entry is stored.
  const noise = crypto.getRandomValues(new Uint8Array(2048));
  const script = Buffer.from('#!/bin/sh\necho synthetic\n');
  const file = join(dir, 'test.zip');
  writeFileSync(
    file,
    await zipArchive([
      { path: 'skills/synthetic/SKILL.md', bytes: text, mode: 0o100644, modified },
      { path: 'noise.bin', bytes: noise, mode: 0o100644, modified },
      { path: 'bin/run.sh', bytes: script, mode: 0o100755, modified },
    ]),
  );

  expect(execFileSync('unzip', ['-tq', file]).toString()).toContain('No errors detected');
  expect(execFileSync('unzip', ['-Z1', file]).toString().split('\n').filter(Boolean)).toEqual(['skills/synthetic/SKILL.md', 'noise.bin', 'bin/run.sh']);
  expect(execFileSync('unzip', ['-p', file, 'skills/synthetic/SKILL.md']).equals(text)).toBe(true);
  expect(execFileSync('unzip', ['-p', file, 'noise.bin']).equals(Buffer.from(noise))).toBe(true);
  const listing = execFileSync('unzip', ['-Z', file]).toString().split('\n');
  expect(listing.find((line) => line.endsWith('bin/run.sh'))).toStartWith('-rwxr-xr-x');
  expect(listing.find((line) => line.endsWith('noise.bin'))).toContain(' stor ');
  expect(listing.find((line) => line.endsWith('SKILL.md'))).toContain(' defN ');
});

test('the event loop keeps running while an archive deflates: deflate runs off it', async () => {
  // A synchronous deflate runs the whole build before any immediate: 0 ticks.
  let ticks = 0;
  let done = false;
  const tick = () => {
    if (done) return;
    ticks++;
    setImmediate(tick);
  };
  setImmediate(tick);
  const bytes = new Uint8Array(2 * 1024 * 1024);
  for (let at = 0; at < bytes.length; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536));
  const zip = await zipArchive([{ path: 'noise.bin', bytes, mode: 0o100644, modified: new Date('2026-01-02T03:04:06Z') }]);
  done = true;
  expect(zip.byteLength).toBeGreaterThan(bytes.byteLength);
  expect(ticks).toBeGreaterThan(0);
});
