import { afterAll, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kortixAgentMcpUrl } from './host';
import { dispatchKortixAgentMcp, setKortixAgentClockForTests, setKortixAgentFlagForTests } from './server';
import { type AccountState, decodeAccountState, encodeAccountState, setAccountStateStoreForTests } from './state';
import { hotp, totp } from './totp';

const PROJECT = '4f2a9c1e-1111-4222-8333-944445555666';
let stored: AccountState | null = null;
setAccountStateStoreForTests(async <D,>(state: AccountState<D>, mutate: (d: D) => D) => {
  const base = (stored?.connectionId === state.connectionId ? stored : state) as AccountState<D>;
  const next = { ...base, data: mutate(base.data) };
  stored = next as AccountState;
  return next;
});
// 1_795_800_000 s is 0 s into a 30 s TOTP window.
let flagOn = true;
setKortixAgentFlagForTests(async (projectId, key) => {
  expect([projectId, key]).toEqual([PROJECT, 'agent_authenticator']);
  return flagOn;
});
const START = 1_795_800_000_000;
let now = START;
const waits: number[] = [];
setKortixAgentClockForTests(() => now, async (ms) => {
  waits.push(ms);
  now += ms;
});
beforeEach(() => {
  flagOn = true;
  stored = null;
  now = START;
  waits.length = 0;
});
afterAll(() => {
  setAccountStateStoreForTests(null);
  setKortixAgentClockForTests(null);
  setKortixAgentFlagForTests(null);
});

function account(data: Record<string, unknown> = {}, service = 'authenticator'): string {
  return encodeAccountState({
    projectId: PROJECT,
    connectorId: '0f0e0d0c-0000-4000-8000-000000000001',
    connectionId: '0f0e0d0c-0000-4000-8000-000000000002',
    service: service as 'authenticator',
    data,
  });
}
/** The credential as the gateway sends it on the next call: the stored state. */
const current = () => encodeAccountState(stored!);

let nextId = 1;
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await dispatchKortixAgentMcp(new Request(kortixAgentMcpUrl('authenticator'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  }));
  return { status: res.status, body: (await res.json()) as any };
}

const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  return r.body.result as { structuredContent?: any; isError?: boolean; content: Array<{ text: string }> };
};

const EXAMPLE_URI = 'otpauth://totp/Example:otto%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Example';
const EXAMPLE_KEY = { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Example', account: 'otto@example.test', algorithm: 'SHA1' as const, digits: 6, period: 30 };

test('initialize and tools/list name the authenticator tools', async () => {
  const init = await rpc(account(), 'initialize', { protocolVersion: '2025-06-18' });
  expect(init.body.result.serverInfo.name).toBe('kortix-agent-authenticator');
  expect(init.body.result.protocolVersion).toBe('2025-06-18');
  const list = await rpc(account(), 'tools/list');
  expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
    'add_key', 'get_code', 'list_keys', 'save_recovery_codes', 'use_recovery_code', 'remove_key',
  ]);
});

test('add a key, get its code, list without secrets, remove it', async () => {
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  expect(added.isError).toBeUndefined();
  expect(added.structuredContent).toMatchObject({ label: 'Example (otto@example.test)', issuer: 'Example', result: 'added', caller_only: { code: totp(EXAMPLE_KEY, now).code } });
  expect(JSON.stringify(added)).not.toContain('JBSWY3DPEHPK3PXP');
  expect(decodeAccountState(current(), 'authenticator').data).toMatchObject({ entries: [{ label: 'Example (otto@example.test)' }] });

  const code = await call(current(), 'get_code', { issuer: 'example' });
  expect(code.structuredContent).toEqual({ id: added.structuredContent.id, label: 'Example (otto@example.test)', caller_only: { code: totp(EXAMPLE_KEY, now).code }, expires_in_seconds: 30 });

  const listed = await call(current(), 'list_keys');
  expect(listed.structuredContent.keys).toEqual([
    expect.objectContaining({ id: added.structuredContent.id, key: { type: 'totp', digits: 6, period: 30 }, recovery_codes_left: 0 }),
  ]);
  expect(JSON.stringify(listed)).not.toContain('JBSWY3DPEHPK3PXP');

  const removed = await call(current(), 'remove_key', { id: added.structuredContent.id });
  expect(removed.structuredContent.removed.id).toBe(added.structuredContent.id);
  expect((stored!.data as { entries: unknown[] }).entries).toEqual([]);
});

test('a screenshot of the QR code adds the key it holds', async () => {
  const png = readFileSync(join(import.meta.dir, '../../__tests__/fixtures/otpauth-qr-screenshot.png'));
  const added = await call(account(), 'add_key', { qr_image: `data:image/png;base64,${png.toString('base64')}` });
  expect(added.isError).toBeUndefined();
  expect(added.structuredContent).toMatchObject({ issuer: 'Example', login: 'otto@example.test', caller_only: { code: totp(EXAMPLE_KEY, now).code } });

  const notAnImage = await call(account(), 'add_key', { qr_image: Buffer.from('hello').toString('base64') });
  expect(notAnImage.isError).toBe(true);
  expect(notAnImage.content[0]!.text).toContain('not a PNG, JPEG, WebP or GIF');
});

