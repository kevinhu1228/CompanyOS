// The phone channel's logic that is easy to get wrong: Telnyx's webhook
// signature, the call audio's byte order and rate, numbers, and codes in a text.
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { fromTelnyx, resample, toTelnyx } from './audio';
import { codesIn, destinationRefusal, isPhoneSenderAllowed, normalizeE164, normalizePhoneSenderPolicy } from './format';
import { ed25519SignatureValid as telnyxSignatureValid } from './signature';
import { mergePhoneCallVoice, parsePhoneCallVoice, phoneVoiceRelayQuery, readPhoneCallVoice } from './voice';

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // The raw 32 bytes, base64: how Telnyx shows an account's key (GET /v2/public_key).
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  return { raw, signBody: (timestamp: string, body: string) => sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString('base64') };
}

describe('Telnyx webhook signature', () => {
  const now = Date.parse('2026-12-02T16:00:00Z');
  const ts = String(now / 1000);
  const body = '{"data":{"event_type":"message.received"}}';

  test("the account's key verifies its signature over `<timestamp>|<body>`", () => {
    const k = keyPair();
    expect(telnyxSignatureValid(body, k.signBody(ts, body), ts, k.raw, now)).toBe(true);
  });

  test("another account's key, a changed body, a stale timestamp or no key fail", () => {
    const k = keyPair();
    const other = keyPair();
    const sig = k.signBody(ts, body);
    expect(telnyxSignatureValid(body, sig, ts, other.raw, now)).toBe(false);
    expect(telnyxSignatureValid(body.replace('received', 'sent'), sig, ts, k.raw, now)).toBe(false);
    expect(telnyxSignatureValid(body, sig, ts, k.raw, now + 6 * 60_000)).toBe(false);
    expect(telnyxSignatureValid(body, sig, ts, null, now)).toBe(false);
    expect(telnyxSignatureValid(body, sig, 'not-a-time', k.raw, now)).toBe(false);
  });
});

describe('call audio', () => {
  test('Telnyx L16 is little-endian PCM16, both ways', () => {
    const samples = Int16Array.from([0, 1, -1, 1000, -32768, 32767]);
    const bytes = toTelnyx(samples);
    expect(Array.from(bytes.subarray(0, 8))).toEqual([0x00, 0x00, 0x01, 0x00, 0xff, 0xff, 0xe8, 0x03]);
    expect(Array.from(fromTelnyx(Buffer.from(bytes)))).toEqual(Array.from(samples));
  });

  test('resampling keeps the duration: 24 kHz to 16 kHz is two thirds of the samples', () => {
    const at24k = new Int16Array(480).fill(1000);
    const at16k = resample(at24k, 24_000, 16_000);
    expect(at16k.length).toBe(320);
    expect(Array.from(at16k).every((s) => s === 1000)).toBe(true);
    expect(resample(at24k, 16_000, 16_000)).toBe(at24k);
  });
});

describe('numbers', () => {
  test('E.164 from what people type', () => {
    expect(normalizeE164('+1 (415) 555-0123')).toBe('+14155550123');
    expect(normalizeE164('415.555.0123')).toBe('+14155550123');
    expect(normalizeE164('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeE164('12345')).toBeNull();
    expect(normalizeE164('+0123456789')).toBeNull();
    expect(normalizeE164(42)).toBeNull();
  });

  test('a restricted number answers only the numbers it lists', () => {
    const policy = normalizePhoneSenderPolicy({ allowedNumbers: ['415 555 0123', 'nonsense'] });
    expect(policy).toEqual({ mode: 'restricted', allowedNumbers: ['+14155550123'] });
    expect(isPhoneSenderAllowed('+14155550123', policy)).toBe(true);
    expect(isPhoneSenderAllowed('+14155550124', policy)).toBe(false);
    expect(isPhoneSenderAllowed('+14155550124', normalizePhoneSenderPolicy(null))).toBe(true);
  });
});

describe('destinations', () => {
  test('US and Canadian numbers only, never a pay-per-call line', () => {
    expect(destinationRefusal('+14155550123')).toBeNull();
    expect(destinationRefusal('+16045550123')).toBeNull();
    expect(destinationRefusal('+19005550123')).toContain('pay-per-call');
    expect(destinationRefusal('+19765550123')).toContain('pay-per-call');
    expect(destinationRefusal('+442079460958')).toContain('outside the US and Canada');
  });
});

describe('codes in a text', () => {
  test('one-time codes of 4 to 8 digits, or 6 to 8 letters with a digit', () => {
    expect(codesIn('Your code is 482913. It expires in 10 minutes.')).toEqual(['482913']);
    expect(codesIn('Use G7K2QX to sign in')).toEqual(['G7K2QX']);
    expect(codesIn('Call 911 now, PASSWORD reset')).toEqual([]);
  });
});

describe('call voice settings', () => {
  test('a patch sets, clears and refuses fields; a model id gains its kortix/ prefix', () => {
    expect(parsePhoneCallVoice({ language: 'DE', voice: 'Ashley', name: 'Ava', model: 'anthropic/claude-haiku-5.5', style: '  ' })).toEqual({
      voice: { language: 'de', voice: 'Ashley', name: 'Ava', model: 'kortix/anthropic/claude-haiku-5.5', style: null },
    });
    expect(parsePhoneCallVoice(null)).toEqual({ voice: null });
    expect(parsePhoneCallVoice({ tone: 'warm' })).toMatchObject({ code: 'invalid_voice' });
    expect(parsePhoneCallVoice({ name: '<script>' })).toMatchObject({ code: 'invalid_voice' });
    expect(parsePhoneCallVoice({ style: 'x'.repeat(601) })).toMatchObject({ code: 'invalid_voice' });
    expect(parsePhoneCallVoice({ voice: 'a b' })).toMatchObject({ code: 'invalid_voice' });
    expect(parsePhoneCallVoice('Ashley')).toMatchObject({ code: 'invalid_voice' });
  });

  test('a merge keeps the fields a patch leaves out and drops the cleared ones', () => {
    const base = { language: 'en', voice: 'Ashley', greeting: 'Thanks for calling.' };
    expect(mergePhoneCallVoice(base, { language: 'de', greeting: null })).toEqual({ language: 'de', voice: 'Ashley' });
    expect(mergePhoneCallVoice(base, null)).toEqual(base);
    expect(mergePhoneCallVoice(null, { voice: null })).toBeNull();
  });

  test('the relay query takes the call over the number, every value URL-encoded', () => {
    const number = { language: 'en', voice: 'Ashley', name: 'Ava', greeting: 'Thanks for calling Acme & Co.' };
    expect(phoneVoiceRelayQuery(number, { voice: 'Dennis', style: 'calm, brief' })).toBe(
      '&lang=en&voice=Dennis&agent=Ava&style=calm%2C%20brief&hello=Thanks%20for%20calling%20Acme%20%26%20Co.',
    );
    expect(phoneVoiceRelayQuery(null, null)).toBe('');
    // A stored value that fails the rules never reaches the relay.
    expect(readPhoneCallVoice({ voice: 'x y', model: 'kortix/a/b', extra: 1 })).toEqual({ model: 'kortix/a/b' });
  });
});
