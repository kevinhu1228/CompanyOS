import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { config } from '../../config';

// Run alone: Bun module mocks are process-global.
let billing: Record<string, unknown> = { ok: true };
let inserted: Record<string, unknown> | undefined;
/** Every row inserted, in order (the session row first). */
let insertedRows: Record<string, unknown>[] = [];
/** The Bots whose chat context session create built (`botSessionRuntimeContext`). */
let botContextFor: string[] = [];
/** The billing entitlement under test. False = free tier (KRTX-1067). */
let mayUseManagedModels = true;
/** The agent's `project.gitops.read` grant and the launcher's `project.file.read`: the two halves of `repository_access`. */
let agentAllowsRepository = false;
let launcherMayRead = false;
let launcherAsked: unknown[] | undefined;

// The account's EU data boundary (accounts/data-boundary-core.ts): none; the real read would hit the mocked db.
const boundaryCore = await import('../../accounts/data-boundary-core');
mock.module('../../accounts/data-boundary-core', () => ({ ...boundaryCore, accountDataBoundary: async () => null, projectDataBoundary: async () => null }));
mock.module('../../billing/services/billing-gate', () => ({ checkBillingAdmission: async () => billing }));
mock.module('../../billing/services/entitlements', () => ({ accountMayUseManagedModels: async () => mayUseManagedModels }));
mock.module('../../shared/audit', () => ({ recordAuditEvent: async () => {} }));
/** The manifest's agents. */
let agentSpecs: Array<Record<string, unknown>> = [];
mock.module('../agents', () => ({
  loadProjectAgents: async () => ({ specs: agentSpecs, errors: [], defaultAgent: 'default', builtinAgents: { my_kortix: false } }),
  agentGrantAllowsRepository: () => agentAllowsRepository,
  sandboxFromLoadedAgents: () => null,
}));
mock.module('./launcher-repository-access', () => ({
  launcherMayReadRepository: async (...args: unknown[]) => {
    launcherAsked = args;
    return launcherMayRead;
  },
}));
mock.module('./session-connector-bindings', () => ({
  parseSessionConnectorBindings: () => ({ ok: true, bindings: undefined }),
  validateSessionConnectorBindings: async () => ({ ok: true, bindings: [] }),
  sessionConnectorBindingsRequirePrivateVisibility: () => false,
}));
mock.module('../../shared/db', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => unknown) => fn({
      insert: () => ({ values: (value: Record<string, unknown>) => {
        inserted = value;
        insertedRows.push(value);
        return { returning: async () => [value] };
      } }),
    }),
  },
}));
mock.module('./bots/context', () => ({
  botSessionRuntimeContext: async (botId: string) => {
    botContextFor.push(botId);
    return { 'kortix.bot.id': botId };
  },
  botChildRuntimeContext: async () => null,
}));
mock.module('../../platform/services/session-sandbox', () => ({ provisionSessionSandbox: async () => {} }));
mock.module('./git', () => ({ withProjectGitAuth: async (project: unknown) => project }));
mock.module('./session-runtime-context', () => ({
  parseSessionRuntimeContext: () => ({ ok: true }),
  mergeSessionSandboxEnv: (env: unknown) => env,
  buildSessionRuntimeContextEnv: () => ({}),
}));
// The default chain a fresh account's model pin flows through. Nothing is
// stored, so it resolves to "the platform default applies".
let servable = (_model: string) => true;
mock.module('../../llm-gateway/resolution/default-model', () => ({
  isModelServableForAccount: async ({ model }: { model: string }) => servable(model),
  resolveEffectiveModel: async () => ({ model: null, source: 'platform' as const }),
}));
mock.module('../../llm-gateway/models/served-managed-models', () => ({
  platformDefaultModelId: () => 'deepseek-v4.1-flash',
  isPlatformDefaultModelId: (id: string) => id === 'deepseek-v4.1-flash',
  servedManagedModels: () => [],
  platformVisionModelId: () => '',
}));

// The models the box registers at boot. Empty = the box dies ("pi harness has no model").
let catalogModels: Record<string, unknown> = { 'openai/gpt-x': {} };
mock.module('../../llm-gateway/models/servable-catalog', () => ({
  servableProjectCatalog: async () => ({ models: catalogModels }),
}));

import { createProjectSession } from './sessions';

// My Kortix runs only when kortix.yaml turns it on. This suite characterizes the
// ordinary (non-My Kortix) session-create path — model pin, metadata fields,
// sandbox slug — so its mocked manifest sets `builtin_agents.my_kortix: false`.
// The My Kortix path has its own coverage in unit-my-kortix-agent.test.ts.
const project = {
  projectId: 'synthetic-project', accountId: 'synthetic-account', defaultBranch: 'main',
  metadata: {}, repoUrl: 'https://example.test/repo', manifestPath: 'kortix.yaml',
} as unknown as Parameters<typeof createProjectSession>[0]['project'];

