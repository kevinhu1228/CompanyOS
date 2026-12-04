import { describe, expect, test } from 'bun:test';
import { runWithContext, setContextField } from '../../lib/request-context';
import { boundConfigMessage, configCommitMessage, SHORTENED_MARKER } from './config-commit-message';

describe('config commit attribution', () => {
  test('uses the authenticated session, not a route target or body identity', () => {
    runWithContext('PATCH', '/projects/example/agents/helper', () => {
      setContextField('userId', 'synthetic-actor');
      setContextField('authSessionId', 'synthetic-token-session');
      setContextField('sessionId', 'synthetic-route-target');
      const body = { actor: 'forged-actor', session: 'forged-session', prompt: 'new prompt' };
      expect(configCommitMessage(`chore: update prompt (${body.prompt})`)).toBe(
        'chore: update prompt (new prompt)\n\nKortix-Actor: synthetic-actor\nKortix-Session: synthetic-token-session',
      );
    });
  });

  test('a service account without a session has no invented session', () => {
    runWithContext('POST', '/projects/example/skills', () => {
      setContextField('userId', 'synthetic-service-account');
      setContextField('sessionId', 'synthetic-target');
      expect(configCommitMessage('feat: add skill')).toBe(
        'feat: add skill\n\nKortix-Actor: synthetic-service-account\nKortix-Session: none',
      );
    });
  });

  test('background calls invent no identity', () => {
    expect(configCommitMessage('chore: update config')).toBe('chore: update config\n\nKortix-Actor: none\nKortix-Session: none');
  });

  test('parallel requests keep their own identities', async () => {
    const messages = await Promise.all(['one', 'two'].map((id) => runWithContext('PATCH', '/config', async () => {
      setContextField('userId', `actor-${id}`);
      setContextField('authSessionId', `session-${id}`);
      await Promise.resolve();
      return configCommitMessage('chore: edit');
    })));
    expect(messages).toEqual(['one', 'two'].map((id) => `chore: edit\n\nKortix-Actor: actor-${id}\nKortix-Session: session-${id}`));
  });
});

describe('a config change message within its bound', () => {
  test('a message that fits is unchanged', () => {
    expect(boundConfigMessage('chore: rename project to Synthetic', 64)).toBe('chore: rename project to Synthetic');
  });

  test('a longer message is cut to the bound and ends with the marker', () => {
    const cut = boundConfigMessage('x'.repeat(100), 40);
    expect(cut).toBe(`${'x'.repeat(40 - Buffer.byteLength(SHORTENED_MARKER))}${SHORTENED_MARKER}`);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(40);
  });

  test('a cut never splits a character: no lone surrogate, never more bytes than the bound', () => {
    const room = 40 - Buffer.byteLength(SHORTENED_MARKER);
    // 4 bytes and two UTF-16 units each: the cut falls inside one when it counts units or bytes alone.
    const cut = boundConfigMessage(`${'a'.repeat(room - 2)}${'\u{1F600}'.repeat(10)}`, 40);
    expect(cut).toBe(`${'a'.repeat(room - 2)}${SHORTENED_MARKER}`);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(40);
    expect(/[\uD800-\uDFFF]/u.test(cut.replace(/\p{Extended_Pictographic}/gu, ''))).toBe(false);
  });

  test('the smaller bound wins: a message within the bytes but over the code points is cut to the code points, the marker kept', () => {
    const cut = boundConfigMessage('y'.repeat(3000), 4096, 2000);
    expect([...cut].length).toBe(2000);
    expect(cut.endsWith(SHORTENED_MARKER)).toBe(true);
    // Multi-byte characters: the byte bound is the smaller one.
    const wide = boundConfigMessage('\u00e9'.repeat(3000), 4096, 2000);
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(4096);
    expect([...wide].length).toBeLessThanOrEqual(2000);
    expect(wide.endsWith(SHORTENED_MARKER)).toBe(true);
  });
});
