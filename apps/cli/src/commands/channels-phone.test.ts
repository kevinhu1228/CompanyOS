import { describe, expect, test } from 'bun:test';
import type { ExtraFlags } from './channels.ts';
import { buildPhonePatch, normalizePhoneNumber, parseAllowedNumbers } from './channels-phone.ts';

const NO_FLAGS: ExtraFlags = { allow: [], allowAll: false, noAgent: false, noModel: false, yes: false, noForwardTo: false, noGreeting: false, noVoice: false };

describe('normalizePhoneNumber: the API rule (normalizeE164)', () => {
  test.each([
    ['+14155550123', '+14155550123'],
    ['415 555 0123', '+14155550123'],
    ['(415) 555-0123', '+14155550123'],
    ['415.555.0123', '+14155550123'],
    ['14155550123', '+14155550123'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('%s → %s', (input, expected) => {
    expect(normalizePhoneNumber(input)).toBe(expected);
  });

  test.each(['', 'abc', '555-0123', '+0123456789', '+1234567890123456', 'conn_1'])('%s is no phone number', (input) => {
    expect(normalizePhoneNumber(input)).toBeNull();
  });
});

describe('parseAllowedNumbers', () => {
  test('splits commas across repeats, normalizes, de-duplicates in order', () => {
    expect(parseAllowedNumbers(['+14155550123, 415 555 0124', '(415) 555-0123'])).toEqual({
      numbers: ['+14155550123', '+14155550124'],
    });
  });

  test('names the first value that is no phone number', () => {
    expect(parseAllowedNumbers(['+14155550123,bob'])).toEqual({ invalid: 'bob' });
  });
});

describe('buildPhonePatch: only the fields the caller named', () => {
  test('maps every flag to its wire field', () => {
    expect(
      buildPhonePatch({
        ...NO_FLAGS,
        agent: 'support',
        inboundCalls: 'forward',
        forwardTo: '415 555 0199',
        outbound: 'any',
        greeting: 'Hi',
        allow: ['+14155550123'],
        label: 'Front desk',
      }),
    ).toEqual({
      body: {
        agent_name: 'support',
        inbound_calls: 'forward',
        forward_to: '+14155550199',
        outbound: 'any',
        greeting: 'Hi',
        sender_policy: { mode: 'restricted', allowed_numbers: ['+14155550123'] },
        label: 'Front desk',
      },
    });
  });

  test('the reset flags send null or allow_all', () => {
    expect(buildPhonePatch({ ...NO_FLAGS, noAgent: true, noForwardTo: true, noGreeting: true, allowAll: true })).toEqual({
      body: { agent_name: null, forward_to: null, greeting: null, sender_policy: { mode: 'allow_all', allowed_numbers: [] } },
    });
    expect(buildPhonePatch({ ...NO_FLAGS, greeting: '' })).toEqual({ body: { greeting: null } });
  });

  test('the --voice-* flags set only the fields named; an empty value or --no-voice clears', () => {
    expect(
      buildPhonePatch({ ...NO_FLAGS, voiceLanguage: 'de', voiceId: 'Ashley', voiceName: 'Ava', voiceStyle: 'Calm and brief.', voiceGreeting: 'Thanks for calling.', voiceModel: 'kortix/anthropic/claude-haiku-5.5' }),
    ).toEqual({
      body: {
        voice: { language: 'de', voice: 'Ashley', name: 'Ava', style: 'Calm and brief.', greeting: 'Thanks for calling.', model: 'kortix/anthropic/claude-haiku-5.5' },
      },
    });
    expect(buildPhonePatch({ ...NO_FLAGS, voiceGreeting: '' })).toEqual({ body: { voice: { greeting: null } } });
    expect(buildPhonePatch({ ...NO_FLAGS, noVoice: true })).toEqual({ body: { voice: null } });
    expect(buildPhonePatch({ ...NO_FLAGS, noVoice: true, voiceId: 'Ashley' })).toHaveProperty('error');
  });

  test('stream mode carries the server port and path', () => {
    expect(buildPhonePatch({ ...NO_FLAGS, inboundCalls: 'stream', streamPort: '9000', streamPath: '/call' })).toEqual({
      body: { inbound_calls: 'stream', stream_port: 9000, stream_path: '/call' },
    });
    expect(buildPhonePatch({ ...NO_FLAGS, streamPort: '80' })).toHaveProperty('error');
    expect(buildPhonePatch({ ...NO_FLAGS, streamPath: 'call' })).toHaveProperty('error');
  });

  test('socket mode is a mode of its own: the call hands its audio_url to a client', () => {
    expect(buildPhonePatch({ ...NO_FLAGS, inboundCalls: 'socket' })).toEqual({ body: { inbound_calls: 'socket' } });
  });

  test('refuses an unknown mode, an invalid number and contradicting flags', () => {
    expect(buildPhonePatch({ ...NO_FLAGS, inboundCalls: 'ring' })).toHaveProperty('error');
    expect(buildPhonePatch({ ...NO_FLAGS, outbound: 'all' })).toHaveProperty('error');
    expect(buildPhonePatch({ ...NO_FLAGS, forwardTo: 'desk' })).toHaveProperty('error');
    expect(buildPhonePatch({ ...NO_FLAGS, agent: 'a', noAgent: true })).toHaveProperty('error');
    expect(buildPhonePatch({ ...NO_FLAGS, allow: ['+14155550123'], allowAll: true })).toHaveProperty('error');
  });
});
