/**
 * The missing-file gate on a drive-mount path.
 *
 * A path a session page reads under `/drives/…` whose file is gone from its
 * drive fails with 404 forever. The SDK's event stream invalidates every open
 * file query on each `file.edited` and at turn end, so one dead preview card
 * re-read the miss for as long as its session ran. These tests hold the
 * contract: the first read exhausts the sync retries; invalidations inside the suppress
 * window touch the file system again not at all; after the window they do;
 * both hooks consult one shared mark, so a success on either clears it while
 * it is still fresh (pinned with reads parked in flight on both hooks).
 */
import { ApiError } from '@kortix/sdk';
import { binaryBlobKeys, fileContentKeys } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const blobReads: string[] = [];
const textReads: string[] = [];
/** `dead`: every read throws missing file; `alive`: it succeeds. */
const behavior = new Map<string, 'dead' | 'alive'>();

const OK_TEXT = { type: 'text' as const, content: 'ok' };
const OK_BLOB = new Blob([new Uint8Array([1])], { type: 'application/octet-stream' });
const missingError = () => new ApiError('File or folder not found', { status: 404, code: 'not_found' });

/** A read parked before it starts so the test holds it in flight and settles it. */
type Parked = { succeed: () => void; fail: (error?: unknown) => void };
const parkedReads = new Map<string, Promise<{ ok: boolean; value: unknown }>>();
async function parkedOutcome(kind: 'text' | 'blob', path: string): Promise<{ ok: boolean; value: unknown }> {
  const promise = parkedReads.get(`${kind}|${path}`);
  if (!promise) return { ok: true, value: kind === 'text' ? OK_TEXT : OK_BLOB };
  parkedReads.delete(`${kind}|${path}`); // drained: a later re-read runs from the behavior map
  return await promise;
}
function park(kind: 'text' | 'blob', path: string): Parked {
  const key = `${kind}|${path}`;
  let resolve!: (r: { ok: boolean; value: unknown }) => void;
  const promise = new Promise<{ ok: boolean; value: unknown }>((res) => { resolve = res; });
  parkedReads.set(key, promise);
  return {
    succeed: () => resolve({ ok: true, value: kind === 'text' ? OK_TEXT : OK_BLOB }),
    fail: (error?: unknown) => resolve({ ok: false, value: error ?? missingError() }),
  };
}

const asBlob = (a: { ok: boolean; value: unknown }): Blob => {
  if (!a.ok) throw a.value;
  return a.value as Blob;
};
const asText = (a: { ok: boolean; value: unknown }) => {
  if (!a.ok) throw a.value;
  return a.value;
};

mock.module('../../../internal/files/runtime-files', () => ({
  readFile: async (path: string) => {
    textReads.push(path);
    if (parkedReads.has(`text|${path}`)) return asText(await parkedOutcome('text', path));
    if (behavior.get(path) === 'dead') throw missingError();
    return { type: 'text' as const, content: 'ok' };
  },
  readFileAsBlob: async (path: string) => {
    blobReads.push(path);
    if (parkedReads.has(`blob|${path}`)) return asBlob(await parkedOutcome('blob', path));
    if (behavior.get(path) === 'dead') throw missingError();
    return new Blob([new Uint8Array([1])], { type: 'application/octet-stream' });
  },
}));
mock.module('./use-server-health', () => ({
  useServerHealth: () => ({ parked: false }),
  useCurrentProject: () => ({}),
}));

const { setMissingFileClockForTests, clearMissingFileReadsForTests } = await import(
  '../../../internal/files/file-read-retry'
);
const { useFileContent } = await import('./use-file-content');
const { useBinaryBlob } = await import('./use-binary-blob');

/** `date` moves for the registry so a test never waits on the real clock. */
let date = 1_000_000;

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let queryClient: QueryClient;
const roots: ReactTestRenderer[] = [];
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;

