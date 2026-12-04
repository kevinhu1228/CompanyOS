/**
 * Integration test (real Postgres, the real proxy turn path `forwardToSandbox`,
 * Platinum faked at `fetch`): a turn that a person other than the session's
 * creator starts marks the session (projects/lib/on-behalf-of.ts
 * `bindSessionTurnIdentity`, drives/session-reach.ts). The turn can leave code
 * and files in the box, so the box loses the creator's personal folder before
 * the prompt reaches it, and no later box of the session mounts it again.
 *
 * - Another member prompts the creator's private session: `/drives/me` leaves
 *   the box before the forward, the row carries the mark, and a resume plan
 *   names no personal folder.
 * - An account admin (oversight) prompts it: the same.
 * - Negative control: the creator's own turn sets no mark and the box keeps
 *   `/drives/me`.
 *
 * The box's transport (its ingress, its env push, its owner check) is stubbed;
 * the bind, the mark and the mount passes are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realRequestContext from '../lib/request-context';
import * as realEnvSync from '../projects/lib/sandbox-env-sync';
import * as realTitle from '../projects/session-title-generate';
import * as realBackend from '../sandbox-proxy/backend';
import * as realOwnership from '../shared/preview-ownership';

/** The box the stubbed backend answers for (`loadSandbox`), set per turn. */
let record: realBackend.SandboxRecord | null = null;

mock.module('../lib/request-context', () => ({ ...realRequestContext, getTraceHeaders: () => ({}) }));
mock.module('../shared/preview-ownership', () => ({ ...realOwnership, canAccessPreviewSandbox: async () => true, canAccessSandboxSession: async () => true }));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...realEnvSync, syncSandboxEnvForPrompt: async () => {} }));
mock.module('../projects/session-title-generate', () => ({ ...realTitle, generateSessionTitleFromFirstPrompt: async () => {} }));
mock.module('../sandbox-proxy/backend', () => ({
  ...realBackend,
  loadSandbox: async () => record,
  routeSandboxIngress: () => ({ effectivePort: 8000 }),
  resolveSandboxIngress: async () => ({ url: 'http://box.invalid', headers: {} }),
  buildSandboxUpstreamHeaders: async () => ({}),
  invalidatePreviewLink: () => {},
  markSandboxUsed: () => {},
  markSandboxErrored: async () => {},
  wakeSandbox: async () => {},
}));
// Imported after the stubs above: its graph evaluates the proxy's turn path.
const realSessionOpen = await import('../projects/session-open');
mock.module('../projects/session-open', () => ({ ...realSessionOpen, resumeStoppedSandboxByExternalId: async () => true }));

const { eq } = await import('drizzle-orm');
const { projectSessions } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { forwardToSandbox } = await import('../sandbox-proxy/routes/preview');
const { __resetPromptDedupe } = await import('../sandbox-proxy/prompt-dedupe');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { installFollowSuite, person, runningBox } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-turn-reach');

/** The forward of a prompt, as the ordered log records it. */
const FORWARD = 'FORWARD prompt';
const ME = encodeURIComponent('/drives/me');
let platinumFetch: typeof fetch;
const boxFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== 'box.invalid') return platinumFetch(input, init);
  if (url.pathname.endsWith('/prompt_async')) platinum.requests.push(FORWARD);
  return Response.json({ ok: true });
}) as typeof fetch;

beforeAll(() => {
  // After the fake Platinum (installFollowSuite): the box's own requests never reach it.
  platinumFetch = globalThis.fetch;
  globalThis.fetch = boxFetch;
});
afterAll(async () => {
  if (globalThis.fetch === boxFetch) globalThis.fetch = platinumFetch;
  await cleanupFixtures();
  mock.restore();
});
beforeEach(() => __resetPromptDedupe());

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

let seq = 0;
/** A turn of `prompter` through the proxy, as a person starts one (a JWT or a personal token: `bindTurnIdentity`). */
function prompt(w: World, box: Box, prompter: Person): Promise<Response> {
  record = { sandboxId: box.sessionId, externalId: box.ext, sessionId: box.sessionId, agentName: 'helper', projectId: w.projectId, accountId: w.accountId, provider: 'platinum', status: 'active', baseUrl: '', serviceKey: 'svc-key' };
  seq += 1;
  return forwardToSandbox(
    box.ext,
    8000,
    { kind: 'principal', userId: prompter.userId, callerSessionId: null, boundCredentialSessionId: null, sandboxAuthored: false, bindTurnIdentity: true },
    'POST',
    '/session/ses_1/prompt_async',
    '',
    new Headers({ 'content-type': 'application/json', 'idempotency-key': `turn-${seq}-${crypto.randomUUID()}` }),
    new TextEncoder().encode(JSON.stringify({ parts: [{ type: 'text', text: `turn ${seq}` }] })).buffer as ArrayBuffer,
    'http://localhost:3000',
  );
}

async function markOf(sessionId: string): Promise<Date | null> {
  const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.at ?? null;
}

async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

/** The creator's private session with a running box that holds `/drives/me`, and the creator's own first turn. */
async function creatorBox(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const box = await runningBox(w, launcher);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  expect((await prompt(w, box, launcher)).status).toBe(200);
  expect(await markOf(box.sessionId)).toBeNull();
  platinum.reset();
  return { w, launcher, box };
}

/** The turn marked the session, `/drives/me` left the box before the prompt reached it, and no resume plan names it. */
async function expectMarkedBeforeForward(w: World, launcher: Person, box: Box): Promise<void> {
  expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
  const forward = platinum.requests.indexOf(FORWARD);
  const drop = platinum.requests.findIndex((r) => r.startsWith('DELETE ') && r.endsWith(`/volumes/${ME}`));
  expect(forward).toBeGreaterThan(-1);
  expect(drop).toBeGreaterThan(-1);
  expect(drop).toBeLessThan(forward);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('session');
}

describe("a turn by a person other than the creator marks the session before the prompt reaches its box", () => {
  test("another member prompts the creator's private session: /drives/me leaves the box before the forward, and the creator's next box mounts none", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-member');
    const member = await person(w, 'member', { projectRole: 'member' });
    expect((await prompt(w, box, member)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
    // The creator's own turn after it: the mark stays, the folder does not come back.
    platinum.reset();
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  });

  test("an account admin prompts it through oversight: the same", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-admin');
    const admin = await person(w, 'admin', { accountRole: 'admin' });
    expect((await prompt(w, box, admin)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test("negative control: the creator's own turns set no mark, and the box keeps /drives/me", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-own');
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeNull();
    expect(platinum.requests.filter((r) => r.endsWith(`/volumes/${ME}`))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(true);
  });
});