test('the same secret again is unchanged; a new secret for the same login replaces the old one', async () => {
  const first = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const again = await call(current(), 'add_key', { uri: EXAMPLE_URI });
  expect(again.structuredContent).toMatchObject({ id: first.structuredContent.id, result: 'unchanged' });
  const rekeyed = await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'example', login: 'OTTO@example.test' });
  expect(rekeyed.structuredContent).toMatchObject({ id: first.structuredContent.id, result: 'replaced' });
  expect((stored!.data as { entries: unknown[] }).entries).toHaveLength(1);
  const code = await call(current(), 'get_code', { id: first.structuredContent.id });
  expect(code.structuredContent.caller_only.code).toBe(totp({ ...EXAMPLE_KEY, secret: 'GEZDGNBVGY3TQOJQ' }, now).code);
});

test('get_code waits for the next code when the current one is about to expire', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI }); // hands out the code of window 0
  now = START + 25_000; // 5 s left in window 0
  waits.length = 0;
  const code = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([5_250]);
  expect(code.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 30_000).code }, expires_in_seconds: 30 });

  now = START + 70_000; // window 2, 20 s left, never handed out: no wait
  waits.length = 0;
  const later = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([]);
  expect(later.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 70_000).code }, expires_in_seconds: 20 });
});

test('a code is never handed out twice: a sign-in right after the setup gets the next one', async () => {
  const setup = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  now = START + 3_000; // the same window as the setup's code
  waits.length = 0;
  const signIn = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([27_250]);
  expect(signIn.structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, START + 30_000).code);
  expect(signIn.structuredContent.caller_only.code).not.toBe(setup.structuredContent.caller_only.code);
  // Two calls in a row: two windows, two codes.
  const again = await call(current(), 'get_code', { issuer: 'Example' });
  expect(again.structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, START + 60_000).code);
});

test('recovery codes are saved, handed out once each, and replaced by a new set', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const saved = await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['aaaa-1111', ' bbbb  2222 ', '', 'cccc-3333', 'aaaa-1111'] });
  expect(saved.structuredContent).toMatchObject({ saved: 3, recovery_codes_left: 3, key: { type: 'totp', digits: 6, period: 30 } });
  expect(JSON.stringify(saved)).not.toContain('aaaa-1111');

  const one = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(one.structuredContent).toMatchObject({ caller_only: { code: 'aaaa-1111' }, recovery_codes_left: 2, warning: expect.stringContaining('2 recovery codes left') });
  const two = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(two.structuredContent.caller_only.code).toBe('bbbb 2222');
  await call(current(), 'use_recovery_code', { issuer: 'Example' });
  const none = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(none.isError).toBe(true);
  expect(none.content[0]!.text).toContain('no unused recovery codes');

  await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['dddd-4444'] });
  expect((await call(current(), 'use_recovery_code', { issuer: 'Example' })).structuredContent.caller_only.code).toBe('dddd-4444');
});

test('recovery codes for a site without an authenticator key get their own entry', async () => {
  const saved = await call(account(), 'save_recovery_codes', { issuer: 'Bank', login: 'otto', recovery_codes: ['1234 5678'] });
  expect(saved.structuredContent).toMatchObject({ label: 'Bank (otto)', key: null, recovery_codes_left: 1 });
  const code = await call(current(), 'get_code', { issuer: 'Bank' });
  expect(code.isError).toBe(true);
  expect(code.content[0]!.text).toContain('recovery codes only');
  expect((await call(account(), 'save_recovery_codes', { recovery_codes: ['x'] })).content[0]!.text).toContain('give issuer');
});

test('a counter-based (hotp) key gives the next code on every call, never one twice', async () => {
  const added = await call(account(), 'add_key', { uri: 'otpauth://hotp/Vault:otto?secret=JBSWY3DPEHPK3PXP&issuer=Vault&counter=5' });
  // JBSWY3DPEHPK3PXP is base32 for "Hello!" followed by 0xDEADBEEF.
  const seed = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21, 0xde, 0xad, 0xbe, 0xef]);
  const expected = (counter: number) => hotp(seed, counter, 6, 'SHA1');
  expect(added.structuredContent).toMatchObject({ key: { type: 'hotp', digits: 6 }, caller_only: { code: expected(5) }, counter: 5 });
  expect(added.structuredContent.expires_in_seconds).toBeUndefined();
  expect((await call(current(), 'get_code', { issuer: 'Vault' })).structuredContent).toMatchObject({ caller_only: { code: expected(6) }, counter: 6 });
  expect((await call(current(), 'get_code', { issuer: 'Vault' })).structuredContent).toMatchObject({ caller_only: { code: expected(7) }, counter: 7 });
  const bare = await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'Door', type: 'hotp' });
  expect(bare.structuredContent).toMatchObject({ key: { type: 'hotp', digits: 6 }, counter: 0 });
  // A retried add keeps the counter where it is.
  const retried = await call(current(), 'add_key', { uri: 'otpauth://hotp/Vault:otto?secret=JBSWY3DPEHPK3PXP&issuer=Vault&counter=5' });
  expect(retried.structuredContent).toMatchObject({ result: 'unchanged', caller_only: { code: expected(8) }, counter: 8 });
  // The same secret as a time-based key is another entry, not a retry.
  const asTotp = await call(current(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Elsewhere' });
  expect(asTotp.structuredContent).toMatchObject({ result: 'added', key: { type: 'totp' } });
});