beforeEach(() => {
  jest.useFakeTimers();
  blobState = undefined;
  contentError = undefined;
  behavior.clear();
  blobReads.length = 0;
  textReads.length = 0;
  parkedReads.clear();
  date = 1_000_000;
  setMissingFileClockForTests(() => date);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  win = new Window();
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  queryClient.clear();
  jest.useRealTimers();
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  saved.clear();
  clearMissingFileReadsForTests();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { jest.advanceTimersByTime(0); });
}

/** Run the real drive-sync retry loop: initial read plus 30 two-second retries. */
async function exhaustSyncRetries() {
  for (let retry = 0; retry < 30; retry++) {
    await act(async () => { jest.advanceTimersByTime(2_000); });
    await settle();
  }
}

async function mount(node: ReactNode) {
  let root: ReactTestRenderer | undefined;
  await act(async () => {
    root = create(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  roots.push(root!);
  await settle();
  return root!;
}

async function invalidateAll(reason: 'blob' | 'content') {
  await act(async () => {
    queryClient.invalidateQueries({ queryKey: reason === 'blob' ? binaryBlobKeys.all : fileContentKeys.all, type: 'active' });
  });
  await settle();
}

let blobState: { error: string | null; blob: Blob | null; isLoading: boolean } | undefined;
function BinaryProbe({ path, onState }: { path: string; onState: (state: { error: string | null; blob: Blob | null; isLoading: boolean }) => void }) {
  const q = useBinaryBlob(path);
  onState({ error: q.error, blob: q.blob, isLoading: q.isLoading });
  return null;
}

let contentError: unknown;
function ContentProbe({ path, onError }: { path: string; onError: (state: unknown) => void }) {
  const q = useFileContent(path);
  onError(q.error);
  return null;
}

const DEAD = '/drives/me/dead.png';
const DEAD_TEXT = '/drives/me/dead.txt';

test('a missing drive file exhausts sync retries; turn-end refetches stay silent in the window; a later one reads again', async () => {
  behavior.set(DEAD, 'dead');
  await mount(<BinaryProbe path={DEAD} onState={(s) => (blobState = s)} />);
  await exhaustSyncRetries();
  expect(blobReads).toEqual(Array(31).fill(DEAD));
  expect(blobState?.error).toBe('File or folder not found');

  // The SDK invalidates every open blob query at each file write and turn
  // end. Inside the window none of it may reach the file system.
  await invalidateAll('blob');
  await invalidateAll('blob');
  expect(blobReads).toEqual(Array(31).fill(DEAD));
  expect(blobState?.error).toBe('File or folder not found');

  // After the window the next invalidation reads again (the file may be back).
  await act(async () => { date += 5 * 60_000 + 1; });
  await invalidateAll('blob');
  await exhaustSyncRetries();
  expect(blobReads).toEqual(Array(62).fill(DEAD));
});

test('a missing text file exhausts sync retries; touch-again events re-read nothing until the window passes', async () => {
  behavior.set(DEAD_TEXT, 'dead');
  await mount(<ContentProbe path={DEAD_TEXT} onError={(s) => (contentError = s)} />);
  await exhaustSyncRetries();
  expect(textReads).toEqual(Array(31).fill(DEAD_TEXT));

  await invalidateAll('content');
  expect(textReads).toEqual(Array(31).fill(DEAD_TEXT));

  await act(async () => { date += 5 * 60_000 + 1; });
  await invalidateAll('content');
  await exhaustSyncRetries();
  expect(textReads).toEqual(Array(62).fill(DEAD_TEXT));
});

test('a marked miss stays silent after the file is back — the window, not the result, gates the re-read', async () => {
  behavior.set(DEAD, 'dead');
  await mount(<BinaryProbe path={DEAD} onState={(s) => (blobState = s)} />);
  await exhaustSyncRetries();
  expect(blobReads).toEqual(Array(31).fill(DEAD));

  // The file is back but the mark is fresh: the next invalidation is still
  // suppressed. (The clear only ever runs on a read that found the file, and
  // a suppressed refetch is not one — see the in-flight tests below.)
  behavior.set(DEAD, 'alive');
  await invalidateAll('blob');
  expect(blobReads).toEqual(Array(31).fill(DEAD));

  // After the window the next invalidation reads again; a success then lands,
  // and from there every invalidation reads through.
  await act(async () => { date += 5 * 60_000 + 1; });
  await invalidateAll('blob');
  expect(blobReads).toEqual([...Array(31).fill(DEAD), DEAD]);
  expect(blobState?.blob).not.toBeNull();

  await invalidateAll('blob');
  expect(blobReads).toEqual([...Array(31).fill(DEAD), DEAD, DEAD]);
});

const SHARED = '/drives/me/shared.txt';
test('both hooks consult one mark: a text miss fast-fails the binary read of the same path without touching it', async () => {
  behavior.set(SHARED, 'dead');
  await mount(<ContentProbe path={SHARED} onError={(s) => (contentError = s)} />);
  await exhaustSyncRetries();
  expect(textReads).toEqual(Array(31).fill(SHARED));

  await mount(<BinaryProbe path={SHARED} onState={(s) => (blobState = s)} />);
  expect(blobReads).toEqual([]);
  expect(blobState?.error).toBe('File or folder not found');
});

const LIVE = '/drives/me/later.png';
/**
 * The clear is load-bearing because `useBinaryBlob` and `useFileContent`
 * share the registry key `<serverUrl>|<path>`: a read parked in flight (it
 * started before any miss existed) that succeeds must unblock the other
 * hook's in-window refetch of the now-provably-live file. Both hooks get
 * one of these two tests; neither passes if either `clearMissingFileRead`
 * call is deleted from the hooks.
 */
test('a parked text read that succeeds clears the fresh mark — the binary hook reads the live file again in the window', async () => {
  const parkingText = park('text', LIVE);
  const parkingBlob = park('blob', LIVE);
  await mount(
    <>
      <ContentProbe path={LIVE} onError={(s) => (contentError = s)} />
      <BinaryProbe path={LIVE} onState={(s) => (blobState = s)} />
    </>,
  );
  expect(textReads).toEqual([LIVE]);
  expect(blobReads).toEqual([LIVE]);

  // Keep the path missing through every retry before the shared mark exists.
  behavior.set(LIVE, 'dead');
  parkingText.fail();
  await settle();
  expect(contentError).toBeNull();
  await exhaustSyncRetries();
  expect(textReads).toEqual(Array(31).fill(LIVE));
  expect(contentError instanceof Error && contentError.message).toBe('File or folder not found');

  // The blob read, never suppressed (it took flight before any miss),
  // succeeds: the clear must land on the shared mark.
  behavior.set(LIVE, 'alive');
  parkingBlob.succeed();
  await settle();

  await invalidateAll('blob');
  expect(blobReads).toEqual([LIVE, LIVE]);
  expect(blobState?.blob).not.toBeNull();
});

test('the same through the binary hook: its success clears, and the text hook reads again in the window', async () => {
  const parkingText = park('text', LIVE);
  const parkingBlob = park('blob', LIVE);
  await mount(
    <>
      <ContentProbe path={LIVE} onError={(s) => (contentError = s)} />
      <BinaryProbe path={LIVE} onState={(s) => (blobState = s)} />
    </>,
  );

  behavior.set(LIVE, 'dead');
  parkingBlob.fail();
  await settle();
  expect(blobState?.error).toBeNull();
  await exhaustSyncRetries();
  expect(blobReads).toEqual(Array(31).fill(LIVE));
  expect(blobState?.error).toBe('File or folder not found');

  behavior.set(LIVE, 'alive');
  parkingText.succeed();
  await settle();

  await invalidateAll('content');
  expect(textReads).toEqual([LIVE, LIVE]);
  expect(contentError).toBeNull();
});
