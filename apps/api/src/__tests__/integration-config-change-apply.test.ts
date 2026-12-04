/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the one config
 * write path, `applyConfigChange` (Config Volume Plan P4.1), on a workspace
 * served from its config volume.
 *
 * - Two writers of different files both land, the second after one
 *   `head_moved` (the API's pre-check, or Platinum's commit answer); two
 *   writers of one file: the second answers 409 naming it. A rename is one
 *   version.
 * - Every refusal saves nothing: an invalid `kortix.yaml` (422), a member
 *   without the section's permission (403), a governed agent that grants
 *   what it does not hold (403), a secret in an added line (422; a person
 *   with `allowSecrets` saves it), a Platinum without the P2.3 contract (fails
 *   closed, the plan cancelled), three `head_moved` in a row (503 `config_busy`).
 * - After a save: the compile record of the new version is stored, and the
 *   new-version notify ran once with its id. A `noop` answer stores nothing.
 * - Checks run on what lands: a retry checks again on the head it saves on.
 *   Write rights per path, config paths only, the file mode kept, the
 *   secret override for a person only (never a session principal).
 * - An unknown commit outcome is resolved only by the repeated commit call
 *   on the same upload, 0.5 s and 1 s apart. A failed path-index write is
 *   filled by the next write's reconcile, paging back to the newest indexed
 *   version; the writer's own row wins over a fill that ran first.
 * - `kortix.yaml` and its imports take only the section actions.
 * - A `head_moved` with `merge_pending` waits for the head, at most 5 s.
 *
 * - A change that removes the agents map, a path with a control character,
 *   a change over the import bounds, a file that leaves the import set, a
 *   mode change a listing does not name: each refused, nothing saved.
 * - `default_agent` is under the grant ceiling; the governance rule reads
 *   governed before, ungoverned after (a base that does not compile is
 *   governed); a path in a pathspec form and a message over 4096 bytes are
 *   refused; removing `kortix.yaml` asks the section actions; a listing's
 *   file type bits never read as a mode change.
 * - A file the change adds to the import set (existing or new) takes the
 *   path right its direct route asserts. My Kortix: a governed agent that
 *   turns it on answers 403 `agent_grant_escalation`, also when it holds
 *   `project.config.automerge`; a person whose role lacks that action turns
 *   it on.
 *
 * The git store (flag off) is covered by
 * integration-config-change-apply-git.test.ts. No real sleep: the clock of
 * the stored record is passed in, and `Bun.sleep` is a fake clock that
 * records every wait.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { and, eq } = await import('drizzle-orm');
const { configCompiled, configVersionPaths, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const pathIndex = await import('../projects/config-volume/paths');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { applyConfigChange } = await import('../projects/config-source/apply-change');
const { resetConfigSourceWarnings } = await import('../projects/config-source');
const { ConfigBaseUnsupportedError, ConfigRemovesUnsupportedError, findConfigVolume, readConfigFile, reconcileConfigHead } = await import('../projects/config-volume');
const volumesApi = await import('../drives/volumes');
const { readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const triggers = await import('../projects/lib/config-convergence-triggers');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { authorize } = await import('../iam/authorize');
type Actor = import('../iam/actor').Actor;

const fake = fakePlatinum();
const notify = spyOn(triggers, 'notifyConfigVersionSaved').mockImplementation(() => undefined);
/** Every wait of the write path, in ms, in order; `onSleep` runs after each with the total so far (a fake clock). */
const sleeps: number[] = [];
let onSleep: ((totalMs: number) => void) | null = null;
const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
  sleeps.push(Number(ms));
  onSleep?.(sleeps.reduce((a, b) => a + b, 0));
});
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-change-apply');
  fake.install();
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.legacy.noBaseEcho = false;
  fake.legacy.noRemovesCount = false;
  fake.noopWhenUnchanged = false;
  fake.dropAttribution = false;
  fake.listsNoMode = false;
  fake.mergePending = false;
  sleeps.length = 0;
  onSleep = null;
  notify.mockClear();
});
afterAll(() => {
  fake.uninstall();
  sleep.mockRestore();
  notify.mockRestore();
});

const V1 = `vc_${'1'.padStart(26, '0')}`;
const NOW = new Date(Date.UTC(2026, 11, 1));
const MANIFEST = [
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write]',
  '    connectors: []',
  '    secrets: []',
  '',
].join('\n');
const HELPER = 'agents:\n  helper:\n    tools: "*"\n';
const RUN_SH = '#!/bin/sh\necho one\n';
/** Synthetic, assembled at runtime: no literal a secret scanner flags. */
const FAKE_GITHUB_TOKEN = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');

let labels = 0;

/**
 * A workspace served from its config volume (V1: the manifest, two agent
 * prompts, an import file, a skill with a 0o755 script), with an owner, an
 * editor without `project.connector.write` and `project.config.automerge`, a
 * filer who also lacks `project.agent.write`, an agent writer who lacks
 * `project.file.write` instead, and a governed agent session.
 */