test('an exact name beats a partial one; an ambiguous name asks for the id', async () => {
  await call(account(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'GitHub', login: 'otto' });
  await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'GitHub Enterprise', login: 'otto' });
  expect((await call(current(), 'get_code', { issuer: 'github' })).structuredContent.label).toBe('GitHub (otto)');
  const ambiguous = await call(current(), 'get_code', { login: 'ott' });
  expect(ambiguous.isError).toBe(true);
  expect(ambiguous.content[0]!.text).toContain('matches 2 keys');
});

test('an issuer never matches another entry by the email domain of its login', async () => {
  await call(account(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'Acme Bank', login: 'agent@example.test' });
  const wrong = await call(current(), 'get_code', { issuer: 'Example' });
  expect(wrong.isError).toBe(true);
  expect(wrong.content[0]!.text).toContain('no key matches');
  expect((await call(current(), 'get_code', { login: 'example.test' })).structuredContent.label).toBe('Acme Bank (agent@example.test)');
});

test('add_key also waits rather than return a code about to expire', async () => {
  now = START + 27_000;
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  expect(waits).toEqual([3_250]);
  expect(added.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 30_000).code }, expires_in_seconds: 30 });
});

test('every code is caller-only, so a held call never stores it', async () => {
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const code = await call(current(), 'get_code', { issuer: 'Example' });
  await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['rrrr-1111'] });
  const recovery = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  for (const result of [added, code, recovery]) {
    const { caller_only, ...shown } = result.structuredContent;
    expect(caller_only.code).toMatch(/^(\d{6}|rrrr-1111)$/);
    expect(JSON.stringify(shown)).not.toContain(caller_only.code);
  }
});

test('names longer than 200 characters, an oversized URI or secret, and undeclared seed names are refused', async () => {
  const long = 'x'.repeat(201);
  for (const args of [
    { uri: EXAMPLE_URI, label: long },
    { secret: 'JBSWY3DPEHPK3PXP', issuer: long },
    { secret: 'JBSWY3DPEHPK3PXP', login: long },
    { uri: `${EXAMPLE_URI}&x=${'y'.repeat(2048)}` },
    { secret: 'A'.repeat(129) },
    { uri: `otpauth://totp/${long}:otto?secret=JBSWY3DPEHPK3PXP` },
  ]) {
    const refused = await call(account(), 'add_key', args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/longer than/);
  }
  expect((await call(account(), 'save_recovery_codes', { issuer: long, recovery_codes: ['a'] })).content[0]!.text).toContain('longer than 200');
  // The tool reads only its declared arguments: a seed under another name is no key at all.
  for (const name of ['key', 'setup_key', 'otpauth_uri']) {
    const ignored = await call(account(), 'add_key', { [name]: name === 'otpauth_uri' ? EXAMPLE_URI : 'JBSWY3DPEHPK3PXP' });
    expect(ignored.content[0]!.text).toContain('give either uri');
  }
  expect(stored).toBeNull();
});

test('with the agent_authenticator flag off, every tool call is refused and the stored keys stay', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI });
  flagOn = false;
  for (const [name, args] of [['get_code', { issuer: 'Example' }], ['list_keys', {}], ['add_key', { secret: 'GEZDGNBVGY3TQOJQ' }]] as const) {
    const refused = await call(current(), name, args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('Agent Authenticator is not enabled for this workspace');
  }
  expect((stored!.data as { entries: unknown[] }).entries).toHaveLength(1);
  flagOn = true;
  expect((await call(current(), 'get_code', { issuer: 'Example' })).structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, now).code);
});

test('a bad secret and an unknown key are tool errors', async () => {
  expect((await call(account(), 'add_key', { secret: 'nope!' })).isError).toBe(true);
  const missing = await call(account(), 'get_code', { issuer: 'nothing' });
  expect(missing.isError).toBe(true);
  expect(missing.content[0]!.text).toContain('no key matches');
});

test('no credential, a broken one, or another service’s is a 401', async () => {
  expect((await rpc(null, 'tools/list')).status).toBe(401);
  expect((await rpc('ka1.not-a-uuid.x', 'tools/list')).status).toBe(401);
  const crossed = await rpc(account({}, 'browser'), 'tools/list');
  expect(crossed.status).toBe(401);
  expect(crossed.body.error_description).toContain('browser');
});
