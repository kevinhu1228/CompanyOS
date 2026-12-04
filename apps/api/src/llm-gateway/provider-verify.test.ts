// verifyProviderConnection classifies one cheap live completion into the
// verdict the provider UI renders. Resolution is injected; the completion
// runs through the real `callUpstream` with `globalThis.fetch` stubbed, so
// each row exercises the same transport a real turn uses.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { GatewayResolutionError } from '@kortix/llm-gateway';
import type { AuthedPrincipal, UpstreamDescriptor } from '@kortix/llm-gateway';
import { verifyAccountKey, verifyAndRecordAccountKey, verifyProviderConnection, type ProviderVerifyDeps, type ProviderVerifyResult } from './provider-verify';

const PRINCIPAL: AuthedPrincipal = { userId: 'user-1', accountId: 'acct-1', projectId: 'project-1' };

const OPENAI_COMPAT: UpstreamDescriptor = {
  provider: 'openai',
  kind: 'openai-compat',
  baseUrl: 'https://upstream.example.test/v1',
  apiKey: 'sk-test',
  billingMode: 'none',
  markup: 0,
  resolvedModel: 'gpt-4o-mini',
};

const ANTHROPIC: UpstreamDescriptor = {
  provider: 'anthropic',
  kind: 'anthropic',
  baseUrl: 'https://upstream.example.test/v1',
  apiKey: 'sk-ant-test',
  billingMode: 'none',
  markup: 0,
  resolvedModel: 'claude-haiku-4-5',
  npm: '@ai-sdk/anthropic',
};

const realFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; body: Record<string, unknown>; signal: AbortSignal | null | undefined }> = [];

function stubFetch(answer: (init?: RequestInit) => Response | Promise<Response>): void {
  fetchCalls = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')), signal: init?.signal });
    return answer(init);
  }) as unknown as typeof fetch;
}

const ANTHROPIC_DEPS = deps({
  pickVerificationModel: () => 'anthropic/claude-haiku-4-5',
  resolveCandidates: async () => [ANTHROPIC],
});

function deps(overrides: Partial<ProviderVerifyDeps> = {}): Partial<ProviderVerifyDeps> {
  return {
    pickVerificationModel: () => 'openai/gpt-4o-mini',
    resolveCandidates: async () => [OPENAI_COMPAT],
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restore();
});

describe('verifyProviderConnection before the upstream call', () => {
  test('no catalog model to verify against is unknown and resolves nothing', async () => {
    const resolveCandidates = mock(async () => [OPENAI_COMPAT]);

    const result = await verifyProviderConnection(
      PRINCIPAL,
      'made-up-provider',
      deps({ pickVerificationModel: () => null, resolveCandidates }),
    );

    expect(result).toEqual({
      status: 'unknown',
      message: 'No catalog model is known for "made-up-provider" to verify against.',
    });
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  test.each([
    ['provider_not_connected', 'not_connected'],
    ['provider_reauth_required', 'invalid'],
    ['model_not_found', 'unknown'],
  ] as const)('a %s resolution error is %s and calls no upstream', async (code, status) => {
    stubFetch(() => new Response('{}'));

    const result = await verifyProviderConnection(
      PRINCIPAL,
      'openai',
      deps({
        resolveCandidates: async () => {
          throw new GatewayResolutionError(code, `resolution failed: ${code}`, 'hint');
        },
      }),
    );

    expect(result).toEqual({ status, message: `resolution failed: ${code}` });
    expect(fetchCalls).toEqual([]);
  });

  test('no resolved candidate is unknown', async () => {
    const result = await verifyProviderConnection(PRINCIPAL, 'openai', deps({ resolveCandidates: async () => [] }));

    expect(result).toEqual({ status: 'unknown', message: 'No upstream candidate was resolved for this provider.' });
  });
});

describe('verifyProviderConnection upstream verdicts', () => {
  test('an accepted key is verified after one bounded, non-streaming ping', async () => {
    stubFetch(() => Response.json({ choices: [] }));

    const result = await verifyProviderConnection(PRINCIPAL, 'openai', deps());

    expect(result).toEqual({ status: 'verified', message: 'The provider accepted the key.' });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://upstream.example.test/v1/chat/completions');
    expect(fetchCalls[0]?.body).toMatchObject({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
      max_tokens: 16,
    });
    // The ping carries the verification timeout, so a hung provider cannot
    // leave "Verifying…" spinning.
    expect(fetchCalls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  // The verification timeout fires while the fetch is in flight. The direct
  // transport rejects with the signal's TimeoutError; the AI SDK transport
  // rethrows a ClientAbortError. Both are the same verdict.
  test.each([
    ['an openai-compatible', 'openai', deps()],
    ['an AI SDK', 'anthropic', ANTHROPIC_DEPS],
  ] as const)('%s upstream that outlives the verification timeout is unknown', async (_name, providerId, overrides) => {
    const verificationTimeout = new AbortController();
    spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => verificationTimeout.signal);
    stubFetch(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error('the ping carried no abort signal'));
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          verificationTimeout.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        }),
    );

    expect(await verifyProviderConnection(PRINCIPAL, providerId, overrides)).toEqual({
      status: 'unknown',
      message: "Verification timed out — couldn't confirm the key.",
    });
  });

  test('a network failure is unknown with its message', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed: connection refused');
    });

    expect(await verifyProviderConnection(PRINCIPAL, 'openai', deps())).toEqual({
      status: 'unknown',
      message: 'fetch failed: connection refused',
    });
  });
});