async function workspace() {
  const label = `cvap-${++labels}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, {
    [V1]: { 'kortix.yaml': MANIFEST, 'agents/a.md': 'Agent A.\n', 'agents/b.md': 'Agent B.\n', 'team/helper.yaml': HELPER, 'skills/tool/SKILL.md': 'Tool.\n', 'skills/tool/run.sh': RUN_SH },
  });
  fake.modesAt.set(V1, new Map([['skills/tool/run.sh', 0o755]]));
  await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  resetConfigSourceWarnings();
  const project = (await loadProjectRow(projectId))!;
  const writers = await seedConfigWriters(projectId, project.accountId, 'cvap');
  return { projectId, project, volumeId: cv.volume.name, ...writers };
}

type W = Awaited<ReturnType<typeof workspace>>;
const change = (files: Record<string, string>, extra: { removes?: string[]; base?: string; message?: string; allowSecrets?: boolean } = {}) => ({
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
  removes: extra.removes ?? [],
  base: extra.base ?? V1,
  message: extra.message ?? 'synthetic change',
  ...(extra.allowSecrets !== undefined ? { allowSecrets: extra.allowSecrets } : {}),
});
const headOf = (w: W) => [...fake.volumes.get(w.volumeId)!.keys()].at(-1)!;
const fileAtHead = (w: W, path: string) => fake.volumes.get(w.volumeId)!.get(headOf(w))!.get(path) ?? null;
const writesSince = (mark: number) => fake.writes.slice(mark);
const apply = (w: W, actor: Actor, c: ReturnType<typeof change>, authType?: string) =>
  applyConfigChange(actor, w.project, c, authType ? { now: NOW, authType, sessionPrincipal: false } : { now: NOW });
const commitOutcomes = (mark: number) => writesSince(mark).filter((x) => x.op === 'commit').map((x) => x.outcome);
/** The versions of the workspace that have a stored compile record. */
const compiledVersions = async (w: W) =>
  (await db.select({ versionId: configCompiled.versionId }).from(configCompiled).where(eq(configCompiled.projectId, w.projectId))).map((r) => r.versionId).sort();
/** The path index rows of one version. */
const pathRows = async (w: W, versionId: string) =>
  (
    await db
      .select({ path: configVersionPaths.path, kind: configVersionPaths.authorKind, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
      .from(configVersionPaths)
      .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)))
  ).sort((x, y) => x.path.localeCompare(y.path));
const versionIds = (w: W) => [...fake.volumes.get(w.volumeId)!.keys()];

/** Platinum writes since `mark` show no commit and no staged plan left open. */
function savedNothing(mark: number) {
  const since = writesSince(mark);
  expect(since.filter((x) => x.op === 'commit')).toEqual([]);
  for (const plan of since.filter((x) => x.op === 'plan')) expect(since.some((x) => x.op === 'cancel' && x.upload === plan.upload)).toBe(true);
}

describe('two writers', () => {
  test('different files: both land, the second after one head_moved; both files read back at the head; two versions with authors and messages', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({ 'agents/a.md': 'Agent A, edited by a person.\n' }, { message: 'edit a' }));
    const mark = fake.writes.length;
    const b = await apply(w, w.agent, change({ 'agents/b.md': 'Agent B, edited by an agent.\n' }, { message: 'edit b' }));
    expect(a.status).toBe('applied');
    expect(b.status).toBe('applied');
    if (a.status !== 'applied' || b.status !== 'applied') return;
    // The second writer read V1: the API's base check answered head_moved, then it saved once on the first writer's version.
    expect(writesSince(mark).filter((x) => x.op === 'plan').map((x) => x.base_id)).toEqual([a.version.id]);
    expect(headOf(w)).toBe(b.version.id);
    const cv = (await findConfigVolume(w.projectId))!;
    expect(cv.head).toBe(b.version.id);
    expect(await readConfigFile(cv, 'agents/a.md')).toBe('Agent A, edited by a person.\n');
    expect(await readConfigFile(cv, 'agents/b.md')).toBe('Agent B, edited by an agent.\n');
    expect(a.version.author).toEqual({ kind: 'person', id: w.ownerId, label: 'Synthetic Owner' });
    expect(b.version.author).toEqual({ kind: 'agent', id: w.sessionId, label: 'worker' });
    expect([fake.messages.get(a.version.id), fake.messages.get(b.version.id)]).toEqual(['edit a', 'edit b']);
    expect([fake.onBehalfOf.get(a.version.id)?.kind, fake.onBehalfOf.get(b.version.id)?.kind]).toEqual(['person', 'agent']);
    const index = await db
      .select({ versionId: configVersionPaths.versionId, path: configVersionPaths.path, kind: configVersionPaths.authorKind, message: configVersionPaths.message })
      .from(configVersionPaths)
      .where(eq(configVersionPaths.projectId, w.projectId));
    expect(index.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { versionId: a.version.id, path: 'agents/a.md', kind: 'person', message: 'edit a' },
      { versionId: b.version.id, path: 'agents/b.md', kind: 'agent', message: 'edit b' },
    ]);
  });

  test('different files, the other write lands between plan and commit: Platinum answers head_moved, the change saves on the new head', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'agents/a.md': 'Agent A, from another replica.\n' });
    };
    const mark = fake.writes.length;
    const b = await apply(w, w.owner, change({ 'agents/b.md': 'Agent B, second.\n' }));
    expect(b.status).toBe('applied');
    const commits = writesSince(mark).filter((x) => x.op === 'commit');
    expect(commits.map((x) => [x.base_id, x.outcome])).toEqual([
      [V1, 'head_moved'],
      [other!, 'fast'],
    ]);
    expect(fileAtHead(w, 'agents/a.md')).toBe('Agent A, from another replica.\n');
    expect(new TextDecoder().decode(fileAtHead(w, 'agents/b.md') as Uint8Array)).toBe('Agent B, second.\n');
  });

  test('a retry validates again on the new head: a change whose import the other write removed answers 422', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({}, { removes: ['team/helper.yaml'] }));
    expect(a.status).toBe('applied');
    const mark = fake.writes.length;
    // Valid on V1 (team/helper.yaml is there); on the new head the import names nothing.
    const b = await apply(w, w.owner, change({ 'kortix.yaml': `imports: [team]\n${MANIFEST}` }));
    expect(b).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID' });
    expect(b.status === 'refused' ? b.issues?.[0]?.path : null).toBe('imports');
    expect(writesSince(mark)).toEqual([]);
  });

  test('the same file: the second answers 409 naming it; the head and the file are the first writer\'s', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({ 'agents/a.md': 'First.\n' }));
    if (a.status !== 'applied') throw new Error(JSON.stringify(a));
    const mark = fake.writes.length;
    const b = await apply(w, w.agent, change({ 'agents/a.md': 'Second.\n', 'agents/b.md': 'Untouched by the first.\n' }));
    expect(b).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['agents/a.md'] });
    savedNothing(mark);
    expect(headOf(w)).toBe(a.version.id);
    expect(new TextDecoder().decode(fileAtHead(w, 'agents/a.md') as Uint8Array)).toBe('First.\n');
    expect(fileAtHead(w, 'agents/b.md')).toBe('Agent B.\n');
  });
});

describe('one version per change', () => {
  test('a rename (one remove plus one write) is one version', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/c.md': 'Agent A.\n' }, { removes: ['agents/a.md'] }));
    expect(r.status).toBe('applied');
    expect(writesSince(mark).filter((x) => x.op === 'commit').length).toBe(1);
    expect([...fake.volumes.get(w.volumeId)!.get(headOf(w))!.keys()].sort()).toEqual(['agents/b.md', 'agents/c.md', 'kortix.yaml', 'skills/tool/SKILL.md', 'skills/tool/run.sh', 'team/helper.yaml']);
  });

  test('after a save: the compile record of the new version is stored and the notify ran once with its id', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change({ 'kortix.yaml': `${MANIFEST}env: {}\n` }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    const [row] = await db
      .select({ createdAt: configCompiled.createdAt })
      .from(configCompiled)
      .where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, r.version.id)));
    expect(row?.createdAt.toISOString()).toBe(NOW.toISOString());
    resetCompiledMemo();
    const reads = fake.calls.length;
    const read = await readCompiledConfig(w.projectId, { manifestPath: w.project.manifestPath ?? null, at: r.version.id });
    expect(read).toMatchObject({ status: 'compiled', versionId: r.version.id });
    expect(read?.status === 'compiled' ? read.manifest?.content : null).toBe(`${MANIFEST}env: {}\n`);
    expect(fake.calls.length).toBe(reads);
    expect(notify.mock.calls).toEqual([[w.projectId, r.version.id, 'config-change']]);
  });
});

describe('refusals save nothing', () => {
  test('an invalid kortix.yaml: 422 MANIFEST_INVALID with issues', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const syntax = await apply(w, w.owner, change({ 'kortix.yaml': 'default_agent: [\n' }));
    expect(syntax).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID', issue_count: 1 });
    expect(syntax.status === 'refused' ? syntax.issues?.[0] : null).toMatchObject({ path: '<yaml>', line: 2 });
    const schema = await apply(w, w.owner, change({ 'kortix.yaml': `${MANIFEST}bogus_key: 1\n` }));
    expect(schema).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID' });
    expect(schema.status === 'refused' ? schema.issues?.map((i) => i.path) : null).toEqual(['bogus_key']);
    savedNothing(mark);
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  test('a member without the section\'s permission: 403 naming the action', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.editor, change({ 'kortix.yaml': MANIFEST.replace('connectors: []', 'connectors: [side-conn]') + 'connectors:\n  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.connector.write' });
    expect(writesSince(mark)).toEqual([]);
    // The same member changes a prompt: no section moves, it lands.
    expect((await apply(w, w.editor, change({ 'agents/a.md': 'Edited.\n' }))).status).toBe('applied');
  });

  test('a change after which an agent newly holds project.config.automerge needs a writer who holds it: 403 naming it', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const grant = change({ 'kortix.yaml': MANIFEST.replace('project.file.write]', 'project.file.write, project.config.automerge]') });
    expect(await apply(w, w.editor, grant)).toMatchObject({ status: 'refused', http_status: 403, action: 'project.config.automerge' });
    expect(writesSince(mark)).toEqual([]);
    expect((await apply(w, w.owner, grant)).status).toBe('applied');
  });

  test('a governed agent adds a grant it does not hold: 403 agent_grant_escalation', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'kortix.yaml': MANIFEST.replace('secrets: []', 'secrets: [OTHER_KEY]') }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
  });

  test('a secret in an added line: refused for an agent session; a person with allowSecrets saves it', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const secret = change({ 'agents/a.md': `Agent A.\ntoken: ${FAKE_GITHUB_TOKEN}\n` });
    const r = await apply(w, w.agent, secret);
    expect(r).toMatchObject({ status: 'refused', http_status: 422, code: 'config_secret_detected', findings_total: 1 });
    expect(r.status === 'refused' ? r.findings : null).toEqual([{ file: 'agents/a.md', line: 2, rule: 'github_token', label: 'GitHub token' }]);
    expect(JSON.stringify(r)).not.toContain(FAKE_GITHUB_TOKEN);
    const override = await apply(w, w.agent, { ...secret, allowSecrets: true });
    expect(override).toMatchObject({ status: 'refused', http_status: 403, code: 'config_secret_override_refused' });
    // A person without the flag, and a person with it but no full identity (no authType), are refused too.
    expect(await apply(w, w.owner, secret, 'supabase')).toMatchObject({ code: 'config_secret_detected' });
    expect(await apply(w, w.owner, { ...secret, allowSecrets: true })).toMatchObject({ code: 'config_secret_override_refused' });
    expect(writesSince(mark)).toEqual([]);
    expect((await apply(w, w.owner, { ...secret, allowSecrets: true }, 'supabase')).status).toBe('applied');
  });

  test('a Platinum without the base_id echo, or without the removes count: fails closed, the plan cancelled', async () => {
    const w = await workspace();
    let mark = fake.writes.length;
    fake.legacy.noBaseEcho = true;
    await expect(apply(w, w.owner, change({ 'agents/a.md': 'Never saved.\n' }))).rejects.toBeInstanceOf(ConfigBaseUnsupportedError);
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'cancel']);
    fake.legacy.noBaseEcho = false;
    fake.legacy.noRemovesCount = true;
    mark = fake.writes.length;
    await expect(apply(w, w.owner, change({ 'agents/c.md': 'Agent A.\n' }, { removes: ['agents/a.md'] }))).rejects.toBeInstanceOf(ConfigRemovesUnsupportedError);
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'cancel']);
    expect(headOf(w)).toBe(V1);
  });

  test('three head_moved in a row with no file conflict: 503 config_busy', async () => {
    const w = await workspace();
    let n = 0;
    fake.beforeCommit = (volumeId) => void fake.land(volumeId, { [`notes/other-${++n}.md`]: 'Another writer.\n' });
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Never saved.\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 503, code: 'config_busy', retryable: true });
    expect(writesSince(mark).filter((x) => x.op === 'commit').map((x) => x.outcome)).toEqual(['head_moved', 'head_moved', 'head_moved']);
    expect(fileAtHead(w, 'agents/a.md')).toBe('Agent A.\n');
  });

  test('a bad path, a remove of a missing file, an unknown or malformed base: 400', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.owner, change({ '../escape.md': 'x' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['../escape.md'] });
    expect(await apply(w, w.owner, change({}, { removes: ['agents/none.md'] }))).toMatchObject({ http_status: 400, code: 'config_path_not_found', paths: ['agents/none.md'] });
    const unknown = `vc_${'7'.padStart(26, '0')}`;
    expect(await apply(w, w.owner, change({ 'agents/a.md': 'x' }, { base: unknown }))).toMatchObject({ http_status: 400, code: 'config_base_unknown', base: unknown });
    expect(await apply(w, w.owner, change({ 'agents/a.md': 'x' }, { base: 'main' }))).toMatchObject({ http_status: 400, code: 'config_base_invalid' });
    expect(writesSince(mark)).toEqual([]);
  });
});

describe('checks run on what lands', () => {
  test('another write between base and the landing head makes the change newly grant automerge: the retry answers the 403 a direct save at that head answers', async () => {
    const w = await workspace();
    const power = 'agents:\n  helper:\n    tools: "*"\n    kortix_permissions: [project.config.automerge]\n';
    let other: string | null = null;
    // The other write imports prompts/: on the new head, the change's file joins the manifest.
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'kortix.yaml': `imports: [prompts]\n${MANIFEST}` });
    };
    const mark = fake.writes.length;
    const viaRetry = await apply(w, w.editor, change({ 'prompts/power.yaml': power }));
    fake.beforeCommit = null;
    const direct = await apply(w, w.editor, change({ 'prompts/power.yaml': power }, { base: other! }));
    expect(direct).toMatchObject({ status: 'refused', http_status: 403, action: 'project.config.automerge' });
    expect(viaRetry).toEqual(direct);
    expect(commitOutcomes(mark)).toEqual(['head_moved']);
    expect(headOf(w)).toBe(other!);
  });
});

describe('write rights per path', () => {
  test('a member with file write but no agent write: 403 on an agent file and on a skill removal, as the agent and skills routes answer; its skill edit lands', async () => {
    const w = await workspace();
    const denied = await authorize(w.filer, 'project.agent.write', { type: 'project', id: w.projectId });
    expect(denied.allowed).toBe(false);
    const mark = fake.writes.length;
    expect(await apply(w, w.filer, change({ 'agents/a.md': 'Edited.\n' }))).toMatchObject({ status: 'refused', http_status: 403, code: denied.reason, action: 'project.agent.write' });
    expect(await apply(w, w.filer, change({}, { removes: ['skills/tool/run.sh'] }))).toMatchObject({ status: 'refused', http_status: 403, code: denied.reason, action: 'project.agent.write' });
    expect(writesSince(mark)).toEqual([]);
    expect((await apply(w, w.filer, change({ 'skills/tool/SKILL.md': 'Tool, edited.\n' }))).status).toBe('applied');
  });

  test('kortix.yaml takes only its section actions: an agent writer without file write edits the agents section; a connectors section answers 403 naming project.connector.write', async () => {
    const w = await workspace();
    expect((await authorize(w.agentWriter, 'project.file.write', { type: 'project', id: w.projectId })).allowed).toBe(false);
    expect((await authorize(w.agentWriter, 'project.agent.write', { type: 'project', id: w.projectId })).allowed).toBe(true);
    const edited = MANIFEST.replace('    connectors: []', '    description: Synthetic worker\n    connectors: []');
    const r = await apply(w, w.agentWriter, change({ 'kortix.yaml': edited }, { message: 'describe worker' }));
    expect(r).toMatchObject({ status: 'applied' });
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    const mark = fake.writes.length;
    const denied = await apply(w, w.agentWriter, change({ 'kortix.yaml': `${edited}connectors: []\n` }, { base: r.version.id }));
    expect(denied).toMatchObject({ status: 'refused', http_status: 403, action: 'project.connector.write' });
    expect(writesSince(mark)).toEqual([]);
  });

  test('a path that is no config path, or workspace content: 400 config_path_invalid naming it', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.owner, change({ 'notes/todo.md': 'Not config.\n' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['notes/todo.md'] });
    expect(await apply(w, w.owner, change({ 'memory/today.md': 'Content.\n', 'agents/a.md': 'Fine.\n' }))).toMatchObject({
      http_status: 400,
      code: 'config_path_invalid',
      paths: ['memory/today.md'],
    });
    expect(writesSince(mark)).toEqual([]);
  });
});

describe('file mode', () => {
  test('a 0o755 skill script rewritten stays 0o755; a new file is 0o644', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n', 'skills/tool/new.sh': '#!/bin/sh\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/run.sh')).toBe(0o755);
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/new.sh')).toBe(0o644);
  });

  test('a listing that names no mode: the mode comes from the stat at base (0o100755), and the 0o755 bit is kept', async () => {
    const w = await workspace();
    fake.listsNoMode = true;
    const mark = fake.reads.length;
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(fake.reads.slice(mark).filter((x) => x.route === 'stat')).toEqual([{ route: 'stat', path: '/skills/tool/run.sh', at: V1 }]);
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/run.sh')).toBe(0o755);
  });

  test('another write changes only the mode of a path the change writes: 409 naming it', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'skills/tool/run.sh': RUN_SH }, [], { 'skills/tool/run.sh': 0o644 });
    };
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['skills/tool/run.sh'] });
    expect(commitOutcomes(mark)).toEqual(['head_moved']);
    expect(headOf(w)).toBe(other!);
  });
});

describe('secret override parity', () => {
  test('a person with full identity, allowSecrets, but a session principal: 403 config_secret_override_refused', async () => {
    const w = await workspace();
    const secret = change({ 'agents/a.md': `Agent A.\ntoken: ${FAKE_GITHUB_TOKEN}\n` }, { allowSecrets: true });
    const mark = fake.writes.length;
    const r = await applyConfigChange(w.owner, w.project, secret, { now: NOW, authType: 'supabase', sessionPrincipal: true });
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'config_secret_override_refused' });
    expect(writesSince(mark)).toEqual([]);
  });

  test('the type requires sessionPrincipal whenever authType is passed (checked by the typecheck)', () => {
    const options = (o: Parameters<typeof applyConfigChange>[3]) => o;
    // @ts-expect-error authType without sessionPrincipal: a caller cannot forget it.
    expect(options({ authType: 'supabase' })).toEqual({ authType: 'supabase' });
    expect(options({ authType: 'supabase', sessionPrincipal: false })).toEqual({ authType: 'supabase', sessionPrincipal: false });
    expect(options({ now: NOW })).toEqual({ now: NOW });
  });
});

describe('an unknown commit outcome', () => {
  // `storage_unavailable`, not Platinum's `unavailable`: the transport replays that one itself (a call Platinum never ran).
  test('a 503 on commit while another write lands the same bytes and another file: the repeated commit answers head_moved; nothing is recorded under the other version', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'agents/a.md': 'Edited.\n', 'agents/b.md': 'Other writer.\n' });
    };
    fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['agents/a.md'] });
    expect(commitOutcomes(mark)).toEqual(['fault_503', 'head_moved']);
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'commit', 'commit']);
    expect(await compiledVersions(w)).toEqual([]);
    expect(await pathRows(w, other!)).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  test('the first commit landed and its answer was lost: the repeated call answers that commit; afterSave runs once, for it', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.failCommit(503, 'storage_unavailable', {
      land: true,
      after: (volumeId) => {
        other = fake.land(volumeId, { 'agents/b.md': 'Other writer.\n' });
      },
    });
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }, { message: 'edit a' }));
    const landed = versionIds(w)[1]!;
    expect(versionIds(w)).toEqual([V1, landed, other!]);
    expect(r).toMatchObject({ status: 'applied', version: { id: landed } });
    expect(commitOutcomes(mark)).toEqual(['fast', 'repeat']);
    // Never cancelled and planned again: the cancel would answer 409 (the upload committed) and a new plan head_moved.
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'commit', 'commit']);
    expect(notify.mock.calls).toEqual([[w.projectId, landed, 'config-change']]);
    expect(await compiledVersions(w)).toEqual([landed]);
    expect(await pathRows(w, landed)).toEqual([{ path: 'agents/a.md', kind: 'person', label: 'Synthetic Owner', message: 'edit a' }]);
    expect(await pathRows(w, other!)).toEqual([]);
  });

  test('every repeated commit call answers 503: throws config_save_unknown after three calls; no afterSave', async () => {
    const w = await workspace();
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    await expect(apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }))).rejects.toMatchObject({ status: 503, code: 'config_save_unknown' });
    expect(commitOutcomes(mark)).toEqual(['fault_503', 'fault_503', 'fault_503']);
    // 0.5 s before the second call, 1 s before the third.
    expect(sleeps).toEqual([500, 1000]);
    expect(writesSince(mark).filter((x) => x.op === 'plan').length).toBe(1);
    expect(await compiledVersions(w)).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('a merge pending on the volume', () => {
  test('head_moved with merge_pending: wait 250 ms doubling until the head moves (after 1 s), without spending a save; applied on attempt 2', async () => {
    const w = await workspace();
    fake.mergePending = true;
    let merged: string | null = null;
    onSleep = (total) => {
      if (total >= 1000 && !merged) {
        merged = fake.land(w.volumeId, { 'agents/b.md': 'Merged.\n' });
        fake.mergePending = false;
      }
    };
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }));
    expect(r).toMatchObject({ status: 'applied' });
    expect(sleeps).toEqual([250, 500, 1000]);
    expect(writesSince(mark).filter((x) => x.op === 'plan').map((x) => x.base_id)).toEqual([V1, merged!]);
    expect(versionIds(w).slice(-2)[0]).toBe(merged!);
    expect(fileAtHead(w, 'agents/b.md')).toBe('Merged.\n');
  });

  test('a merge that never lands: the waits total 5 s, then the next attempt meets merge_pending and answers 503 config_busy, retryable', async () => {
    const w = await workspace();
    fake.mergePending = true;
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 503, code: 'config_busy', retryable: true });
    expect(sleeps).toEqual([250, 500, 1000, 2000, 1250]);
    expect(writesSince(mark).filter((x) => x.op === 'plan').length).toBe(2);
    expect(versionIds(w)).toEqual([V1]);
  });
});

describe('guard paths (a restore\'s paths that already match)', () => {
  test('another write moves a guard path between plan and commit: 409 config_conflict naming it, nothing saved', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'agents/b.md': 'Agent B, moved by another write.\n' });
    };
    const mark = fake.writes.length;
    const r = await applyConfigChange(w.owner, w.project, change({ 'agents/a.md': 'Agent A, restored.\n' }), { now: NOW, guardPaths: ['agents/b.md'] });
    expect(r).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['agents/b.md'] });
    // The one commit Platinum refused with head_moved; no retry was sent.
    expect(commitOutcomes(mark)).toEqual(['head_moved']);
    expect(headOf(w)).toBe(other!);
    expect(fileAtHead(w, 'agents/a.md')).toBe('Agent A.\n');
  });

  test('another write moves a path that is no guard: the retry saves on the new head', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'team/helper.yaml': HELPER.replace('helper', 'helper2') });
    };
    const r = await applyConfigChange(w.owner, w.project, change({ 'agents/a.md': 'Agent A, restored.\n' }), { now: NOW, guardPaths: ['agents/b.md'] });
    expect(r).toMatchObject({ status: 'applied', noop: false });
    expect(new TextDecoder().decode(fileAtHead(w, 'agents/a.md') as Uint8Array)).toBe('Agent A, restored.\n');
  });
});

describe('noop in the outcome', () => {
  test('a change that saves a version: noop false; the same change again, which Platinum answers noop: noop true with the head', async () => {
    const w = await workspace();
    fake.noopWhenUnchanged = true;
    const first = await apply(w, w.owner, change({ 'agents/a.md': 'Agent A, twice.\n' }));
    if (first.status !== 'applied') throw new Error(JSON.stringify(first));
    expect(first.noop).toBe(false);
    const again = await apply(w, w.owner, change({ 'agents/a.md': 'Agent A, twice.\n' }, { base: first.version.id }));
    expect(again).toMatchObject({ status: 'applied', noop: true, version: { id: first.version.id } });
  });
});

describe('after the save', () => {
  test('a change Platinum answers noop: applied with the head; no compile record, no path rows, no notify', async () => {
    const w = await workspace();
    fake.noopWhenUnchanged = true;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Agent A.\n' }));
    expect(r).toMatchObject({ status: 'applied', version: { id: V1 } });
    expect(versionIds(w)).toEqual([V1]);
    expect(await compiledVersions(w)).toEqual([]);
    expect(await pathRows(w, V1)).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  test('a failed path-index write is filled by the next write\'s reconcile', async () => {
    const w = await workspace();
    const one = await apply(w, w.owner, change({ 'agents/a.md': 'One.\n' }, { message: 'one' }));
    if (one.status !== 'applied') throw new Error(JSON.stringify(one));
    const record = spyOn(pathIndex, 'recordVersionPaths').mockRejectedValueOnce(new Error('synthetic outage'));
    try {
      const two = await apply(w, w.owner, change({ 'agents/b.md': 'Two.\n' }, { base: one.version.id, message: 'two' }));
      if (two.status !== 'applied') throw new Error(JSON.stringify(two));
      expect(await pathRows(w, two.version.id)).toEqual([]);
      const three = await apply(w, w.owner, change({ 'agents/a.md': 'Three.\n' }, { base: two.version.id, message: 'three' }));
      expect(three.status).toBe('applied');
      expect(await pathRows(w, two.version.id)).toEqual([{ path: 'agents/b.md', kind: 'person', label: 'Synthetic Owner', message: 'two' }]);
    } finally {
      record.mockRestore();
    }
  });

  test('a reconcile fills the version before the writer records it (Platinum names no author): the writer\'s row replaces the author and the message', async () => {
    const w = await workspace();
    const one = await apply(w, w.owner, change({ 'agents/a.md': 'One.\n' }, { message: 'one' }));
    if (one.status !== 'applied') throw new Error(JSON.stringify(one));
    fake.dropAttribution = true;
    const held = fake.holdCommitAnswer();
    const saving = apply(w, w.owner, change({ 'agents/b.md': 'Two.\n' }, { base: one.version.id, message: 'two' }));
    const landed = await held.landed;
    await reconcileConfigHead((await findConfigVolume(w.projectId))!);
    expect(await pathRows(w, landed)).toEqual([{ path: 'agents/b.md', kind: 'system', label: 'Kortix', message: '' }]);
    held.release();
    expect(await saving).toMatchObject({ status: 'applied', version: { id: landed } });
    expect(await pathRows(w, landed)).toEqual([{ path: 'agents/b.md', kind: 'person', label: 'Synthetic Owner', message: 'two' }]);
  });

  test('a head that has path rows: the reconcile lists no versions, even when an older version has a later row time', async () => {
    const w = await workspace();
    const one = await apply(w, w.owner, change({ 'agents/a.md': 'One.\n' }, { message: 'one' }));
    if (one.status !== 'applied') throw new Error(JSON.stringify(one));
    // Another writer: its version time is Platinum's (2026-01-01), older than the API time of `one`'s rows.
    const other = fake.land(w.volumeId, { 'agents/b.md': 'Other.\n' });
    const cv = (await findConfigVolume(w.projectId))!;
    await reconcileConfigHead(cv);
    expect((await pathRows(w, other)).map((r) => r.path)).toEqual(['agents/b.md']);
    const listings = spyOn(volumesApi, 'listVolumeCommits');
    try {
      await reconcileConfigHead(cv);
      expect(listings).not.toHaveBeenCalled();
    } finally {
      listings.mockRestore();
    }
  });

  test('30 versions with no path rows: each reconcile pages back to the newest indexed version and fills the oldest 10 first; three fill all 30', async () => {
    const w = await workspace();
    const one = await apply(w, w.owner, change({ 'agents/a.md': 'One.\n' }, { message: 'one' }));
    if (one.status !== 'applied') throw new Error(JSON.stringify(one));
    const landed = Array.from({ length: 30 }, (_, i) => fake.land(w.volumeId, { 'agents/b.md': `Version ${i + 1}.\n` }));
    const cv = (await findConfigVolume(w.projectId))!;
    const indexed = async () => {
      const rows = await db.selectDistinct({ versionId: configVersionPaths.versionId }).from(configVersionPaths).where(eq(configVersionPaths.projectId, w.projectId));
      const ids = new Set(rows.map((r) => r.versionId));
      return landed.filter((id) => ids.has(id));
    };
    await reconcileConfigHead(cv);
    expect(await indexed()).toEqual(landed.slice(0, 10));
    await reconcileConfigHead(cv);
    await reconcileConfigHead(cv);
    expect(await indexed()).toEqual(landed);
  });
});

/** Synthetic, assembled at runtime: an Anthropic-shaped key no scanner flags in this file. */
const FAKE_PROVIDER_KEY = ['sk', 'ant', `api03-${'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'.repeat(2)}`].join('-');

describe('removing the agents map', () => {
  test('a governed agent with project.agent.write removes the whole map (an empty kortix.yaml): 403 agent_grant_escalation, nothing saved', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'kortix.yaml': '' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  test('a governed agent keeps the map but drops its own agent (default-deny for it) and adds one it may grant: applied', async () => {
    const w = await workspace();
    const other = ['default_agent: other', 'agents:', '  other:', '    tools: "*"', '    kortix_permissions: [project.agent.write]', '    connectors: []', '    secrets: []', ''].join('\n');
    const r = await apply(w, w.agent, change({ 'kortix.yaml': other }));
    expect(r).toMatchObject({ status: 'applied' });
  });

  test('a person removes the whole map: applied', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change({ 'kortix.yaml': '' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(headOf(w)).toBe(r.version.id);
  });
});

describe('control characters in a change path', () => {
  test('a newline that would forge a patch header, with a provider key in kortix.yaml: 400 config_path_invalid, nothing saved', async () => {
    const w = await workspace();
    const forged = 'agents/x.md\n+++ b/x\n@@ -0,9999 +0,9999 @@';
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ [forged]: 'hello\n', 'kortix.yaml': `${MANIFEST}# key: ${FAKE_PROVIDER_KEY}\n` }));
    expect(r).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: [forged] });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  for (const [name, char] of [['U+0001', '\x01'], ['DEL U+007F', '\x7f'], ['C1 U+0085', '\x85']] as const) {
    test(`a path with ${name}: 400 config_path_invalid, in a file and in a remove, nothing saved`, async () => {
      const w = await workspace();
      const path = `agents/a${char}.md`;
      const mark = fake.writes.length;
      expect(await apply(w, w.owner, change({ [path]: 'x\n' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: [path] });
      expect(await apply(w, w.owner, change({}, { removes: [path] }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: [path] });
      expect(writesSince(mark)).toEqual([]);
    });
  }

  test('a legal path with a space and a quote, then a provider key in a second file: 422 config_secret_detected naming that file', async () => {
    const w = await workspace();
    const r = await apply(w, w.agent, change({ 'agents/my "quoted" agent.md': 'hello\n', 'kortix.yaml': `${MANIFEST}# key: ${FAKE_PROVIDER_KEY}\n` }));
    expect(r).toMatchObject({ status: 'refused', http_status: 422, code: 'config_secret_detected', findings_total: 1 });
    expect(r.status === 'refused' ? r.findings : null).toEqual([{ file: 'kortix.yaml', line: 8, rule: 'anthropic_api_key', label: 'Anthropic API key' }]);
  });
});

describe('the size of a change', () => {
  test('501 paths: 400 config_change_too_large before any storage call', async () => {
    const w = await workspace();
    const calls = fake.calls.length;
    const files = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`agents/n-${i}.md`, 'x\n']));
    const r = await apply(w, w.owner, change(files, { removes: ['agents/a.md'] }));
    expect(r).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(fake.calls.length).toBe(calls);
  });

  test('one byte over 25 MiB of files in all: 400 config_change_too_large before any storage call', async () => {
    const w = await workspace();
    const calls = fake.calls.length;
    const full = 'a'.repeat(5 * 1024 * 1024);
    const files = Object.fromEntries([...Array.from({ length: 5 }, (_, i) => [`agents/big-${i}.md`, full]), ['agents/one.md', 'b']]);
    const r = await apply(w, w.owner, change(files));
    expect(r).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(fake.calls.length).toBe(calls);
  });
});