const originalKortixUrl = config.KORTIX_URL;
const originalDefaultModel = config.LLM_GATEWAY_DEFAULT_MODEL;
beforeEach(() => {
  billing = { ok: true };
  inserted = undefined;
  insertedRows = [];
  botContextFor = [];
  mayUseManagedModels = true;
  agentAllowsRepository = false;
  launcherMayRead = false;
  launcherAsked = undefined;
  servable = () => true;
  config.KORTIX_URL = 'https://api.example.test';
  // A non-default operator config, so the free-tier test can tell the RESOLVED
  // platform default apart from the PAID path's raw config fallback.
  config.LLM_GATEWAY_DEFAULT_MODEL = 'glm-5.3-flash';
});
afterAll(() => {
  config.KORTIX_URL = originalKortixUrl;
  config.LLM_GATEWAY_DEFAULT_MODEL = originalDefaultModel;
});

test('billing 402 is the only create gate and inserts nothing', async () => {
  billing = { ok: false, message: 'Payment required', reason: 'insufficient_balance' };
  const result = await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
  expect(result.error?.status).toBe(402);
  expect(result.error?.body.code).not.toBe('concurrent_session_limit');
  expect(inserted).toBeUndefined();
});

test('insert stores the exact create-time metadata fields and override order', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { name: '  Chosen name  ', metadata: { custom_name: 'old', source: 'body', arbitrary: 7 } },
    metadata: { source: 'trigger' },
  });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toEqual({
    arbitrary: 7, custom_name: 'Chosen name', source: 'trigger',
    model: 'kortix/deepseek-v4.1-flash', model_source: 'platform',
    repository_access: false, repository_generation: null, workspace_mode: 'runtime',
    sandbox_slug: 'default',
    audit_v2: {
      actor_type: 'human', authoritative_source: 'human',
      initiator_actor_type: null, initiator_actor_id: null, delegation_depth: 0,
    },
  });
});

// A launcher who may read the repository gets it only through
// `launcherMayReadRepository`, the role check that ignores the account-MFA
// gate (prod 2026-11-12: an MFA account's admins got repository_access false).
test('repository_access follows the agent grant AND launcherMayReadRepository', async () => {
  agentAllowsRepository = true;
  launcherMayRead = true;
  await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
  expect(launcherAsked).toEqual(['synthetic-user', 'synthetic-account', 'synthetic-project']);
  expect(inserted?.metadata).toMatchObject({ repository_access: true, workspace_mode: 'branch' });

  launcherMayRead = false;
  await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
  expect(inserted?.metadata).toMatchObject({ repository_access: false, workspace_mode: 'runtime' });
});

// KRTX-1547: the CLI spawn prompt is the caller's words, verbatim; the worker
// contract rides in `initial_context` and reaches the model only.
test('initial_prompt is stored verbatim and initial_context rides beside it', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: {
      initial_prompt: 'Reply with the single word pong',
      initial_context: '--- session contract ---\nDo not spawn other sessions.',
    },
  });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toMatchObject({
    initial_prompt: 'Reply with the single word pong',
    initial_context: '--- session contract ---\nDo not spawn other sessions.',
  });
});

test('an oversized initial_context is refused and inserts nothing', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { initial_prompt: 'hi', initial_context: 'x'.repeat(8_193) },
  });
  expect(result.error?.status).toBe(400);
  expect(inserted).toBeUndefined();
});

// The boot model of a session with nothing stored. The gateway refuses every
// managed model to a FREE account, so it never boots pinned to the platform
// default: it runs its own connected model, or none.
test('a free-tier account with no model and an empty catalog is refused before any row: 409 no_model_available', async () => {
  mayUseManagedModels = false;
  catalogModels = {};
  try {
    const result = await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
    expect(result.error?.status).toBe(409);
    expect(result.error?.body).toMatchObject({ code: 'no_model_available', plan_upgrade: true });
    expect(inserted).toBeUndefined();
  } finally {
    catalogModels = { 'openai/gpt-x': {} };
  }
});

// A program agent (`run`) never calls a model: with `program_agents` on it
// starts with none, whatever the catalog holds. With the flag off it is a
// model agent and gets the same refusal.
test('a program agent starts with no model and an empty catalog; with program_agents off it is refused', async () => {
  mayUseManagedModels = false;
  catalogModels = {};
  agentSpecs = [{ name: 'runner', path: 'kortix.yaml#agents.runner', enabled: true, connectors: [], permissions: [], env: [], model: null, run: 'echo program-ran' }];
  const flagged = { ...project, metadata: { experimental: { program_agents: true } } } as typeof project;
  try {
    const started = await createProjectSession({ project: flagged, userId: 'synthetic-user', requestingPrincipalType: 'human', body: { agent_name: 'runner', model: 'openai/gpt-x' } });
    expect(started.error).toBeUndefined();
    expect(inserted?.agentName).toBe('runner');
    expect((inserted?.metadata as Record<string, unknown> | undefined)?.model).toBeUndefined();

    inserted = undefined;
    const refused = await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: { agent_name: 'runner' } });
    expect(refused.error?.body).toMatchObject({ code: 'no_model_available' });
    expect(inserted).toBeUndefined();
  } finally {
    catalogModels = { 'openai/gpt-x': {} };
    agentSpecs = [];
  }
});

