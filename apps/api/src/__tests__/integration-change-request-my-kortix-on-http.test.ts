/**
 * Turning My Kortix on (`builtin_agents.my_kortix: true`) asks no
 * `project.config.automerge`. My Kortix acts as the person who starts each of
 * its sessions, and it auto-merges only when that person holds the action
 * (`automergeGate`, change-request-automerge.ts), so turning it on gives no
 * one an action they do not hold. The grant ceiling still refuses a governed
 * agent that turns it on (integration-config-change-apply*.test.ts).
 *
 *   - A person whose custom role is the Manager's minus
 *     project.config.automerge merges a change request that turns My Kortix
 *     on: 200. The same change through the one config write path
 *     (`applyConfigChange`): applied.
 *   - A kortix.yaml that does not parse, with no earlier commit that does:
 *     the project runs only My Kortix (repair mode). A My Kortix session that
 *     person started opens the fix, which keeps My Kortix on, and merges it:
 *     200. A fix that also gives another agent project.config.automerge
 *     still needs a writer who holds it: the broken base holds no grant to
 *     compare with.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifestText } from '@kortix/manifest-schema';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

const { applyConfigChange } = await import('../projects/config-source/apply-change');
const { loadProjectRow } = await import('../projects/lib/project-access');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-change-request-my-kortix-on-http');
});

const ON = `builtin_agents:\n  my_kortix: true\n${MANIFEST}`;
/** Not YAML: the key `agents` twice. My Kortix is on in it. */
const NOT_YAML = `${ON}agents:\n  extra:\n    kortix_permissions: []\n`;
/** The fix of {@link NOT_YAML}: My Kortix stays on; no other agent holds project.config.automerge. */
const FIXED = 'builtin_agents:\n  my_kortix: true\ndefault_agent: reviewer\nagents:\n  reviewer:\n    kortix_permissions: [project.gitops.push]\n';

let worlds: AutomergeWorld[] = [];
afterEach(async () => {
  for (const w of worlds) await w.remove();
  worlds = [];
});
async function world(label: string): Promise<AutomergeWorld> {
  const w = await createAutomergeWorld(label);
  worlds.push(w);
  return w;
}

const crPath = (w: AutomergeWorld, rest = '') => `/v1/projects/${w.project.project_id}/change-requests${rest}`;

async function open(w: AutomergeWorld, token: string, branch: string): Promise<number> {
  const res = await w.post(crPath(w), token, { title: `Change on ${branch}`, head_ref: branch });
  const body = (await res.json()) as { number: number; status: string };
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(body.status).toBe('open');
  return body.number;
}

/** EDITOR, as `applyConfigChange` reads a browser session: the person, no token. */
const editorActor = (w: AutomergeWorld) => ({ userId: w.EDITOR, accountId: w.project.account_id, credential: { kind: 'jwt' as const }, ctx: {} });

/**
 * Replace `main` with one commit whose kortix.yaml is `text`. No commit of
 * `main` then holds a manifest that parses, so the project runs in repair
 * mode (a valid earlier commit would be served instead).
 */
function replaceMain(w: AutomergeWorld, text: string): string {
  const work = mkdtempSync(join(tmpdir(), 'kortix-repair-mode-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  try {
    git('init', '-q', '--initial-branch=main', '.');
    writeFileSync(join(work, 'kortix.yaml'), text);
    git('add', '-A');
    git('commit', '-q', '-m', 'kortix.yaml that does not parse');
    git('push', '-q', '--force', w.upstream.repoUrl, 'HEAD:refs/heads/main');
    return git('rev-parse', 'HEAD');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

describe('turning My Kortix on asks no project.config.automerge', () => {
  test('a person whose role lacks project.config.automerge merges a change request that turns it on: 200, merged', async () => {
    const w = await world('cr-my-kortix-on-merge');
    const editor = await w.personToken(w.EDITOR);
    const branch = `my-kortix-on-${crypto.randomUUID().slice(0, 8)}`;
    await w.pushBranch(branch, { 'kortix.yaml': ON });
    const number = await open(w, editor, branch);

    const merged = await w.post(crPath(w, `/${number}/merge`), editor, {});
    expect(merged.status, await merged.text()).toBe(200);
    expect((await w.row(number)).status).toBe('merged');
    expect(w.fileOnMain('kortix.yaml')).toBe(ON);
  });

  test('the same change through applyConfigChange: applied', async () => {
    const w = await world('cr-my-kortix-on-apply');
    const project = (await loadProjectRow(w.project.project_id))!;
    const r = await applyConfigChange(editorActor(w), project, {
      files: [{ path: 'kortix.yaml', content: ON }],
      removes: [],
      base: w.tip('main'),
      message: 'turn My Kortix on',
    });
    expect(r).toMatchObject({ status: 'applied' });
    expect(w.fileOnMain('kortix.yaml')).toBe(ON);
  });
});

describe('repair mode: the fix of a kortix.yaml that does not parse keeps My Kortix on', () => {
  test('a My Kortix session that person started opens the fix and merges it: 200, merged', async () => {
    const w = await world('cr-my-kortix-repair');
    expect(() => parseManifestText(NOT_YAML)).toThrow();
    replaceMain(w, NOT_YAML);
    const mine = await w.session('mykortix', w.EDITOR);
    // The production mint: My Kortix's grant, no service account, so it acts as the person.
    expect(mine.credential.kind).toBe('pat');
    await w.pushBranch(mine.branch, { 'kortix.yaml': FIXED });
    const number = await open(w, mine.secret, mine.branch);

    const merged = await w.post(crPath(w, `/${number}/merge`), mine.secret, {});
    expect(merged.status, await merged.text()).toBe(200);
    expect((await w.row(number)).status).toBe('merged');
    expect(w.fileOnMain('kortix.yaml')).toBe(FIXED);
  });

  test('a fix that also gives `builder` project.config.automerge, by that person through applyConfigChange: 403 naming it, nothing pushed', async () => {
    const w = await world('cr-my-kortix-repair-apply');
    const base = replaceMain(w, NOT_YAML);
    const project = (await loadProjectRow(w.project.project_id))!;
    // The broken base holds no grant to compare with: `builder` newly holds the action, and the person lacks it.
    const r = await applyConfigChange(editorActor(w), project, { files: [{ path: 'kortix.yaml', content: ON }], removes: [], base, message: 'fix kortix.yaml' });
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.config.automerge' });
    expect(w.tip('main')).toBe(base);
  });
});