describe('a file that leaves the import set', () => {
  /** The owner imports `files`, written with `extra`: answers the version. */
  async function importing(w: W, imports: string[], extra: Record<string, string> = {}) {
    const r = await apply(w, w.owner, change({ 'kortix.yaml': `imports: [${imports.join(', ')}]\n${MANIFEST}`, ...extra }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    return r.version.id;
  }

  test('dropped from imports and edited, by a writer without project.file.write: 403 naming project.file.write', async () => {
    const w = await workspace();
    expect((await authorize(w.agentWriter, 'project.settings.write', { type: 'project', id: w.projectId })).allowed).toBe(true);
    const base = await importing(w, ['team/helper.yaml']);
    const mark = fake.writes.length;
    const r = await apply(w, w.agentWriter, change({ 'kortix.yaml': MANIFEST, 'team/helper.yaml': `${HELPER}    description: Edited after it left\n` }, { base }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.file.write' });
    expect(writesSince(mark)).toEqual([]);
  });

  test('a file that stays imported, edited by the same writer: applied', async () => {
    const w = await workspace();
    const base = await importing(w, ['team/helper.yaml']);
    const r = await apply(w, w.agentWriter, change({ 'team/helper.yaml': `${HELPER}    description: Still imported\n` }, { base }));
    expect(r).toMatchObject({ status: 'applied' });
  });

  test('a nested import dropped by an edit of the importing file, plus an edit of the dropped file: 403 naming project.file.write', async () => {
    const w = await workspace();
    const nested = 'agents:\n  nested:\n    tools: "*"\n';
    const base = await importing(w, ['team/helper.yaml'], { 'team/helper.yaml': `imports: [team/nested.yaml]\n${HELPER}`, 'team/nested.yaml': nested });
    const mark = fake.writes.length;
    const r = await apply(w, w.agentWriter, change({ 'team/helper.yaml': HELPER, 'team/nested.yaml': `${nested}    description: Edited after it left\n` }, { base }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.file.write' });
    expect(writesSince(mark)).toEqual([]);
  });
});

describe('a file the change adds to the import set takes its path right', () => {
  /** The change: kortix.yaml imports `path`, and `path` holds a config-shaped body that adds no section. */
  const importing = (path: string, base?: string) =>
    change({ 'kortix.yaml': `imports: ['${path}']\n${MANIFEST}`, [path]: 'imports: []\n' }, base ? { base } : {});
  const onProject = (w: W) => ({ type: 'project' as const, id: w.projectId });

  test('an existing .github/workflows file, by a writer with project.settings.write but not project.file.write: 403 naming project.file.write, nothing saved; without the import: the same 403', async () => {
    const w = await workspace();
    expect((await authorize(w.agentWriter, 'project.settings.write', onProject(w))).allowed).toBe(true);
    const denied = await authorize(w.agentWriter, 'project.file.write', onProject(w));
    expect(denied.allowed).toBe(false);
    // The volume holds the file and does not import it (another writer put it there).
    const base = fake.land(w.volumeId, { '.github/workflows/x.yml': 'on: push\n' });
    const mark = fake.writes.length;
    const refusal = { status: 'refused', http_status: 403, code: denied.reason, action: 'project.file.write' };
    expect(await apply(w, w.agentWriter, importing('.github/workflows/x.yml', base))).toMatchObject(refusal);
    expect(await apply(w, w.agentWriter, change({ '.github/workflows/x.yml': 'imports: []\n' }, { base }))).toMatchObject(refusal);
    savedNothing(mark);
    expect(headOf(w)).toBe(base);
  });

  test('a new .github/workflows file, by the same writer: 403 naming project.file.write, nothing saved; without the import: 400 config_path_invalid', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.agentWriter, importing('.github/workflows/new.yml'))).toMatchObject({ status: 'refused', http_status: 403, action: 'project.file.write' });
    expect(await apply(w, w.agentWriter, change({ '.github/workflows/new.yml': 'imports: []\n' }))).toMatchObject({
      status: 'refused',
      http_status: 400,
      code: 'config_path_invalid',
      paths: ['.github/workflows/new.yml'],
    });
    savedNothing(mark);
    expect(headOf(w)).toBe(V1);
  });

  test('the same change by a writer who also holds project.file.write: applied', async () => {
    const w = await workspace();
    const r = await apply(w, w.editor, importing('.github/workflows/new.yml'));
    expect(r).toMatchObject({ status: 'applied' });
    expect(await readConfigFile((await findConfigVolume(w.projectId))!, '.github/workflows/new.yml')).toBe('imports: []\n');
  });

  test('a new file under agents/ that the change imports asks project.agent.write: a filer without it: 403 naming it, nothing saved', async () => {
    const w = await workspace();
    const denied = await authorize(w.filer, 'project.agent.write', onProject(w));
    expect(denied.allowed).toBe(false);
    const mark = fake.writes.length;
    expect(await apply(w, w.filer, importing('agents/team.yaml'))).toMatchObject({ status: 'refused', http_status: 403, code: denied.reason, action: 'project.agent.write' });
    savedNothing(mark);
    expect(headOf(w)).toBe(V1);
  });
});

describe('file mode, every execute bit', () => {
  test('a listing mode of 0o100755 is saved as 0o755', async () => {
    const w = await workspace();
    fake.modesAt.set(V1, new Map([['skills/tool/run.sh', 0o100755]]));
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/run.sh')).toBe(0o755);
  });

  test('a stat mode of 0o775 (the listing names none) is saved as 0o755', async () => {
    const w = await workspace();
    fake.modesAt.set(V1, new Map([['skills/tool/run.sh', 0o775]]));
    fake.listsNoMode = true;
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/run.sh')).toBe(0o755);
  });

  test('a mode of 0o600 is saved as 0o644', async () => {
    const w = await workspace();
    fake.modesAt.set(V1, new Map([['skills/tool/SKILL.md', 0o600]]));
    const r = await apply(w, w.owner, change({ 'skills/tool/SKILL.md': 'Tool, edited.\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/SKILL.md')).toBe(0o644);
  });

  test('listings without modes; another write sets 0o755 on a file the change writes, same bytes: 409 config_conflict naming it', async () => {
    const w = await workspace();
    fake.listsNoMode = true;
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'skills/tool/SKILL.md': 'Tool.\n' }, [], { 'skills/tool/SKILL.md': 0o755 });
    };
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'skills/tool/SKILL.md': 'Tool, edited.\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['skills/tool/SKILL.md'] });
    expect(commitOutcomes(mark)).toEqual(['head_moved']);
    expect(headOf(w)).toBe(other!);
  });
});

/** A manifest with the worker, `wide` (a grant the governed agent does not hold) and `narrow` (one it holds), and `defaultLine` on top. */
const roster = (defaultLine: string | null) =>
  [
    ...(defaultLine ? [defaultLine] : []),
    'agents:',
    '  worker:',
    '    tools: "*"',
    '    kortix_permissions: [project.agent.write, project.file.write]',
    '    connectors: []',
    '    secrets: []',
    '  wide:',
    '    tools: "*"',
    '    kortix_permissions: [project.agent.write, project.file.write, project.skill.write]',
    '    connectors: []',
    '    secrets: []',
    '  narrow:',
    '    tools: "*"',
    '    kortix_permissions: [project.agent.write]',
    '    connectors: []',
    '    secrets: []',
    '',
  ].join('\n');

/** The owner saves `files` on V1: answers the new version. */
async function ownerSaves(w: W, files: Record<string, string>) {
  const r = await apply(w, w.owner, change(files));
  if (r.status !== 'applied') throw new Error(JSON.stringify(r));
  return r.version.id;
}

describe('default_agent under the grant ceiling', () => {
  test('a governed agent removes default_agent while agents remain (the default session then runs unrestricted): 403 agent_grant_escalation, nothing saved; a person: applied', async () => {
    const w = await workspace();
    const base = await ownerSaves(w, { 'kortix.yaml': roster('default_agent: worker') });
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'kortix.yaml': roster(null) }, { base }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(r.status === 'refused' ? r.error : '').toContain('default_agent');
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(base);
    expect(await apply(w, w.owner, change({ 'kortix.yaml': roster(null) }, { base }))).toMatchObject({ status: 'applied' });
  });

  test('a governed agent points default_agent at an agent with a grant it does not hold: 403, nothing saved; at one whose grant it holds: applied', async () => {
    const w = await workspace();
    const base = await ownerSaves(w, { 'kortix.yaml': roster('default_agent: worker') });
    const mark = fake.writes.length;
    const wide = await apply(w, w.agent, change({ 'kortix.yaml': roster('default_agent: wide') }, { base }));
    expect(wide).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation', action: 'project.skill.write' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(base);
    expect(await apply(w, w.agent, change({ 'kortix.yaml': roster('default_agent: narrow') }, { base }))).toMatchObject({ status: 'applied' });
  });

  test('a person points default_agent at the wider agent, then removes it: both applied', async () => {
    const w = await workspace();
    const base = await ownerSaves(w, { 'kortix.yaml': roster('default_agent: worker') });
    const wide = await apply(w, w.owner, change({ 'kortix.yaml': roster('default_agent: wide') }, { base }));
    if (wide.status !== 'applied') throw new Error(JSON.stringify(wide));
    expect(await apply(w, w.owner, change({ 'kortix.yaml': roster(null) }, { base: wide.version.id }))).toMatchObject({ status: 'applied' });
  });
});