test('a fresh free-tier account never boots pinned to a managed model', async () => {
  mayUseManagedModels = false;
  const result = await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
  expect(result.error).toBeUndefined();
  expect((inserted?.metadata as Record<string, unknown> | undefined)?.model).toBeUndefined();
});

test('a paid account boots on the resolved platform default (the configured id when Platinum serves it)', async () => {
  mayUseManagedModels = true;
  const result = await createProjectSession({ project, userId: 'synthetic-user', requestingPrincipalType: 'human', body: {} });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toMatchObject({
    model: 'kortix/deepseek-v4.1-flash',
    model_source: 'platform',
  });
});

// 2026-11-02 prod: the web names the model only on the first prompt. A free
// account has no default, so its box booted with no model and pi refused to
// start ("pi harness has no model"). The first prompt's pick is the boot model.
test('a free-tier account with no default boots on the model its first prompt picked', async () => {
  mayUseManagedModels = false;
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { pending_prompt: { text: '', agent: 'default', model: { providerID: 'claude-agent', modelID: 'opus' } } },
  });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toMatchObject({ model: 'claude-agent/opus', model_source: 'explicit' });
});

test('a first-prompt pick the account cannot use, or an unknown Claude id, is not the boot model', async () => {
  mayUseManagedModels = false;
  servable = (model) => model !== 'openrouter/x';
  for (const model of [{ providerID: 'openrouter', modelID: 'x' }, { providerID: 'claude-agent', modelID: 'gpt-9' }]) {
    inserted = undefined;
    const result = await createProjectSession({
      project, userId: 'synthetic-user', requestingPrincipalType: 'human',
      body: { pending_prompt: { text: '', model } },
    });
    expect(result.error).toBeUndefined();
    expect(((inserted as { metadata?: Record<string, unknown> } | undefined)?.metadata)?.model).toBeUndefined();
  }
});

test('a paid account keeps its default as the boot model; the first prompt still carries its pick', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { pending_prompt: { text: '', model: { providerID: 'claude-agent', modelID: 'opus' } } },
  });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toMatchObject({ model: 'kortix/deepseek-v4.1-flash', model_source: 'platform' });
});

// KRTX-4724: the web's launch pick now rides the same top-level `model` the CLI
// and mobile send. The pin lands on the row at create, so the starting
// session's selector shows the launch model from the first read — before the
// runtime is up — instead of the project default.
test('a top-level create model pins the row with source explicit before the runtime starts', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: {
      model: 'deepseek-v4.1-flash',
      pending_prompt: { text: '', model: { providerID: 'kortix', modelID: 'deepseek-v4.1-flash' } },
    },
  });
  expect(result.error).toBeUndefined();
  expect(inserted?.metadata).toMatchObject({ model: 'kortix/deepseek-v4.1-flash', model_source: 'explicit' });
});

test('an unservable top-level create model refuses the create instead of pinning a dead model', async () => {
  servable = (model) => model !== 'openrouter/x';
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { model: 'openrouter/x' },
  });
  expect(result.error).toMatchObject({ status: 400, body: { code: 'INVALID_SESSION_MODEL' } });
  expect(((inserted as { metadata?: Record<string, unknown> } | undefined)?.metadata)?.model).toBeUndefined();
});

// Only the platform names a Bot chat (`kortix_bot`): `botChatId`, which only `ensureBotChat` passes.
const FORGED_BOT = '44444444-4444-4444-8444-444444444444';
const CHAT_BOT = '33333333-3333-4333-8333-333333333333';

test('a create whose body and metadata name a Bot gets no Bot context and stores no Bot marks', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { metadata: { source: 'bot', bot_id: FORGED_BOT, kind: 'x' } },
    metadata: { source: 'bot', bot_id: FORGED_BOT },
  });
  expect(result.error).toBeUndefined();
  expect(botContextFor).toEqual([]);
  const metadata = insertedRows[0]?.metadata as Record<string, unknown>;
  expect(metadata.bot_id).toBeUndefined();
  expect(metadata.source).toBeUndefined();
  expect(metadata.kind).toBe('x');
  expect(JSON.stringify(insertedRows)).not.toContain(FORGED_BOT);
});

test('the Bot chat create (`botChatId`) gets that Bot’s context and `bot_id`, never the one its metadata names', async () => {
  const result = await createProjectSession({
    project, userId: 'synthetic-user', requestingPrincipalType: 'human',
    body: { metadata: { bot_id: FORGED_BOT } },
    metadata: { source: 'bot', bot_id: FORGED_BOT, name: 'Ops' },
    botChatId: CHAT_BOT,
  });
  expect(result.error).toBeUndefined();
  expect(botContextFor).toEqual([CHAT_BOT]);
  const metadata = insertedRows[0]?.metadata as Record<string, unknown>;
  expect(metadata).toMatchObject({ source: 'bot', bot_id: CHAT_BOT, name: 'Ops' });
  expect(JSON.stringify(insertedRows)).not.toContain(FORGED_BOT);
});
