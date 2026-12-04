/**
 * GET /:projectId/branches returned every remote branch — 977KB on a busy
 * prod project, dominated by thousands of auto-created session branches. The
 * server now caps the list and accepts `q`/`limit`/`include_session_branches`
 * (absent = include); this proves the SDK forwards an explicit value either way.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  getWorkspaceFileHistory,
  listWorkspaceBranches,
  listWorkspaceCommits,
  type ProjectBranchSession,
  type WorkspaceCommit,
  type WorkspaceCommitsResponse,
  type WorkspaceFileHistoryResponse,
} from './git-history';

let calls: { url: string }[] = [];

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown) => {
    calls.push({ url: String(url) });
    return new Response(JSON.stringify({ default_branch: 'main', branches: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

test('no options: no query string (server applies its own default limit)', async () => {
  await listWorkspaceBranches('P1');
  expect(last().url).toBe('http://test.local/workspaces/P1/branches');
});

test('forwards q, limit, and includeSessionBranches as query params', async () => {
  await listWorkspaceBranches('P1', { q: 'feature', limit: 100, includeSessionBranches: true });
  const url = new URL(last().url);
  expect(url.pathname).toBe('/workspaces/P1/branches');
  expect(url.searchParams.get('q')).toBe('feature');
  expect(url.searchParams.get('limit')).toBe('100');
  expect(url.searchParams.get('include_session_branches')).toBe('true');
});

test('includeSessionBranches: false reaches the wire (the server includes them by default)', async () => {
  await listWorkspaceBranches('P1', { includeSessionBranches: false });
  const url = new URL(last().url);
  expect(url.searchParams.get('include_session_branches')).toBe('false');
});

test("a session branch carries its session's label as the API serves it", async () => {
  const label: ProjectBranchSession = {
    title: 'Draft cable tray product page',
    agent_name: 'store-builder',
    archived: false,
    deleted: false,
  };
  const branch = {
    tip: 'a'.repeat(40),
    tip_short: 'aaaaaaa',
    subject: 'commit',
    committer_name: '',
    committer_email: '',
    committed_at: '2026-10-22T08:00:00.000Z',
    ahead: null,
    behind: null,
  };
  globalThis.fetch = mock(async () =>
    new Response(
      JSON.stringify({
        default_branch: 'main',
        branches: [
          { ...branch, name: 'main', is_default: true },
          { ...branch, name: '3f6c2a1e-8b4d-4c7a-9e2f-1a2b3c4d5e6f', is_default: false, session: label },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  ) as unknown as typeof fetch;
  const listed = await listWorkspaceBranches('P1');
  expect(listed.branches[0]?.session).toBeUndefined();
  expect(listed.branches[1]?.session).toEqual(label);
});

test("a config volume version carries its author's kind as the API serves it; a git commit carries none", async () => {
  const entry = {
    parents: [],
    author_email: '',
    authored_at: '2026-12-04T01:16:35.000Z',
    committer_email: '',
    committed_at: '2026-12-04T01:16:35.000Z',
    body: '',
  };
  globalThis.fetch = mock(async () =>
    new Response(
      JSON.stringify({
        path: 'agents/writer.md',
        ref: 'main',
        hasMore: false,
        commits: [
          { ...entry, hash: `vc_${'0'.repeat(26)}`, short_hash: 'vc_0000000', author_name: 'writer', committer_name: 'writer', subject: 'Add a rule', author_kind: 'agent' },
          { ...entry, hash: 'a'.repeat(40), short_hash: 'aaaaaaa', author_name: 'Example Person', committer_name: 'Example Person', subject: 'initial' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  ) as unknown as typeof fetch;
  const history = await getWorkspaceFileHistory('P1', 'agents/writer.md');
  const kinds: Array<WorkspaceCommit['author_kind']> = history.commits.map((commit) => commit.author_kind);
  expect(kinds).toEqual(['agent', undefined]);
});

test('a file history and a commit list name the store that answered them as the API serves it; an older API names none', async () => {
  const answer = (body: object) => {
    globalThis.fetch = mock(async () =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    ) as unknown as typeof fetch;
  };
  answer({ path: 'agents/writer.md', ref: 'main', commits: [], hasMore: false, source: 'config_volume' });
  const history: WorkspaceFileHistoryResponse['source'] = (await getWorkspaceFileHistory('P1', 'agents/writer.md')).source;
  answer({ ref: 'main', path: null, commits: [], hasMore: false, source: 'git' });
  const commits: WorkspaceCommitsResponse['source'] = (await listWorkspaceCommits('P1')).source;
  answer({ ref: 'main', path: null, commits: [], hasMore: false });
  const older = (await listWorkspaceCommits('P1')).source;
  expect([history, commits, older]).toEqual(['config_volume', 'git', undefined]);
});