describe('the governance rule reads governed before, ungoverned after', () => {
  test('the refusal names the rule: action project.agent.write, a message about the agents map', async () => {
    const w = await workspace();
    const r = await apply(w, w.agent, change({ 'kortix.yaml': '' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation', action: 'project.agent.write' });
    expect(r.status === 'refused' ? r.error : '').toContain('cannot leave the workspace with no agent in its agents map');
  });

  test('a governed agent disables every agent (no default_agent, no other widening): applied', async () => {
    const w = await workspace();
    const base = await ownerSaves(w, { 'kortix.yaml': MANIFEST.replace('default_agent: worker\n', '') });
    const disabled = MANIFEST.replace('default_agent: worker\n', '').replace('    tools: "*"', '    enabled: false\n    tools: "*"');
    const r = await apply(w, w.agent, change({ 'kortix.yaml': disabled }, { base }));
    expect(r).toMatchObject({ status: 'applied' });
  });

  test('a governed agent\'s change that breaks kortix.yaml (an agent block that does not read): 422 MANIFEST_INVALID, nothing saved', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'kortix.yaml': 'default_agent: worker\nagents:\n  worker: 5\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  test('a base with an unresolved import (governed: it does not compile): a governed agent saves a manifest with no agents: 403, nothing saved; a person: applied', async () => {
    const w = await workspace();
    const base = fake.land(w.volumeId, { 'kortix.yaml': 'imports: [team/agents.yaml]\n' });
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'team/agents.yaml': 'agents: {}\n' }, { base }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(base);
    expect(await apply(w, w.owner, change({ 'team/agents.yaml': 'agents: {}\n' }, { base }))).toMatchObject({ status: 'applied' });
  });
});

describe('paths and imports git would read as a pathspec', () => {
  test('a change path with a segment that starts with ":", or a leading "-": 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await workspace();
    const calls = fake.calls.length;
    const r = await apply(w, w.owner, change({ 'kortix.yaml': `imports: [':(top)memory']\n${MANIFEST}`, ':(top)memory/x.yaml': HELPER }));
    expect(r).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: [':(top)memory/x.yaml'] });
    expect(await apply(w, w.owner, change({}, { removes: ['-agents.md'] }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['-agents.md'] });
    expect(fake.calls.length).toBe(calls);
  });
});

