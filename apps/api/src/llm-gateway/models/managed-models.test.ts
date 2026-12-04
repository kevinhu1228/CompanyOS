import { describe, expect, test } from 'bun:test';

import { PLATINUM_MODELS_RESPONSE, TEST_MANAGED_LINEUP } from '../../__tests__/fixtures/managed-lineup';
import {
  canonicalManagedModelId,
  retiredManagedModelReplacement,
  getRuntimeManagedModel,
  isKnownManagedModelId,
  isManagedAudioModelId,
  isRetiredManagedModelId,
  automaticManagedModel,
  isRuntimeManagedModelId,
  loadManagedLineup,
  managedAudioModelIdsFromPlatinum,
  managedLineup,
  managedLineupRevision,
  managedModelsFromPlatinum,
  type ManagedModel,
  resolvePlatformDefaultModelId,
  __setManagedLineupForTest,
} from './managed-models';
import { servedManagedModels } from './served-managed-models';

const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

describe('the managed lineup is what Platinum Inference lists', () => {
  test('maps Platinum /models to the lineup, in Platinum order', () => {
    expect(managedModelsFromPlatinum(PLATINUM_MODELS_RESPONSE)).toEqual(TEST_MANAGED_LINEUP);
  });

  test('skips entries Platinum does not own or did not price', () => {
    const [model] = PLATINUM_MODELS_RESPONSE.data;
    expect(managedModelsFromPlatinum({ data: [
      { ...model, owned_by: 'tabby' },
      { ...model, id: 'unpriced', pricing: undefined },
      { ...model, id: 'text-only', modalities: { input: ['text'], output: ['text'] }, reasoning_efforts: [] },
    ] })).toEqual([{ ...TEST_MANAGED_LINEUP[0]!, id: 'text-only', vision: false, reasoningOptions: undefined }].map(
      ({ reasoningOptions: _, ...m }) => m,
    ));
  });

  test('a model Platinum adds is served the next load, with no code change', async () => {
    const added = { ...PLATINUM_MODELS_RESPONSE.data[1]!, id: 'qwen-x', name: 'Qwen X', pricing: { input: 0.2, output: 0.8 } };
    expect(await loadManagedLineup(answer({ data: [...PLATINUM_MODELS_RESPONSE.data, added] }))).toBe(true);
    expect(managedLineup().map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen-x']);
    expect(getRuntimeManagedModel('qwen-x')?.pricing).toEqual({ inputPerMillion: 0.2, outputPerMillion: 0.8 });
    expect(isKnownManagedModelId('qwen-x')).toBe(true);
  });

  test('a failed load keeps the last good lineup', async () => {
    __setManagedLineupForTest(TEST_MANAGED_LINEUP);
    expect(await loadManagedLineup(answer({ error: 'down' }, 503))).toBe(false);
    expect(await loadManagedLineup(async () => { throw new Error('network'); })).toBe(false);
    expect(await loadManagedLineup(answer({ object: 'list' }))).toBe(false);
    expect(managedLineup()).toEqual(TEST_MANAGED_LINEUP);
  });

  test('sends the Platinum key to {PLATINUM_INFERENCE_URL}/models', async () => {
    let seen: { url: string; auth: string | null } | null = null;
    await loadManagedLineup(async (url, init) => {
      seen = { url, auth: new Headers(init?.headers).get('authorization') };
      return new Response(JSON.stringify(PLATINUM_MODELS_RESPONSE));
    });
    expect(seen!.url.endsWith('/models')).toBe(true);
    expect(seen!.auth).toMatch(/^Bearer \S+/);
  });
});

// Platinum's `/models` with the entries an org granted private models sees
// (shapes from the Platinum change that added them), private chat model first.
const PRIVATE_CHAT = { ...PLATINUM_MODELS_RESPONSE.data[1]!, id: 'small-private', name: 'Small Private', private: true };
const AUDIO = [
  {
    id: 'stt-private', object: 'model', owned_by: 'platinum', name: 'STT', private: true,
    modalities: { input: ['audio'], output: ['text'] }, pricing: { audio_hour: 0.04, min_seconds: 10 },
  },
  {
    id: 'tts-private', object: 'model', owned_by: 'platinum', name: 'TTS', private: true,
    modalities: { input: ['text'], output: ['audio'] }, pricing: { characters_million: 15 },
  },
];
const WITH_PRIVATE = { object: 'list', data: [PRIVATE_CHAT, ...PLATINUM_MODELS_RESPONSE.data, ...AUDIO] };

describe('private models answer by id and are listed nowhere', () => {
  test('a private chat model resolves by its bare id but is outside the lineup, the served set and the default', async () => {
    expect(await loadManagedLineup(answer(WITH_PRIVATE))).toBe(true);
    expect(getRuntimeManagedModel('small-private')).toMatchObject({ id: 'small-private', private: true });
    expect(managedLineup().map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'glm-5.3-flash']);
    expect(servedManagedModels().map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'glm-5.3-flash']);
    // Platinum lists it first; the default and a retired id's successor still take the first public model.
    expect(resolvePlatformDefaultModelId('', servedManagedModels())).toBe('deepseek-v4.1-flash');
    expect(canonicalManagedModelId('kimi-k3')).toBe('deepseek-v4.1-flash');
    expect(isRuntimeManagedModelId('small-private')).toBe(false);
    expect(isRuntimeManagedModelId('glm-5.3-flash')).toBe(true);
  });

  test('an audio model is no chat model: it resolves only as a managed audio id', async () => {
    expect(managedModelsFromPlatinum({ data: AUDIO })).toEqual([]);
    expect(managedAudioModelIdsFromPlatinum(WITH_PRIVATE)).toEqual(['stt-private', 'tts-private']);
    expect(await loadManagedLineup(answer(WITH_PRIVATE))).toBe(true);
    expect(isManagedAudioModelId('stt-private')).toBe(true);
    expect(isManagedAudioModelId('tts-private')).toBe(true);
    expect(isManagedAudioModelId('glm-5.3-flash')).toBe(false);
    expect(getRuntimeManagedModel('stt-private')).toBeUndefined();
    expect(managedLineup().some((m) => m.id.endsWith('-private'))).toBe(false);
  });

  test('reloading the same list changes nothing, so derived catalogs do not rebuild', async () => {
    await loadManagedLineup(answer(WITH_PRIVATE));
    const revision = managedLineupRevision();
    await loadManagedLineup(answer(WITH_PRIVATE));
    expect(managedLineupRevision()).toBe(revision);
    await loadManagedLineup(answer({ ...WITH_PRIVATE, data: WITH_PRIVATE.data.slice(0, -1) }));
    expect(managedLineupRevision()).toBe(revision + 1);
    expect(isManagedAudioModelId('tts-private')).toBe(false);
  });
});

