// A synthetic workspace for the agent and skill scope suites, on a real local
// git upstream with two commits.
//
// The first commit holds the `writer` agent's prompt at `prompts/writer.md`
// and the `notes` skill at `lib/skills/notes/`; the second moves them to
// `agents/writer.md` and `skills/notes/`, changes `agents/editor.md` and adds
// the `pdf` skill. Branch `old` stays on the first commit. Branch `swap`
// replaces a file named `skills` with the folder `skills/notes/`.
//
// `writer` and `notes` are granted to one member (IN). Another member (OUT)
// is scoped out of both; `editor` and `pdf` have no grant and stay open to
// both (both are project managers). The account owner (OWNER) is not scoped.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projectSecrets, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { app } from '../../index';
import { createAccountToken } from '../../repositories/account-tokens';
import { upsertResourceGrant } from '../../iam/resource-grants';
import { encryptProjectSecret } from '../../projects/secrets';
import { insertIntoView } from './compat-views';
import { createLocalGitUpstream } from './local-git-upstream';

const OLD_MANIFEST = `default_agent: editor
agents:
  writer:
    prompt_file: prompts/writer.md
  editor:
    prompt_file: agents/editor.md
skills:
  notes: lib/skills/notes
`;
const HEAD_MANIFEST = `default_agent: editor
agents:
  writer:
    prompt_file: agents/writer.md
  editor:
    prompt_file: agents/editor.md
skills:
  notes: skills/notes
  pdf: skills/pdf
`;
export const NOTES_DESCRIPTION = 'Keep private notes.';
export const PDF_DESCRIPTION = 'Make PDF files.';
/** The `writer` prompt at the head commit. */
export const WRITER_PROMPT = 'You write. Old private prompt.\nNew private line.\n';
/** The text of the file with the non-UTF-8 name in `oddSha`. */
export const ODD_TEXT = 'Private text under an odd name.\n';
const skillFile = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;

/** A shared project secret that no agent is granted yet. */
export const SECRET_IDENTIFIER = 'SCOPE_TEST_TOKEN';

export type Who = 'OWNER' | 'IN' | 'OUT';

/** A synthetic account and project, and a request as each of its three members. */
export interface ScopedProject {
  accountId: string;
  projectId: string;
  as: (who: Who, path: string) => Promise<Response> | Response;
  jsonAs: (who: Who, path: string) => Promise<{ status: number; body: any }>;
  send: (who: Who, method: string, path: string, body: unknown) => Promise<{ status: number; body: any }>;
  /** Deletes the account, the project and their tokens. */
  remove: () => Promise<void>;
}

export interface ScopedWorkspace extends ScopedProject {
  oldSha: string;
  headSha: string;
  /** On branch `swap`: the commit that deletes the file `skills` and adds `skills/notes/SKILL.md`. */
  swapSha: string;
  /**
   * On branch `odd`, after the head commit: adds `skills/notes/<byte 0xFF>.md`
   * (a name that is not UTF-8), moves `agents/writer.md` unchanged to
   * `drafts/<byte 0xFF>.md`, and changes `docs/guide.md`.
   */
  oddSha: string;
}