describe('the message of a change', () => {
  test('4096 bytes: applied; 4097: 400 config_change_too_large naming the bound, before any storage call', async () => {
    const w = await workspace();
    const calls = fake.calls.length;
    const over = await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }, { message: 'm'.repeat(4097) }));
    expect(over).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(over.status === 'refused' ? over.error : '').toContain('4096');
    expect(fake.calls.length).toBe(calls);
    expect(await apply(w, w.owner, change({ 'agents/a.md': 'Edited.\n' }, { message: 'm'.repeat(4096) }))).toMatchObject({ status: 'applied' });
  });
});

describe('a change that removes kortix.yaml', () => {
  test('asks the section actions, not the path right: an agent writer without file write removes it; a filer without agent write: 403 naming project.agent.write', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.filer, change({}, { removes: ['kortix.yaml'] }))).toMatchObject({ status: 'refused', http_status: 403, action: 'project.agent.write' });
    expect(writesSince(mark)).toEqual([]);
    expect(await apply(w, w.agentWriter, change({}, { removes: ['kortix.yaml'] }))).toMatchObject({ status: 'applied' });
  });
});

describe('file mode, the file type bits of a listing', () => {
  test('the base lists 0o100755, another write lists the same file 0o755 with the same bytes: no mode change, the retry saves it 0o755', async () => {
    const w = await workspace();
    fake.modesAt.set(V1, new Map([['skills/tool/run.sh', 0o100755]]));
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'skills/tool/run.sh': RUN_SH, 'notes/other.md': 'Another writer.\n' }, [], { 'skills/tool/run.sh': 0o755 });
    };
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'skills/tool/run.sh': '#!/bin/sh\necho two\n' }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    expect(commitOutcomes(mark)).toEqual(['head_moved', 'fast']);
    expect(fake.modesAt.get(r.version.id)?.get('skills/tool/run.sh')).toBe(0o755);
  });
});

