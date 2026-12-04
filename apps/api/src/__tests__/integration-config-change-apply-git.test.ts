/**
 * Integration test (real Postgres, a real local git upstream): the one config
 * write path, `applyConfigChange` (Config Volume Plan P4.1), on a workspace
 * git serves (the flag `config_volume` off). The checks are the volume
 * store's, read through git at `base`: one change by one actor has the same
 * outcome on both stores; only the save differs.
 *
 * - A missing path right (403 naming it), a missing section action (403), a
 *   grant escalation (403 `agent_grant_escalation`), a provider key (422), a
 *   base that is no commit of the repo (400 `config_base_unknown`) or no
 *   commit sha (400 `config_base_invalid`): nothing is pushed.
 * - A valid change: applied, with the volume store's response shape; the
 *   commit is the one the git writer makes; a moved head answers the git
 *   writer's `head_moved`.
 *
 * - What the checks compile is what the runtime serves: an imported file
 *   whose name git quotes (a non-ASCII byte, a `"`, a control byte), and an
 *   import that starts with `-` or holds a segment that starts with `:`, read
 *   the same files on both sides, literally.
 * - My Kortix (`builtin_agents.my_kortix`) is under the grant ceiling: a
 *   governed agent that turns it on answers 403 `agent_grant_escalation`, also
 *   when it holds `project.config.automerge`. A person whose role lacks
 *   `project.config.automerge` turns it on.
 * - A path the repo holds is no config path for that: a write or remove of
 *   app source or CI answers 400 `config_path_invalid`. A remove of a path
 *   `base` lacks: 400 `config_path_not_found`. A path or an import git would
 *   read as a pathspec: refused. A base that reached the remote after the
 *   mirror's last fetch: accepted.
 * - A change never exempts a file from its path right by importing it: a file
 *   the change adds to the import set (existing or new) takes the right its
 *   direct route asserts; a file imported before and after takes only the
 *   section actions.
 *
 * The volume store is covered by integration-config-change-apply.test.ts.
 */
import { beforeAll, describe, expect, test } from 'bun:test';

const { seedProject } = await import('./helpers/integration-fixtures');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { useGitStoreFixtures, upstreamTip, upstreamFile, commitObject } = await import('../projects/config-source/__tests__/git-store-fixture');
const { applyConfigChange, gitVersionView } = await import('../projects/config-source/apply-change');
const { readManifestFromRepo } = await import('../projects/git');
const { compileFromReader } = await import('../projects/config-volume/record');
const { parseManifestText } = await import('@kortix/manifest-schema');
const { configWriterFor } = await import('../projects/config-source');
const { authorize } = await import('../iam/authorize');
type Actor = import('../iam/actor').Actor;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-change-apply-git');
});

const { fixture } = useGitStoreFixtures();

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
const SEED = {
  'kortix.yaml': MANIFEST,
  'agents/worker.md': 'You are the worker.\n',
  'skills/notes/SKILL.md': '# Notes\n',
  // The repo holds more than config: app source and CI.
  '.github/workflows/x.yml': 'on: push\n',
  'src/app.ts': 'export {};\n',
};
/** Synthetic, assembled at runtime: an Anthropic-shaped key no scanner flags in this file. */
const FAKE_PROVIDER_KEY = ['sk', 'ant', `api03-${'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'.repeat(2)}`].join('-');

let labels = 0;

/** A git-served workspace (flag off) seeded with {@link SEED}, with the writers of `seedConfigWriters`. */
async function workspace() {
  const { project_id: projectId, account_id: accountId } = await seedProject(`cvag-${++labels}`);
  const f = await fixture({ seed: SEED, projectId });
  // `metadata` with the flag off: the store choice reads no database. No `accountId`: the store uses the fixture's local credential as is.
  const project = { ...f.project, metadata: {} };
  const writers = await seedConfigWriters(projectId, accountId, 'cvag');
  return { f, project, projectId, base: await upstreamTip(f), ...writers };
}