const managed = (id: string): ManagedModel => ({
  id,
  name: id,
  pricing: { inputPerMillion: 1, outputPerMillion: 1 },
  vision: false,
  limit: { context: 1_000, output: 1_000 },
});

describe('resolvePlatformDefaultModelId — the platform default must always be reachable', () => {
  // Platinum's order: Amazon Ergo first.
  const lineup = [managed('ergo-1.0'), managed('morph-dsv4flash')];
  const platinum = [managed('ergo-1.0'), managed('glm-5.3-flash'), managed('deepseek-v4.1-flash')];

  test('keeps the configured default when it is actually served', () => {
    const served = [managed('morph-glm53-744b'), ...lineup];
    expect(resolvePlatformDefaultModelId('morph-glm53-744b', served)).toBe('morph-glm53-744b');
  });

  test('falls back to the automatic choice when the configured default is unreachable', () => {
    expect(resolvePlatformDefaultModelId('morph-glm53-744b', lineup)).toBe('morph-dsv4flash');
  });

  test('accepts and preserves the opencode `kortix/<id>` ref form', () => {
    expect(resolvePlatformDefaultModelId('kortix/morph-glm53-744b', lineup)).toBe('morph-dsv4flash');
    const served = [managed('morph-glm53-744b'), ...lineup];
    expect(resolvePlatformDefaultModelId('kortix/morph-glm53-744b', served)).toBe('kortix/morph-glm53-744b');
  });

  test('an empty configured default takes DeepSeek V4.1 Flash, then GLM 5.3 Flash, never Ergo or Kimi', () => {
    expect(resolvePlatformDefaultModelId('', platinum)).toBe('deepseek-v4.1-flash');
    expect(resolvePlatformDefaultModelId('', platinum.filter((m) => m.id !== 'deepseek-v4.1-flash'))).toBe('glm-5.3-flash');
    expect(resolvePlatformDefaultModelId('', [managed('ergo-1.0')])).toBe('');
    expect(resolvePlatformDefaultModelId('', [managed('kimi-k3.1-pro-abliterated')])).toBe('');
  });

  test('Ergo is the default only when an operator configures it', () => {
    expect(resolvePlatformDefaultModelId('ergo-1.0', platinum)).toBe('ergo-1.0');
    expect(resolvePlatformDefaultModelId('kortix/ergo-1.0', platinum)).toBe('kortix/ergo-1.0');
  });

  test('the automatic image model skips Ergo too', () => {
    const images = platinum.map((m) => ({ ...m, vision: m.id !== 'glm-5.3-flash' }));
    expect(automaticManagedModel(images, (m) => m.vision)?.id).toBe('deepseek-v4.1-flash');
    expect(automaticManagedModel(images.filter((m) => m.id !== 'deepseek-v4.1-flash'), (m) => m.vision)).toBeUndefined();
  });

  test('leaves a BYOK default untouched — it resolves from a project key, not a managed transport', () => {
    expect(resolvePlatformDefaultModelId('anthropic/claude-opus-4-8', lineup)).toBe(
      'anthropic/claude-opus-4-8',
    );
  });

  test('leaves the configured default unchanged when nothing managed is served at all', () => {
    expect(resolvePlatformDefaultModelId('morph-glm53-744b', [])).toBe('morph-glm53-744b');
    expect(resolvePlatformDefaultModelId('', [])).toBe('');
  });
});