describe('My Kortix under the grant ceiling', () => {
  const ON = `builtin_agents:\n  my_kortix: true\n${MANIFEST}`;

  // My Kortix's platform grant holds every action: the grant ceiling refuses a governed agent that turns it on. The automerge
  // rule asks nothing for it: the person who starts a My Kortix session caps it (agents/automerge-grant.ts).
  test('a governed agent with project.agent.write turns builtin_agents.my_kortix on: 403 agent_grant_escalation, nothing saved; a person: applied; the agent turns it off: applied', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.agent, change({ 'kortix.yaml': ON }))).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
    const on = await ownerSaves(w, { 'kortix.yaml': ON });
    expect(await apply(w, w.agent, change({ 'kortix.yaml': MANIFEST }, { base: on }))).toMatchObject({ status: 'applied' });
  });

  test('a governed agent that also holds project.config.automerge, but not every grant, turns it on: 403 agent_grant_escalation, nothing saved', async () => {
    const w = await workspace();
    for (const action of ['project.agent.write', 'project.config.automerge']) {
      expect((await authorize(w.automerger, action, { type: 'project', id: w.projectId })).allowed).toBe(true);
    }
    const mark = fake.writes.length;
    expect(await apply(w, w.automerger, change({ 'kortix.yaml': ON }))).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  test('a person whose role lacks project.config.automerge turns it on: applied', async () => {
    const w = await workspace();
    expect((await authorize(w.editor, 'project.config.automerge', { type: 'project', id: w.projectId })).allowed).toBe(false);
    const r = await apply(w, w.editor, change({ 'kortix.yaml': ON }));
    expect(r).toMatchObject({ status: 'applied' });
    expect(await readConfigFile((await findConfigVolume(w.projectId))!, 'kortix.yaml')).toBe(ON);
  });
});

describe('the default session answer names why', () => {
  test('a governed agent disables the agent default_agent names: 403 saying the default session would run with no restriction because default_agent names no enabled agent', async () => {
    const w = await workspace();
    const r = await apply(w, w.agent, change({ 'kortix.yaml': MANIFEST.replace('    tools: "*"', '    enabled: false\n    tools: "*"') }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    const error = r.status === 'refused' ? r.error : '';
    expect(error).toContain('a default session would run with no restriction');
    expect(error).toContain('default_agent "worker" names no enabled agent');
    expect(error).not.toContain('cannot change default_agent');
  });
});

describe('a path whose normalized form git reads as a pathspec', () => {
  test('"./-x.yaml" (only its normalized form starts with "-"): 400 config_path_invalid, before any storage call', async () => {
    const w = await workspace();
    const calls = fake.calls.length;
    expect(await apply(w, w.owner, change({ './-x.yaml': 'x\n' }))).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: ['./-x.yaml'] });
    expect(fake.calls.length).toBe(calls);
  });
});