type W = Awaited<ReturnType<typeof workspace>>;
const change = (w: W, files: Record<string, string>, extra: { removes?: string[]; base?: string; message?: string } = {}) => ({
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
  removes: extra.removes ?? [],
  base: extra.base ?? w.base,
  message: extra.message ?? 'synthetic change',
});
const apply = (w: W, actor: Actor, c: ReturnType<typeof change>) => applyConfigChange(actor, w.project, c);
/** Nothing was pushed: the upstream tip is still `base`. */
const pushedNothing = async (w: W) => expect(await upstreamTip(w.f)).toBe(w.base);

describe('the checks run on a git-served workspace', () => {
  test('a missing path right: 403 naming project.agent.write, nothing pushed', async () => {
    const w = await workspace();
    expect(await apply(w, w.filer, change(w, { 'agents/worker.md': 'Edited.\n' }))).toMatchObject({ status: 'refused', http_status: 403, action: 'project.agent.write' });
    await pushedNothing(w);
  });

  test('a missing section action: 403 naming project.connector.write, nothing pushed', async () => {
    const w = await workspace();
    const r = await apply(w, w.editor, change(w, { 'kortix.yaml': `${MANIFEST}connectors:\n  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n` }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.connector.write' });
    await pushedNothing(w);
  });

  test('a governed agent grants what it does not hold: 403 agent_grant_escalation, nothing pushed', async () => {
    const w = await workspace();
    const r = await apply(w, w.agent, change(w, { 'kortix.yaml': MANIFEST.replace('secrets: []', 'secrets: [OTHER_KEY]') }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    await pushedNothing(w);
  });

  test('a provider key in an added line: 422 config_secret_detected naming the file and line, nothing pushed', async () => {
    const w = await workspace();
    const r = await apply(w, w.agent, change(w, { 'agents/worker.md': `You are the worker.\nkey: ${FAKE_PROVIDER_KEY}\n` }));
    expect(r).toMatchObject({ status: 'refused', http_status: 422, code: 'config_secret_detected', findings_total: 1 });
    expect(r.status === 'refused' ? r.findings : null).toEqual([{ file: 'agents/worker.md', line: 2, rule: 'anthropic_api_key', label: 'Anthropic API key' }]);
    expect(JSON.stringify(r)).not.toContain(FAKE_PROVIDER_KEY);
    await pushedNothing(w);
  });

  test('a base that is no commit of the repo: 400 config_base_unknown; no commit sha: 400 config_base_invalid; nothing pushed', async () => {
    const w = await workspace();
    const unknown = 'f'.repeat(40);
    expect(await apply(w, w.owner, change(w, { 'agents/worker.md': 'x\n' }, { base: unknown }))).toMatchObject({ http_status: 400, code: 'config_base_unknown', base: unknown });
    expect(await apply(w, w.owner, change(w, { 'agents/worker.md': 'x\n' }, { base: 'main' }))).toMatchObject({ http_status: 400, code: 'config_base_invalid', base: 'main' });
    await pushedNothing(w);
  });
});

describe('a valid change on a git-served workspace', () => {
  test('applied, with the volume store\'s response shape; the file reads back at the new tip', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change(w, { 'agents/worker.md': 'You are the worker, v2.\n' }, { message: 'edit worker' }));
    expect(r.status).toBe('applied');
    if (r.status !== 'applied') return;
    expect(Object.keys(r).sort()).toEqual(['status', 'version']);
    expect(Object.keys(r.version).sort()).toEqual(['author', 'created_at', 'id', 'message']);
    expect(r.version.id).toMatch(/^[0-9a-f]{40}$/);
    expect(r.version).toMatchObject({ author: { kind: 'person', id: w.ownerId, label: 'Kortix' }, message: 'edit worker' });
    expect(await upstreamTip(w.f)).toBe(r.version.id);
    expect(await upstreamFile(w.f, 'agents/worker.md')).toBe('You are the worker, v2.\n');
  });

  test('the commit equals the one the git writer makes today', async () => {
    const viaChange = await workspace();
    const viaWriter = await fixture({ seed: SEED });
    expect(await upstreamTip(viaWriter)).toBe(viaChange.base);
    const files = { 'agents/worker.md': 'You are the worker, v3.\n', 'agents/new.md': 'New.\n' };
    const result = await apply(viaChange, viaChange.owner, change(viaChange, files, { removes: ['skills/notes/SKILL.md'], message: 'edit worker' }));
    const written = await configWriterFor(viaWriter.project).applyChange({
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      removes: ['skills/notes/SKILL.md'],
      base: viaChange.base,
      author: { kind: 'person', id: viaChange.ownerId, label: 'Kortix' },
      message: 'edit worker',
    });
    expect(result.status).toBe('applied');
    expect(written.status).toBe('applied');
    if (result.status !== 'applied' || written.status !== 'applied') return;
    expect(result.version.id).toBe(written.version.id);
    expect(await commitObject(viaChange.f, result.version.id)).toBe(await commitObject(viaWriter, written.version.id));
  });

  test('a moved head answers the git writer\'s head_moved and pushes nothing', async () => {
    const w = await workspace();
    await w.f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const moved = await upstreamTip(w.f);
    const r = await apply(w, w.owner, change(w, { 'kortix.yaml': MANIFEST.replace('default_agent: worker', 'default_agent: worker # edited') }));
    expect(r).toEqual({ status: 'head_moved' });
    expect(await upstreamTip(w.f)).toBe(moved);
    expect(await upstreamFile(w.f, 'kortix.yaml')).toBe(MANIFEST);
  });
});

describe('paths on a git-served workspace', () => {
  test('a write to an existing .github/workflows file, a remove of existing app source: 400 config_path_invalid naming it, nothing pushed', async () => {
    const w = await workspace();
    expect(await apply(w, w.owner, change(w, { '.github/workflows/x.yml': 'on: [push, pull_request]\n' }))).toMatchObject({
      status: 'refused',
      http_status: 400,
      code: 'config_path_invalid',
      paths: ['.github/workflows/x.yml'],
    });
    expect(await apply(w, w.owner, change(w, {}, { removes: ['src/app.ts'] }))).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: ['src/app.ts'] });
    await pushedNothing(w);
  });

  test('a remove of a path base does not hold: 400 config_path_not_found naming it, nothing pushed', async () => {
    const w = await workspace();
    expect(await apply(w, w.owner, change(w, {}, { removes: ['agents/none.md'] }))).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_not_found', paths: ['agents/none.md'] });
    await pushedNothing(w);
  });

  test('a change path with a segment that starts with ":": 400 config_path_invalid, nothing pushed', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change(w, { 'kortix.yaml': `imports: [':(top)memory']\n${MANIFEST}`, ':(top)memory/x.yaml': 'agents:\n  helper:\n    tools: "*"\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: [':(top)memory/x.yaml'] });
    await pushedNothing(w);
  });
});

describe('a file the change adds to the import set takes its path right, on git', () => {
  /** The change: kortix.yaml imports `path`, and `path` holds a config-shaped body that adds no section. */
  const importing = (w: W, path: string) => change(w, { 'kortix.yaml': `imports: ['${path}']\n${MANIFEST}`, [path]: 'imports: []\n' });
  const onProject = (w: W) => ({ type: 'project' as const, id: w.projectId });

  test('an existing .github/workflows file, by a writer with project.settings.write but not project.file.write: 403 naming project.file.write, nothing pushed; without the import: 400 config_path_invalid', async () => {
    const w = await workspace();
    expect((await authorize(w.agentWriter, 'project.settings.write', onProject(w))).allowed).toBe(true);
    const denied = await authorize(w.agentWriter, 'project.file.write', onProject(w));
    expect(denied.allowed).toBe(false);
    expect(await apply(w, w.agentWriter, importing(w, '.github/workflows/x.yml'))).toMatchObject({
      status: 'refused',
      http_status: 403,
      code: denied.reason,
      action: 'project.file.write',
    });
    expect(await apply(w, w.agentWriter, change(w, { '.github/workflows/x.yml': 'imports: []\n' }))).toMatchObject({
      status: 'refused',
      http_status: 400,
      code: 'config_path_invalid',
      paths: ['.github/workflows/x.yml'],
    });
    await pushedNothing(w);
    expect(await upstreamFile(w.f, '.github/workflows/x.yml')).toBe('on: push\n');
  });

  test('a new .github/workflows file, by the same writer: 403 naming project.file.write, nothing pushed', async () => {
    const w = await workspace();
    expect(await apply(w, w.agentWriter, importing(w, '.github/workflows/new.yml'))).toMatchObject({ status: 'refused', http_status: 403, action: 'project.file.write' });
    await pushedNothing(w);
  });

  test('the same change by a writer who also holds project.file.write: applied', async () => {
    const w = await workspace();
    expect(await apply(w, w.editor, importing(w, '.github/workflows/x.yml'))).toMatchObject({ status: 'applied' });
    expect(await upstreamFile(w.f, '.github/workflows/x.yml')).toBe('imports: []\n');
  });

  test('a new file under agents/ that the change imports asks project.agent.write: a filer without it: 403 naming it, nothing pushed', async () => {
    const w = await workspace();
    const denied = await authorize(w.filer, 'project.agent.write', onProject(w));
    expect(denied.allowed).toBe(false);
    expect(await apply(w, w.filer, importing(w, 'agents/team.yaml'))).toMatchObject({ status: 'refused', http_status: 403, code: denied.reason, action: 'project.agent.write' });
    await pushedNothing(w);
  });

  test('a file imported before and after the change, edited by a writer without project.file.write: only the section actions, applied', async () => {
    const w = await workspace();
    await w.f.push({ 'kortix.yaml': `imports: [team/helper.yaml]\n${MANIFEST}`, 'team/helper.yaml': agentFile('helper') }, 'import a helper');
    const base = await upstreamTip(w.f);
    const edited = `${agentFile('helper')}    description: Still imported\n`;
    expect(await apply(w, w.agentWriter, change(w, { 'team/helper.yaml': edited }, { base }))).toMatchObject({ status: 'applied' });
    expect(await upstreamFile(w.f, 'team/helper.yaml')).toBe(edited);
  });
});

describe('the base of a git-served change', () => {
  test('a base commit that reached the remote after the mirror\'s last fetch: one forced fetch finds it, applied', async () => {
    const w = await workspace();
    // The first change fetches the mirror (and is refused: no path right).
    expect(await apply(w, w.filer, change(w, { 'agents/worker.md': 'Edited.\n' }))).toMatchObject({ status: 'refused', http_status: 403 });
    await w.f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const base = await upstreamTip(w.f);
    const r = await apply(w, w.owner, change(w, { 'agents/worker.md': 'Edited on the new tip.\n' }, { base }));
    expect(r).toMatchObject({ status: 'applied' });
    expect(await upstreamFile(w.f, 'agents/worker.md')).toBe('Edited on the new tip.\n');
  });
});

/** The imported files and the agents of the manifest at `ref`, as the runtime reads it (`readManifestFromRepo`, the read every served path uses). */
async function served(w: W, ref: string) {
  const m = await readManifestFromRepo(w.f.project, ['kortix.yaml'], ref, { forceRefresh: true, strictRef: true });
  if (!m) throw new Error('no manifest');
  return { files: (m.imports?.files ?? []).map((f) => f.path).sort(), agents: Object.keys(((parseManifestText(m.content) as { agents?: object }).agents ?? {})).sort() };
}
/** The same, as the write path's checks compile it (`gitVersionView` + `compileFromReader`). */
async function checked(w: W, ref: string) {
  const view = await gitVersionView(w.f.project, ref);
  if (!view) throw new Error('no version');
  const c = await compileFromReader(view.reader, ref, 'kortix.yaml');
  if (!c.valid || !c.manifest) throw new Error(JSON.stringify(c.issues));
  return { files: (c.manifest.imports?.files ?? []).map((f) => f.path).sort(), agents: Object.keys(((parseManifestText(c.manifest.content) as { agents?: object }).agents ?? {})).sort() };
}
const agentFile = (name: string) => `agents:\n  ${name}:\n    tools: "*"\n`;

describe('what the checks compile is what the runtime serves', () => {
  test('an imported folder holds names git quotes (a non-ASCII byte, a quote, a control byte): served and checked list the same files and agents', async () => {
    const w = await workspace();
    await w.f.push(
      {
        'kortix.yaml': `imports: [team]\n${MANIFEST}`,
        'team/plain.yaml': agentFile('plain'),
        'team/\u00fc.yaml': agentFile('uml'),
        'team/q"uote.yaml': agentFile('quote'),
        'team/c\x01.yaml': agentFile('ctl'),
      },
      'quoted names',
    );
    const tip = await upstreamTip(w.f);
    const s = await served(w, tip);
    expect(s.agents).toEqual(['ctl', 'plain', 'quote', 'uml', 'worker']);
    expect(s.files).toHaveLength(5);
    expect(await checked(w, tip)).toEqual(s);
  });

  test('a change that moves every agent into a file whose name git quotes is checked against the agents the runtime then serves', async () => {
    const w = await workspace();
    const worker = MANIFEST.slice(MANIFEST.indexOf('agents:'));
    await w.f.push({ 'kortix.yaml': 'default_agent: worker\nimports: [team]\n', 'team/plain.yaml': worker }, 'agents in an import');
    const base = await upstreamTip(w.f);
    const r = await apply(w, w.owner, change(w, { 'team/\u00fc.yaml': worker }, { base, removes: ['team/plain.yaml'] }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    const s = await served(w, r.version.id);
    expect(s.agents).toEqual(['worker']);
    expect(await checked(w, r.version.id)).toEqual(s);
  });

  test('imports "-shared/agents.yaml" and "x/:y/agents.yaml" are read literally and served; the check side agrees', async () => {
    const w = await workspace();
    await w.f.push(
      { 'kortix.yaml': `imports: ['-shared/agents.yaml', 'x/:y/agents.yaml']\n${MANIFEST}`, '-shared/agents.yaml': agentFile('dash'), 'x/:y/agents.yaml': agentFile('colon') },
      'unusual import names',
    );
    const tip = await upstreamTip(w.f);
    const s = await served(w, tip);
    expect(s.agents).toEqual(['colon', 'dash', 'worker']);
    expect(await checked(w, tip)).toEqual(s);
  });

  test('an import named ":(top)agents.yaml" reads the file of that exact name only, never agents.yaml at the root', async () => {
    const w = await workspace();
    await w.f.push({ 'kortix.yaml': `imports: [':(top)agents.yaml']\n${MANIFEST}`, 'agents.yaml': agentFile('rootonly'), ':(top)agents.yaml': agentFile('literal') }, 'a pathspec-shaped import');
    const tip = await upstreamTip(w.f);
    const s = await served(w, tip);
    expect(s).toEqual({ files: [':(top)agents.yaml', 'kortix.yaml'], agents: ['literal', 'worker'] });
    expect(await checked(w, tip)).toEqual(s);
  });
});

describe('My Kortix under the grant ceiling, on git', () => {
  const ON = `builtin_agents:\n  my_kortix: true\n${MANIFEST}`;

  // My Kortix's platform grant holds every action: the grant ceiling refuses a governed agent that turns it on. The automerge
  // rule asks nothing for it: the person who starts a My Kortix session caps it (agents/automerge-grant.ts).
  test('a governed agent with project.agent.write turns builtin_agents.my_kortix on: 403 agent_grant_escalation, nothing pushed; a person: applied; the agent turns it off: applied', async () => {
    const w = await workspace();
    expect(await apply(w, w.agent, change(w, { 'kortix.yaml': ON }))).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    await pushedNothing(w);
    const on = await apply(w, w.owner, change(w, { 'kortix.yaml': ON }));
    if (on.status !== 'applied') throw new Error(JSON.stringify(on));
    expect(await apply(w, w.agent, change(w, { 'kortix.yaml': MANIFEST }, { base: on.version.id }))).toMatchObject({ status: 'applied' });
  });

  test('a governed agent that also holds project.config.automerge, but not every grant, turns it on: 403 agent_grant_escalation, nothing pushed', async () => {
    const w = await workspace();
    for (const action of ['project.agent.write', 'project.config.automerge']) {
      expect((await authorize(w.automerger, action, { type: 'project', id: w.projectId })).allowed).toBe(true);
    }
    expect(await apply(w, w.automerger, change(w, { 'kortix.yaml': ON }))).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    await pushedNothing(w);
  });

  test('a person whose role lacks project.config.automerge turns it on: applied', async () => {
    const w = await workspace();
    expect((await authorize(w.editor, 'project.config.automerge', { type: 'project', id: w.projectId })).allowed).toBe(false);
    expect(await apply(w, w.editor, change(w, { 'kortix.yaml': ON }))).toMatchObject({ status: 'applied' });
    expect(await upstreamFile(w.f, 'kortix.yaml')).toBe(ON);
  });
});
