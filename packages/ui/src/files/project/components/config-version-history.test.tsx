import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { configureKortix, type ProjectCommit, type ProjectCommitDetail } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import type { GitCommit } from '../../../internal/files/types';
import type { FileExplorerSource } from '../explorer-source';

/**
 * The history views on a workspace served from its config volume (Config
 * Volume Plan P3.10). A version's entry names its author's kind
 * (`author_kind`): each view marks an agent with its pixel mark and Kortix
 * itself with the Kortix logo, and draws a person as before. An open version
 * row shows the message's body. The detail dialog names no branch for a
 * version and no empty email; its loading title carries the rows' label. The
 * branch picker is gone where every branch reads the volume head. A git
 * commit keeps every view as before.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1/files' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  MouseEvent: browser.MouseEvent, PointerEvent: browser.PointerEvent,
  KeyboardEvent: browser.KeyboardEvent, MutationObserver: browser.MutationObserver, DOMRect: browser.DOMRect,
  getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

/** The API's JSON answer per path (`/workspaces/p1/files`); every other request is one this test does not serve. */
let answers: Record<string, unknown> = {};
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
  const hit = Object.entries(answers).find(([suffix]) => path.endsWith(suffix));
  return hit ? Response.json(hit[1]) : new Response('{}', { status: 500 });
}) as typeof fetch);
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const { FileHistoryPopoverContent } = await import('./file-history-popover');
const { CheckpointsPanel } = await import('./checkpoints-panel');
const { CheckpointDetailDialog } = await import('./checkpoint-detail-dialog');
const { VersionSelector } = await import('./version-selector');
const { commitKeys } = await import('../hooks/use-commits');
const { FileExplorerSourceProvider } = await import('../explorer-source');
const { gitRefExplorerSource } = await import('../git-ref-explorer-source');
const { ProjectFilesProvider } = await import('../context');
const { createFilesStore, FilesStoreProvider } = await import('../../../internal/stores/files-store');
const { TestUiHost } = await import('../../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { defaultUiMessages } = await import('../../../i18n');

/** A config volume version id, as the API's `vc_` and 26 ULID characters. */
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const GIT_SHA = 'a'.repeat(40);
const AT = (minute: number) => `2026-12-04T01:${String(minute).padStart(2, '0')}:00.000Z`;

/** The volume's three versions of `agents/writer.md`: an agent's, a person's, the import's. */
const VERSIONS = [
  { hash: V(3), author: 'writer', kind: 'agent', at: AT(16), subject: 'Add a rule for section headings', body: '' },
  { hash: V(2), author: 'Example Person', kind: 'person', at: AT(15), subject: 'Sharpen the writer', body: 'Ask for short sentences, one idea per line.' },
  { hash: V(1), author: 'Import', kind: 'system', at: AT(14), subject: 'Import from git', body: '' },
] as const;

const historyEntry = (v: (typeof VERSIONS)[number]): GitCommit => ({
  hash: v.hash,
  shortHash: `vc_${v.hash.slice(-7)}`,
  author: v.author,
  authorEmail: '',
  authorKind: v.kind,
  date: v.at,
  timestamp: Date.parse(v.at),
  subject: v.subject,
  body: v.body,
});

const logEntry = (v: (typeof VERSIONS)[number]): ProjectCommit => ({
  hash: v.hash,
  short_hash: `vc_${v.hash.slice(-7)}`,
  parents: [],
  author_name: v.author,
  author_email: '',
  authored_at: v.at,
  committer_name: v.author,
  committer_email: '',
  committed_at: v.at,
  subject: v.subject,
  body: v.body,
  author_kind: v.kind,
});

const GIT_COMMIT: ProjectCommit = {
  hash: GIT_SHA,
  short_hash: GIT_SHA.slice(0, 7),
  parents: [],
  author_name: 'Example Person',
  author_email: 'person@example.test',
  authored_at: AT(10),
  committer_name: 'Example Person',
  committer_email: 'person@example.test',
  committed_at: AT(10),
  subject: 'initial',
  body: 'A git body line.',
};

const idle = () => ({ data: undefined, isLoading: false, error: null, refetch: async () => undefined });
const mutation = () => ({ mutateAsync: async () => undefined, isPending: false });
/** A read-only explorer source whose file history is `commits`. */
const historySource = (commits: GitCommit[]): FileExplorerSource => ({
  capabilities: { write: false, search: false, hiddenToggle: false, gitStatusChip: false },
  useFileViewerSource: () => ({
    id: 'stub',
    useFileContent: idle,
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
  }),
  useFileList: idle,
  useReadinessParked: () => false,
  useGitStatus: () => ({ data: [] }),
  useFileEventInvalidation: () => {},
  useFileSearch: idle,
  useFileHistory: () => ({
    data: { filePath: 'agents/writer.md', commits, hasMore: false },
    isLoading: false,
    error: null,
    refetch: async () => undefined,
  }),
  useFileCommitDiff: idle,
  useFileUpload: mutation,
  useFileDelete: mutation,
  useFileMkdir: mutation,
  useFileRename: mutation,
  useFileCreate: mutation,
  useFileCopy: mutation,
  useDirectoryDownload: () => ({ downloadDir: () => {}, isDownloading: () => false }),
  useDownloadFile: () => async () => undefined,
});

let root: Root | null = null;
let container: HTMLElement;
let queryClient: QueryClient;

beforeEach(() => {
  fetchSpy.mockClear();
  answers = {};
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/**
 * The workspace's project row (its `config_volume` flag) and the store its
 * root listing names (`source` of `GET files?depth=1`), as the API answers.
 */
function seedWorkspace(flag: boolean, source: 'config_volume' | 'git') {
  queryClient.setQueryData(qk.project.summary('p1'), {
    project_id: 'p1',
    default_branch: 'main',
    experimental: { config_volume: flag },
  });
  answers['/workspaces/p1/files'] = { entries: [], truncated: false, next_cursor: null, source };
}

/** Lets the queries a mount started answer and render. */
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function mount(view: ReactNode, source: FileExplorerSource = historySource([])) {
  await act(async () => {
    root = createRoot(container);
    root.render(
      <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
        <TestUiHost params={{ id: 'p1' }} pathname="/workspaces/p1/files">
          <QueryClientProvider client={queryClient}>
            <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
              <FileExplorerSourceProvider value={source}>
                <FilesStoreProvider store={createFilesStore()}>{view}</FilesStoreProvider>
              </FileExplorerSourceProvider>
            </ProjectFilesProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    );
  });
}

/** The element of `selector` in the page whose text includes `text`: the innermost one. */
function byText(selector: string, text: string): HTMLElement {
  const matches = Array.from(document.body.querySelectorAll<HTMLElement>(selector)).filter((el) => el.textContent?.includes(text));
  const match = matches.at(-1);
  if (!match) throw new Error(`no ${selector} with text ${text}`);
  return match;
}

/** What the author slot draws: an agent's pixel mark, the Kortix logo, a person's avatar, or nothing. */
function authorMark(scope: Element): 'agent' | 'kortix' | 'avatar' | 'none' {
  if (scope.querySelector('[data-slot="agent-mark"]')) return 'agent';
  // The Kortix symbol (`KortixLogo variant="icon"`).
  if (scope.querySelector('svg[viewBox="0 0 30 25"]')) return 'kortix';
  if (scope.querySelector('[data-slot="avatar"]')) return 'avatar';
  return 'none';
}

describe('file history popover', () => {
  test("each version row marks its author's kind: an agent's pixel mark, the Kortix logo, a person's name alone", async () => {
    await mount(<FileHistoryPopoverContent filePath="agents/writer.md" onClose={() => {}} />, historySource(VERSIONS.map(historyEntry)));
    const rows = VERSIONS.map((v) => byText('li', v.subject));
    expect(rows.map(authorMark)).toEqual(['agent', 'none', 'kortix']);
    expect(rows.map((row) => row.querySelector('[data-inline-meta-item]')?.textContent)).toEqual(['writer', 'Example Person', 'Import']);
  });

  test("an open version row shows the message's body under its subject", async () => {
    await mount(<FileHistoryPopoverContent filePath="agents/writer.md" onClose={() => {}} />, historySource(VERSIONS.map(historyEntry)));
    const row = byText('li', 'Sharpen the writer');
    expect(row.textContent).not.toContain('Ask for short sentences');
    await act(async () => row.querySelector<HTMLElement>('button[aria-expanded]')!.click());
    expect(byText('li', 'Sharpen the writer').textContent).toContain('Ask for short sentences, one idea per line.');
  });

  test('a git commit row stays as before: no body, no mark', async () => {
    const commit: GitCommit = {
      hash: GIT_SHA,
      shortHash: GIT_SHA.slice(0, 7),
      author: 'Example Person',
      authorEmail: 'person@example.test',
      date: AT(10),
      timestamp: Date.parse(AT(10)),
      subject: 'initial',
      body: 'A git body line.',
    };
    await mount(<FileHistoryPopoverContent filePath="agents/writer.md" onClose={() => {}} />, historySource([commit]));
    await act(async () => byText('li', 'initial').querySelector<HTMLElement>('button[aria-expanded]')!.click());
    expect(byText('li', 'initial').textContent).not.toContain('A git body line.');
    expect(authorMark(byText('li', 'initial'))).toBe('none');
  });
});

describe('version history panel', () => {
  test("each row's avatar slot shows the author's kind: an agent's pixel mark, the Kortix logo, a person's avatar", async () => {
    queryClient.setQueryData(commitKeys.list('p1', 'main', 50, 0), { ref: 'main', path: null, commits: VERSIONS.map(logEntry), hasMore: false });
    await mount(<CheckpointsPanel open onClose={() => {}} />);
    expect(VERSIONS.map((v) => authorMark(byText('button', v.subject)))).toEqual(['agent', 'avatar', 'kortix']);
  });
});

describe('version detail dialog', () => {
  const detail = (entry: ProjectCommit): ProjectCommitDetail => ({ ...entry, files: [] });
  /** The dialog's author chip: the element that carries the author's name as its hint. */
  const authorChip = (name: string) => byText('span[title]', name);

  test('a version names its author without an empty email, marks an agent, and names no branch', async () => {
    queryClient.setQueryData(commitKeys.detail('p1', V(2)), detail(logEntry(VERSIONS[1])));
    await mount(<CheckpointDetailDialog sha={V(2)} onClose={() => {}} />);
    expect(authorChip('Example Person').getAttribute('title')).toBe('Example Person');
    expect(document.body.querySelectorAll('span[title^="Version:"]').length).toBe(0);
    await act(async () => root?.unmount());

    queryClient.setQueryData(commitKeys.detail('p1', V(3)), detail(logEntry(VERSIONS[0])));
    await mount(<CheckpointDetailDialog sha={V(3)} onClose={() => {}} />);
    expect(authorMark(authorChip('writer'))).toBe('agent');
  });

  test('a git commit keeps its branch chip and its author <email> hint', async () => {
    queryClient.setQueryData(commitKeys.detail('p1', GIT_SHA), detail(GIT_COMMIT));
    await mount(<CheckpointDetailDialog sha={GIT_SHA} onClose={() => {}} />);
    expect(authorChip('Example Person').getAttribute('title')).toBe('Example Person <person@example.test>');
    expect(authorMark(authorChip('Example Person'))).toBe('avatar');
    expect(document.body.querySelector('span[title="Version: main"]')?.textContent).toBe('main');
  });

  test('while a version loads, its title carries the label the history rows show', async () => {
    await mount(<CheckpointDetailDialog sha={V(4)} onClose={() => {}} />);
    const dialog = document.body.querySelector('[role="dialog"]');
    const title = document.getElementById(dialog?.getAttribute('aria-labelledby') ?? '');
    expect(title?.textContent?.trim().split(/\s+/).at(-1)).toBe('vc_0000004');
  });
});

describe('version selector', () => {
  test('a workspace served from its config volume offers no branch to pick', async () => {
    seedWorkspace(true, 'config_volume');
    await mount(<VersionSelector />);
    await settle();
    expect(container.querySelectorAll('button').length).toBe(0);
  });

  test('a git workspace keeps its branch picker', async () => {
    seedWorkspace(false, 'git');
    await mount(<VersionSelector />);
    await settle();
    expect(container.querySelector('button')?.textContent).toContain('main');
  });

  test('the flag on before the volume holds a version: git answers, so the branch picker stays', async () => {
    seedWorkspace(true, 'git');
    await mount(<VersionSelector />);
    await settle();
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/workspaces/p1/files?'))).toBe(true);
    expect(container.querySelector('button')?.textContent).toContain('main');
  });
});

describe('history through the fetch path', () => {
  test("a raw history entry with author_kind 'agent' reaches its row as the agent's pixel mark", async () => {
    answers['/workspaces/p1/files/history'] = { path: 'agents/writer.md', ref: 'main', hasMore: false, commits: [logEntry(VERSIONS[0])] };
    await mount(<FileHistoryPopoverContent filePath="agents/writer.md" onClose={() => {}} />, gitRefExplorerSource);
    await settle();
    expect(authorMark(byText('li', VERSIONS[0].subject))).toBe('agent');
  });
});
