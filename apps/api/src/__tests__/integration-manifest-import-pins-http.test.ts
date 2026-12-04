/**
 * Integration test (real Postgres, the real app, git from local bare
 * repositories): every route that writes `kortix.yaml` on a git-served
 * workspace pins each file the manifest imports to the revision it read
 * (`manifestWrites` → `alsoExpect`), and the commit writer checks the pins
 * against the branch tip (`assertExpectedRevisions`). The check lists the tip
 * as the import reader lists it: `-z` (otherwise git quotes a name that holds
 * a non-ASCII byte, a `"` or a control byte) and `--literal-pathspecs`
 * (otherwise git reads an import named `:(top)agents.yaml` as a pathspec).
 * A name listed the other way never matches its pin: the write answers 409,
 * and every retry answers 409 again.
 *
 * The writers that pin imports, each through its route: the agent config
 * save, the default agent, a trigger edit, the agent scope edit, a connector
 * delete, a skill create and a skill removal.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, git, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');

// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('manifest-import-pins');
// Every workspace here is git-served (flag off): the Platinum fake is never installed.
const { root, tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fakePlatinum(), { prefix: 'kortix-import-pins-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-manifest-import-pins-http');
  // The trigger, scope and connector routes push to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  cache.remove();
  remove();
});

const agentFile = (name: string) => `agents:\n  ${name}:\n    tools: "*"\n`;
const SKILL_MD = '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n';
/** The imported folder `team`: one plain name, and names git quotes (a non-ASCII byte, a `"`, a control byte). */
const TEAM = {
  'team/plain.yaml': agentFile('plain'),
  'team/ü.yaml': agentFile('uml'),
  'team/q"uote.yaml': agentFile('quote'),
  'team/c\x01.yaml': agentFile('ctl'),
};
const QUOTED_IMPORTS = {
  'kortix.yaml': `${MANIFEST}imports: [team]\nskills:\n  side-skill: skills/side-skill\n`,
  ...TEAM,
  'skills/side-skill/SKILL.md': SKILL_MD,
};

const projectPath = (w: Workspace, path: string) => `/v1/projects/${w.projectId}${path}`;
/** The agent config save: the block `GET` answers, with a title added. */
async function saveAgentConfig(w: Workspace) {
  const read = await call(w, 'GET', projectPath(w, '/agents/worker/config'));
  expect(read.status, JSON.stringify(read.body)).toBe(200);
  return call(w, 'PUT', projectPath(w, '/agents/worker/config'), { ...(read.body.block as Record<string, unknown>), title: 'Synthetic worker' });
}

const WRITERS: Array<{ name: string; status: number; run: (w: Workspace) => ReturnType<typeof call> }> = [
  { name: 'PUT /agents/:name/config (agent config save)', status: 200, run: saveAgentConfig },
  { name: 'PUT /default-agent', status: 200, run: (w) => call(w, 'PUT', projectPath(w, '/default-agent'), { agent: 'plain' }) },
  { name: 'PATCH /triggers/:slug (trigger edit)', status: 200, run: (w) => call(w, 'PATCH', projectPath(w, '/triggers/side-cron'), { enabled: false }) },
  { name: 'PUT /agents/:name/scope (agent scope edit)', status: 200, run: (w) => call(w, 'PUT', projectPath(w, '/agents/worker/scope'), { env: [] }) },
  { name: 'DELETE /connectors/:slug (connector delete)', status: 200, run: (w) => call(w, 'DELETE', `/v1/connectors/projects/${w.projectId}/connectors/side-conn`) },
  { name: 'POST /skills (skill create)', status: 201, run: (w) => call(w, 'POST', projectPath(w, '/skills'), { name: 'notes', description: 'Synthetic notes' }) },
  { name: 'POST /skills/remove (skill removal)', status: 200, run: (w) => call(w, 'POST', projectPath(w, '/skills/remove'), { folder: 'skills/side-skill', confirm: true }) },
];

describe('an imported folder holds names git quotes: every writer that pins imports lands', () => {
  for (const writer of WRITERS) {
    test(`${writer.name}: ${writer.status}, one commit; the imported files keep their text`, async () => {
      const w = await workspace('off', { main: QUOTED_IMPORTS });
      const before = tipOf(w.bare);
      const r = await writer.run(w);
      expect(r.status, JSON.stringify(r.body)).toBe(writer.status);
      expect(git(root, '--git-dir', w.bare, 'rev-parse', `${tipOf(w.bare)}^`)).toBe(before);
      for (const [path, text] of Object.entries(TEAM)) expect(fileAt(w.bare, path)).toBe(text.trim());
    });
  }
});

describe('an import that git would read as a pathspec', () => {
  test('imports ":(top)agents.yaml" next to a root agents.yaml: the agent config save answers 200; both files keep their text', async () => {
    const w = await workspace('off', {
      main: { 'kortix.yaml': `${MANIFEST}imports: [':(top)agents.yaml']\n`, ':(top)agents.yaml': agentFile('literal'), 'agents.yaml': agentFile('rootonly') },
    });
    const before = tipOf(w.bare);
    const r = await saveAgentConfig(w);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(git(root, '--git-dir', w.bare, 'rev-parse', `${tipOf(w.bare)}^`)).toBe(before);
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('title: Synthetic worker');
    expect(fileAt(w.bare, 'agents.yaml')).toBe(agentFile('rootonly').trim());
    // `<commit>:<path>` reads the path literally: the file of that exact name.
    expect(fileAt(w.bare, ':(top)agents.yaml')).toBe(agentFile('literal').trim());
  });
});