// The AI SDK transport THROWS an UpstreamHttpError for a non-2xx answer, so
// these rows reach the thrown-error verdicts, not the `!response.ok` ones.
describe('HTTP verdict parity', () => {
  for (const status of [401, 403, 429, 400, 500]) {
    for (const body of ['', ' plain failure ', '{"error":{"message":" nested failure "}}', '{"message":" top failure "}', '{}']) {
      test(`${status} with ${JSON.stringify(body)} keeps response/thrown parity`, async () => {
        const message = status === 429
          ? "Rate limited while verifying — couldn't confirm the key."
          : (body.includes('nested failure') ? 'nested failure' : body.includes('top failure') ? 'top failure' : body.includes('plain failure') ? 'plain failure' : undefined)
            ?? (status === 401 || status === 403 ? `The provider rejected the key (HTTP ${status}).` : `The provider returned HTTP ${status} — couldn't confirm.`);
        const expected: ProviderVerifyResult = { status: status === 401 || status === 403 ? 'invalid' : 'unknown', message };
        stubFetch(() => new Response(body, { status }));
        expect(await verifyProviderConnection(PRINCIPAL, 'openai', deps())).toEqual(expected);
        stubFetch(() => new Response(body, { status, headers: { 'content-type': 'application/json' } }));
        expect(await verifyProviderConnection(PRINCIPAL, 'anthropic', ANTHROPIC_DEPS)).toEqual(expected);
        expect(fetchCalls).toHaveLength(1);
      });
    }
  }
});

// A key saved in the Models panel is checked on its own: the check makes the
// key the selection, so resolution serves exactly it, and the row records the
// verdict. The save never depends on the check.
describe('verifyAndRecordAccountKey', () => {
  const row = { secretId: 'sec-1', accountId: 'acct-1', projectId: 'project-1', providerId: 'openai', name: 'OPENAI_API_KEY' };
  const checkedAt = new Date('2026-11-11T12:00:00Z');

  test('the provider rejecting the key records invalid with its words', async () => {
    const recorded: unknown[] = [];
    stubFetch(() => new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 }));
    const result = await verifyAndRecordAccountKey(row, 'user-1', {
      verify: (principal, key) => verifyAccountKey(principal, key, deps({
        resolveCandidates: async (_p, _m) => [OPENAI_COMPAT],
      })),
      record: async (...args) => void recorded.push(args),
      budget: async () => undefined,
      now: () => checkedAt,
    });
    expect(result).toEqual({ status: 'invalid', message: 'Incorrect API key provided', checkedAt });
    expect(recorded).toEqual([['sec-1', 'acct-1', { status: 'invalid', message: 'Incorrect API key provided', checkedAt }]]);
    // One cheap call: 16 output tokens at most.
    expect(fetchCalls.map((call) => call.body.max_tokens)).toEqual([16]);
  });

  test('a network failure records unknown, never invalid', async () => {
    stubFetch(() => { throw new TypeError('fetch failed'); });
    const result = await verifyAndRecordAccountKey(row, 'user-1', {
      verify: (principal, key) => verifyAccountKey(principal, key, deps()),
      record: async () => {},
      budget: async () => undefined,
      now: () => checkedAt,
    });
    expect(result?.status).toBe('unknown');
  });

  test('the check releases its budget admission, whether the provider answers or the call fails', async () => {
    const releases: unknown[][] = [];
    for (const answer of [() => new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }), () => { throw new TypeError('fetch failed'); }]) {
      stubFetch(answer);
      await verifyAndRecordAccountKey(row, 'user-1', {
        verify: (principal, key) => verifyAccountKey(principal, key, deps({ resolveCandidates: async () => [OPENAI_COMPAT] })),
        record: async () => {},
        budget: async () => 'admission-1',
        release: (...args) => void releases.push(args),
        now: () => checkedAt,
      });
    }
    expect(releases).toEqual([['project-1', 'user-1', null, 'admission-1'], ['project-1', 'user-1', null, 'admission-1']]);
  });

  test('the check selects exactly the saved key', async () => {
    const seen: unknown[] = [];
    stubFetch(() => new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await verifyAccountKey(PRINCIPAL, { secretId: 'sec-1', providerId: 'openai' }, {
      pickVerificationModel: () => 'openai/gpt-4o-mini',
      resolveCandidates: async (...args) => { seen.push(args); return [OPENAI_COMPAT]; },
    });
    expect(result.status).toBe('verified');
    expect(seen).toHaveLength(1);
  });

  test('a ChatGPT login, a key with no project, or an unknown provider is not checked', async () => {
    const record = mock(async () => {});
    for (const other of [
      { ...row, providerId: 'codex', name: 'CODEX_AUTH_JSON' },
      { ...row, projectId: null },
      { ...row, providerId: 'made-up', name: 'MADE_UP_API_KEY' },
    ]) {
      expect(await verifyAndRecordAccountKey(other, 'user-1', { record, budget: async () => {} })).toBeNull();
    }
    expect(record).not.toHaveBeenCalled();
  });
});
