import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SIGN_URL, hero } from './content';

// The white-label page and WHITE-LABEL-LICENSE.md publish the same sign link: they must never drift apart.
describe('white-label sign link', () => {
  test('points to the self-hosted Documenso direct link, the only sign link we publish', () => {
    expect(SIGN_URL).toMatch(/^https:\/\/prod-documenso-[a-f0-9]+\.apps\.kortix\.com\/d\/[A-Za-z0-9_-]+$/);
    expect(hero.ctaPrimaryHref).toBe(SIGN_URL);
  });

  test('WHITE-LABEL-LICENSE.md links the same URL', () => {
    const license = readFileSync(join(import.meta.dir, '../../../../../../WHITE-LABEL-LICENSE.md'), 'utf8');
    const signLinks = [...license.matchAll(/\]\((https:\/\/[^)\s]+\/d\/[^)\s]+)\)/g)].map((m) => m[1]);
    expect(signLinks.length).toBeGreaterThan(0);
    expect(new Set(signLinks)).toEqual(new Set([SIGN_URL]));
  });
});