describe('isRetiredManagedModelId', () => {
  test('the two ids from the 2026-09-28 sweep are retired', () => {
    expect(isRetiredManagedModelId('deepseek-v4-flash-0731')).toBe(true);
    expect(isRetiredManagedModelId('grok-4.6')).toBe(true);
  });

  test('a current lineup id is not retired', () => {
    expect(isRetiredManagedModelId('deepseek-v4.1-flash')).toBe(false);
    expect(isRetiredManagedModelId('glm-5.3-flash')).toBe(false);
    // Kimi K3 left the lineup on 2026-10-19.
    expect(isRetiredManagedModelId('kimi-k3')).toBe(true);
  });

  test('an id this catalog has never heard of is not retired — it is simply unknown', () => {
    expect(isRetiredManagedModelId('not-a-real-model')).toBe(false);
  });
});

describe('a retired id follows the live lineup', () => {
  test('canonicalManagedModelId maps a retired id to the automatic choice, never Ergo', () => {
    __setManagedLineupForTest([managed('ergo-1.0'), managed('qwen-x')]);
    expect(canonicalManagedModelId('morph-dsv41flash')).toBe('qwen-x');
    __setManagedLineupForTest([managed('ergo-1.0'), managed('qwen-x'), managed('deepseek-v4.1-flash')]);
    expect(canonicalManagedModelId('kimi-k3')).toBe('deepseek-v4.1-flash');
    expect(canonicalManagedModelId('deepseek-v4.1-flash')).toBe('deepseek-v4.1-flash');
    __setManagedLineupForTest([]);
    expect(canonicalManagedModelId('morph-dsv41flash')).toBe('morph-dsv41flash');
  });

  test('Kimi K3.1 Pro keeps working while Platinum serves it, so Kortix and Platinum may ship in either order', () => {
    __setManagedLineupForTest([managed('kimi-k3.1-pro'), managed('deepseek-v4.1-flash')]);
    expect(isRetiredManagedModelId('kimi-k3.1-pro')).toBe(false);
    expect(canonicalManagedModelId('kimi-k3.1-pro')).toBe('kimi-k3.1-pro');
    expect(retiredManagedModelReplacement('kimi-k3.1-pro')).toBeUndefined();
    __setManagedLineupForTest([managed('kimi-k3.1-pro'), managed('ergo-1.0'), managed('deepseek-v4.1-flash')]);
    expect(canonicalManagedModelId('kimi-k3.1-pro')).toBe('kimi-k3.1-pro');
    __setManagedLineupForTest([]);
  });

  test('once Platinum drops Kimi K3.1 Pro it is retired and moves to Amazon Ergo, its replacement, while Platinum serves Ergo', () => {
    __setManagedLineupForTest([managed('ergo-1.0'), managed('deepseek-v4.1-flash')]);
    expect(isRetiredManagedModelId('kimi-k3.1-pro')).toBe(true);
    expect(isKnownManagedModelId('kimi-k3.1-pro')).toBe(true);
    expect(canonicalManagedModelId('kimi-k3.1-pro')).toBe('ergo-1.0');
    expect(retiredManagedModelReplacement('kimi-k3.1-pro')).toBe('ergo-1.0');
    expect(retiredManagedModelReplacement('kimi-k3')).toBeUndefined();
    __setManagedLineupForTest([managed('deepseek-v4.1-flash')]);
    expect(canonicalManagedModelId('kimi-k3.1-pro')).toBe('deepseek-v4.1-flash');
    expect(retiredManagedModelReplacement('kimi-k3.1-pro')).toBeUndefined();
    __setManagedLineupForTest([]);
  });

  test('the abliterated Kimi keeps working while served, then moves to the abliterated DeepSeek', () => {
    __setManagedLineupForTest([managed('kimi-k3.1-pro-abliterated'), managed('deepseek-v4.1-flash-abliterated')]);
    expect(isRetiredManagedModelId('kimi-k3.1-pro-abliterated')).toBe(false);
    expect(canonicalManagedModelId('kimi-k3.1-pro-abliterated')).toBe('kimi-k3.1-pro-abliterated');
    __setManagedLineupForTest([managed('ergo-1.0'), managed('deepseek-v4.1-flash-abliterated')]);
    expect(isRetiredManagedModelId('kimi-k3.1-pro-abliterated')).toBe(true);
    expect(canonicalManagedModelId('kimi-k3.1-pro-abliterated')).toBe('deepseek-v4.1-flash-abliterated');
    expect(retiredManagedModelReplacement('kimi-k3.1-pro-abliterated')).toBe('deepseek-v4.1-flash-abliterated');
    __setManagedLineupForTest([]);
  });
});