export async function scopedWorkspace(label: string): Promise<ScopedWorkspace> {
  const upstream = createLocalGitUpstream(label, {
    'kortix.yaml': OLD_MANIFEST,
    'prompts/writer.md': 'You write. Old private prompt.\n',
    'agents/editor.md': 'You edit.\n',
    'lib/skills/notes/SKILL.md': skillFile('notes', NOTES_DESCRIPTION),
    'docs/guide.md': 'A guide.\n',
  });
  const work = join(dirname(upstream.repoUrl), 'work-2');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  execFileSync('git', ['clone', '-q', upstream.repoUrl, work], { stdio: 'pipe' });
  const oldSha = git('rev-parse', 'HEAD');
  git('branch', 'old');
  mkdirSync(join(work, 'skills/pdf'), { recursive: true });
  git('mv', 'prompts/writer.md', 'agents/writer.md');
  git('mv', 'lib/skills/notes', 'skills/notes');
  writeFileSync(join(work, 'agents/writer.md'), WRITER_PROMPT);
  writeFileSync(join(work, 'agents/editor.md'), 'You edit.\nCarefully.\n');
  writeFileSync(join(work, 'skills/pdf/SKILL.md'), skillFile('pdf', PDF_DESCRIPTION));
  writeFileSync(join(work, 'kortix.yaml'), HEAD_MANIFEST);
  git('add', '-A');
  git('commit', '-q', '-m', 'move writer and notes');
  const headSha = git('rev-parse', 'HEAD');
  // Branch `swap`, off the first commit: a file named `skills`, then a commit
  // that replaces it with `skills/notes/SKILL.md`.
  git('checkout', '-q', '-b', 'swap', oldSha);
  writeFileSync(join(work, 'skills'), 'a plain file\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'a file named skills');
  git('rm', '-q', 'skills');
  mkdirSync(join(work, 'skills/notes'), { recursive: true });
  writeFileSync(join(work, 'skills/notes/SKILL.md'), skillFile('notes', NOTES_DESCRIPTION));
  git('add', '-A');
  git('commit', '-q', '-m', 'skills becomes a folder');
  const swapSha = git('rev-parse', 'HEAD');
  // Branch `odd`, built with plumbing: a name that is not UTF-8 cannot pass
  // through a command-line argument here, or be a file on every disk.
  const plumb = (args: string[], input?: string | Buffer) => execFileSync('git', args, { cwd: work, input, stdio: 'pipe', env: { ...process.env, GIT_INDEX_FILE: join(work, '.git/odd-index') } }).toString().trim();
  plumb(['read-tree', headSha]);
  const oddBlob = plumb(['hash-object', '-w', '--stdin'], ODD_TEXT);
  const guideBlob = plumb(['hash-object', '-w', '--stdin'], 'A guide.\nA new line.\n');
  const writerBlob = plumb(['rev-parse', `${headSha}:agents/writer.md`]);
  plumb(['update-index', '--force-remove', 'agents/writer.md']);
  plumb(['update-index', '--index-info'], Buffer.concat([
    Buffer.from(`100644 ${oddBlob}\tskills/notes/`),
    Buffer.from([0xff]),
    Buffer.from(`.md\n100644 ${writerBlob}\tdrafts/`),
    Buffer.from([0xff]),
    Buffer.from(`.md\n100644 ${guideBlob}\tdocs/guide.md\n`),
  ]));
  const oddSha = git('commit-tree', plumb(['write-tree']), '-p', headSha, '-m', 'an odd name');
  git('update-ref', 'refs/heads/odd', oddSha);
  git('push', '-q', 'origin', 'main', 'old', 'swap', 'odd');

  const project = await scopedProject(label, upstream.repoUrl, [['agent', 'writer'], ['skill', 'notes']]);
  await db.insert(projectSecrets).values({ projectId: project.projectId, identifier: SECRET_IDENTIFIER, name: SECRET_IDENTIFIER, valueEnc: encryptProjectSecret(project.projectId, 'synthetic-value') });
  return {
    ...project,
    oldSha,
    headSha,
    swapSha,
    oddSha,
    remove: async () => {
      await project.remove();
      upstream.remove();
    },
  };
}

/**
 * A synthetic account and project on the git upstream `repoUrl` (default
 * branch `main`, manifest `kortix.yaml`), with three project managers: the
 * account owner (OWNER), a member granted each resource in `granted` (IN),
 * and a member granted none of them (OUT), so OUT is scoped out of each.
 */
export async function scopedProject(
  label: string,
  repoUrl: string,
  granted: ReadonlyArray<readonly ['agent' | 'skill', string]>,
): Promise<ScopedProject> {
  const accountId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const users: Record<Who, string> = { OWNER: crypto.randomUUID(), IN: crypto.randomUUID(), OUT: crypto.randomUUID() };
  await db.insert(accounts).values({ accountId, name: label });
  await db.insert(projects).values({ projectId, accountId, name: label, repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: {} });
  await insertIntoView(db, accountMembers, [
    { userId: users.OWNER, accountId, accountRole: 'owner', isSuperAdmin: false },
    { userId: users.IN, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: users.OUT, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, Object.values(users).map((userId) => ({ accountId, projectId, userId, projectRole: 'manager' })));
  const secrets = {} as Record<Who, string>;
  for (const who of Object.keys(users) as Who[]) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `${label}-${who}`, agentGrant: null as any })).secretKey;
  }
  for (const [resourceType, resourceId] of granted) {
    await upsertResourceGrant({ accountId, projectId, resourceType, resourceId, principalType: 'member', principalId: users.IN, grantedBy: users.OWNER });
  }

  const as = (who: Who, path: string) => app.request(`/v1/projects/${projectId}${path}`, { headers: { Authorization: `Bearer ${secrets[who]}` } });
  return {
    accountId,
    projectId,
    as,
    send: async (who, method, path, body) => {
      const res = await app.request(`/v1/projects/${projectId}${path}`, {
        method,
        headers: { Authorization: `Bearer ${secrets[who]}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
    jsonAs: async (who, path) => {
      const res = await as(who, path);
      return { status: res.status, body: await res.json() };
    },
    remove: async () => {
      await db.execute(sql`delete from kortix.account_tokens where account_id = ${accountId}`);
      await db.delete(projects).where(eq(projects.accountId, accountId));
      await db.delete(accounts).where(eq(accounts.accountId, accountId));
    },
  };
}
