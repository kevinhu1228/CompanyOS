import { expect, test } from 'bun:test';
import { browserBoundVerifier, browserBindingMatches, unboundVerifier } from './oauth2-browser-binding';
test('Git hosting callback requires the initiating browser secret before state consumption', () => {
  const stored = browserBoundVerifier('pkce-secret', 'browser-secret');
  expect(stored).not.toContain('browser-secret');
  expect(browserBindingMatches(stored)).toBe(false);
  expect(browserBindingMatches(stored, 'another-browser')).toBe(false);
  expect(browserBindingMatches(stored, 'browser-secret')).toBe(true);
  expect(unboundVerifier(stored)).toBe('pkce-secret');
});
test('existing connector OAuth verifiers retain their existing contract', () => {
  expect(browserBoundVerifier('existing-pkce')).toBe('existing-pkce');
  expect(browserBindingMatches('existing-pkce')).toBe(true);
  expect(unboundVerifier('existing-pkce')).toBe('existing-pkce');
});
