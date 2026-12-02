/**
 * The composer's dictation keeps the recording until its words are in the
 * composer (KRTX-5331). A minute of speech that fails to transcribe (no
 * network, a server error, a closed screen, a phone that locks) stays on the
 * phone, and the composer offers it again: Retry sends the same clip, Discard
 * deletes it. These doubles stand in for the native recorder, the file system
 * and the SDK upload; the hook under test is the real one.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as Record<string, unknown>).__DEV__ = true;

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const DOCS = 'file:///docs/';
const CLIP_DIR = `${DOCS}ExpoAudio/`;

// ── Files: one map of path → bytes for the whole phone ──────────────────────
const files = new Map<string, number>();
mock.module('expo-file-system/legacy', () => ({
  documentDirectory: DOCS,
  getInfoAsync: async (uri: string) => ({
    exists: files.has(uri) || [...files.keys()].some((path) => path.startsWith(uri)),
    size: files.get(uri),
  }),
  readDirectoryAsync: async (dir: string) =>
    [...files.keys()].filter((path) => path.startsWith(dir)).map((path) => path.slice(dir.length)),
  deleteAsync: async (uri: string) => {
    files.delete(uri);
  },
}));

// ── The native recorder: writes a file per take, `durationMillis` is the take's length ──
let takeMillis = 0;
let takes = 0;
const recorder = {
  uri: null as string | null,
  stops: 0,
  async prepareToRecordAsync(options?: { directory?: string; fileName?: string; extension?: string }) {
    takes += 1;
    const dir = options?.directory === 'document' ? CLIP_DIR : 'file:///cache/ExpoAudio/';
    this.uri = `${dir}${options?.fileName ?? `recording-${takes}`}${options?.extension ?? '.m4a'}`;
  },
  record() {
    if (this.uri) files.set(this.uri, 0);
  },
  async stop() {
    this.stops += 1;
    // About 480 KB a minute (mono AAC 64 kb/s).
    if (this.uri) files.set(this.uri, Math.round((takeMillis / 60_000) * 480_000));
  },
  getStatus() {
    return { durationMillis: takeMillis, metering: -20, url: this.uri };
  },
};
mock.module('expo-audio', () => ({
  AudioQuality: { HIGH: 96 },
  IOSOutputFormat: { MPEG4AAC: 'aac ' },
  getRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
  requestRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
  setAudioModeAsync: async () => {},
  useAudioRecorder: () => recorder,
}));

// ── Expo's file object (`expo-file-system`): what `expo/fetch` sends as a form part ──
class ExpoFile {
  constructor(readonly uri: string) {}
  get type() {
    return 'audio/mp4';
  }
  async bytes() {
    return new Uint8Array(files.get(this.uri) ?? 0);
  }
  async arrayBuffer() {
    return (await this.bytes()).buffer;
  }
}
mock.module('expo-file-system', () => ({ File: ExpoFile }));

// ── The SDK upload: each call waits for the test to answer it ───────────────
type Upload = { uri: string; audio: unknown; resolve: (text: string) => void; reject: (error: unknown) => void; signal?: AbortSignal };
const uploads: Upload[] = [];
/** The nth upload the hook started; a missing one fails the test here. */
function upload(n: number): Upload {
  const started = uploads[n];
  if (!started) throw new Error(`upload ${n} never started`);
  return started;
}
mock.module('@kortix/sdk', () => ({
  getDictationInfo: async () => ({ available: true, credits_per_minute: 1, max_seconds: 600, max_bytes: 25 << 20 }),
  transcribeDictation: (_project: string, audio: { uri: string }, options: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      uploads.push({
        uri: audio.uri,
        audio,
        resolve: (text) => resolve({ text, seconds: takeMillis / 1000, credits: 1 }),
        reject,
        signal: options.signal,
      });
      options.signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))
      );
    }),
}));
mock.module('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { available: true, credits_per_minute: 1, max_seconds: 600, max_bytes: 25 << 20 } }),
}));
mock.module('react-native-reanimated', () => ({
  useSharedValue: <T,>(value: T) => React.useRef({ value }).current,
}));

const appStateListeners = new Set<(state: string) => void>();
mock.module('react-native', () => ({
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Linking: { openSettings: async () => {} },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
  },
}));
mock.module('expo-router', () => ({ router: { push: () => {} } }));

const toasts: Array<{ kind: string; message: string; action?: { label: string; onPress: () => void } }> = [];
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({
    error: (message: string, options?: { action?: { label: string; onPress: () => void } }) =>
      toasts.push({ kind: 'error', message, action: options?.action }),
    info: (message: string) => toasts.push({ kind: 'info', message }),
  }),
}));
let persistFailure = false;
let pausePersist = false;
let releasePersist: (() => void) | undefined;
let currentDraftKey = 'synthetic-draft';
const persistedDrafts: string[] = [];
const persistedConsumed = new Set<string>();
mock.module('@/stores/composer-draft-store', () => ({
  isDictationConsumed: async (uri: string) => persistedConsumed.has(uri),
  persistDictationDraft: async (_key: string, text: string, uri: string) => {
    if (persistFailure) throw new Error('Disk full');
    persistedDrafts.push(text);
    persistedConsumed.add(uri);
    if (pausePersist) await new Promise<void>((resolve) => { releasePersist = resolve; });
  },
}));
let currentUser: string | null = USER;
mock.module('@/contexts', () => ({ useAuthContext: () => ({ user: currentUser ? { id: currentUser } : null }) }));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: () => {}, selection: () => {}, success: () => {}, error: () => {} },
}));
mock.module('@/lib/sounds', () => ({ resetAudioMode: () => {} }));
mock.module('@/lib/logger', () => ({ log: { warn: () => {}, log: () => {}, error: () => {} } }));

type Dictation = import('./useDictation').Dictation;
let useDictation: typeof import('./useDictation').useDictation;
let clips: typeof import('@/lib/session/dictation-clips');

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useDictation } = await import('./useDictation'));
  clips = await import('@/lib/session/dictation-clips');
});

let tree: ReactTestRenderer | undefined;
let dictation: Dictation;
let draft = '';
/** What was on disk each time the composer received words. */
const onDiskAtInsert: number[] = [];

function Host() {
  dictation = useDictation({
    value: draft,
    onChangeText: (text) => {
      onDiskAtInsert.push(files.size);
      draft = text;
    },
    projectId: PROJECT,
    draftKey: currentDraftKey,
  });
  return null;
}

const flush = () => act(async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
});

async function mount() {
  await act(async () => {
    tree = create(React.createElement(Host));
  });
  await flush();
}

async function unmount() {
  await act(async () => tree?.unmount());
  tree = undefined;
  await flush();
}

/** Record a take of `millis`, then tap Done: the upload starts. */
async function recordAndFinish(millis: number) {
  await act(async () => dictation.start());
  await flush();
  expect(dictation.state).toBe('listening');
  takeMillis = millis;
  await act(async () => dictation.finish());
  await flush();
}

const networkDown = () => Object.assign(new TypeError('Network request failed'), { name: 'TypeError' });

afterEach(async () => {
  await unmount();
  files.clear();
  uploads.length = 0;
  toasts.length = 0;
  onDiskAtInsert.length = 0;
  appStateListeners.clear();
  draft = '';
  takeMillis = 0;
  recorder.uri = null;
  recorder.stops = 0;
  currentUser = USER;
  persistFailure = false;
  pausePersist = false;
  releasePersist = undefined;
  currentDraftKey = "synthetic-draft";
  persistedDrafts.length = 0;
  persistedConsumed.clear();
});

describe('useDictation keeps the recording until its words are in the composer', () => {
  test('a 61 s take transcribes into the composer, and the clip is deleted only after the words landed', async () => {
    await mount();
    await recordAndFinish(61_000);
    expect(uploads).toHaveLength(1);
    const clip = upload(0).uri;
    // Recorded into the document directory (never purged by iOS), under this user and workspace.
    expect(clip.startsWith(`${CLIP_DIR}dictation-${USER}-${PROJECT}-`)).toBe(true);
    expect(files.get(clip)).toBeGreaterThan(480_000);

    await act(async () => upload(0).resolve('a minute of synthetic speech'));
    await flush();

    expect(draft).toBe('a minute of synthetic speech');
    expect(onDiskAtInsert).toEqual([1]);
    expect(files.has(clip)).toBe(false);
    expect(dictation.pending).toEqual([]);
  });

  test('the clip is uploaded as an Expo file that expo/fetch can send, never as a React Native uri part', async () => {
    // expo/fetch (Expo SDK 56+) throws "Unsupported FormDataPart implementation"
    // for a `{ uri, name, type }` part: before this, no take reached the server.
    await mount();
    await recordAndFinish(15_000);
    const sent = upload(0).audio;
    expect(sent).toBeInstanceOf(ExpoFile);
    expect((sent as ExpoFile).uri).toBe(upload(0).uri);
    expect((sent as ExpoFile).uri.startsWith(`${CLIP_DIR}dictation-${USER}-${PROJECT}-`)).toBe(true);
  });

  test('a network failure keeps the clip; Retry, long after the toast is gone, sends the same clip and inserts once', async () => {
    await mount();
    await recordAndFinish(75_000);
    const clip = upload(0).uri;
    await act(async () => upload(0).reject(networkDown()));
    await flush();

    expect(toasts.at(-1)?.message).toBe('Dictation failed. Check your connection and try again.');
    expect(files.has(clip)).toBe(true);
    // The composer offers it without the toast.
    expect(dictation.pending).toEqual([clip]);
    expect(dictation.active).toBe(false);

    // A double tap starts one upload.
    await act(async () => {
      dictation.retry(clip);
      dictation.retry(clip);
    });
    await flush();
    expect(uploads).toHaveLength(2);
    expect(upload(1).uri).toBe(clip);

    await act(async () => upload(1).resolve('recovered words'));
    await flush();
    expect(draft).toBe('recovered words');
    expect(files.has(clip)).toBe(false);
    expect(dictation.pending).toEqual([]);
  });

  test('a draft switch in the same workspace does not receive prior draft words', async () => {
    await mount();
    await recordAndFinish(61_000);
    currentDraftKey = 'different-session-draft';
    await act(async () => tree!.update(React.createElement(Host)));
    await act(async () => upload(0).resolve('prior session words'));
    await flush();
    expect(draft).toBe('');
    expect(dictation.active).toBe(false);
  });

  test('a draft switch during pending persistence releases the session', async () => {
    await mount();
    await recordAndFinish(61_000);
    pausePersist = true;
    await act(async () => upload(0).resolve('old draft words'));
    await flush();
    currentDraftKey = 'new-draft';
    await act(async () => tree!.update(React.createElement(Host)));
    pausePersist = false;
    await act(async () => releasePersist?.());
    await flush();
    expect(dictation.active).toBe(false);
  });

  test('typing while persistence is pending is not overwritten', async () => {
    await mount();
    await recordAndFinish(61_000);
    pausePersist = true;
    await act(async () => upload(0).resolve('dictated words'));
    await flush();
    draft = 'typed during save';
    await act(async () => tree!.update(React.createElement(Host)));
    pausePersist = false;
    await act(async () => releasePersist?.());
    await flush();
    expect(draft).toBe('typed during save dictated words');
    expect(persistedDrafts.at(-1)).toBe(draft);
  });

  test('Cancel while the returned words are being saved does not lose them', async () => {
    await mount();
    await recordAndFinish(61_000);
    pausePersist = true;
    await act(async () => upload(0).resolve('words being saved'));
    await flush();
    await act(async () => dictation.cancel());
    pausePersist = false;
    await act(async () => releasePersist?.());
    await flush();
    expect(draft).toBe('words being saved');
    expect(files.has(upload(0).uri)).toBe(false);
    expect(dictation.pending).toEqual([]);
  });

  test('failed draft persistence keeps audio and does not insert unpersisted words', async () => {
    await mount();
    await recordAndFinish(61_000);
    persistFailure = true;
    await act(async () => upload(0).resolve('words to keep'));
    await flush();
    expect(draft).toBe('');
    expect(files.has(upload(0).uri)).toBe(true);
    expect(dictation.pending).toEqual([upload(0).uri]);
  });

  test('two mounted composers cannot upload the same clip concurrently', async () => {
    const clip = `${CLIP_DIR}dictation-${USER}-${PROJECT}-two-host.m4a`;
    files.set(clip, 480_000);
    await mount();
    const first = dictation;
    let secondTree: ReactTestRenderer | undefined;
    await act(async () => { secondTree = create(React.createElement(Host)); });
    const second = dictation;
    await act(async () => { first.retry(clip); second.retry(clip); });
    await flush();
    expect(uploads).toHaveLength(1);
    await act(async () => upload(0).resolve('one upload'));
    await flush();
    await act(async () => second.retry(clip));
    await flush();
    expect(uploads).toHaveLength(1);
    await act(async () => secondTree?.unmount());
  });

  test('an empty saved file is not sent for transcription', async () => {
    const clip = `${CLIP_DIR}dictation-${USER}-${PROJECT}-empty.m4a`;
    files.set(clip, 0);
    await mount();
    await act(async () => dictation.retry(clip));
    await flush();
    expect(uploads).toHaveLength(0);
    expect(dictation.pending).toEqual([clip]);
  });

  test('a stale Retry after success cannot replay the consumed clip', async () => {
    await mount();
    await recordAndFinish(61_000);
    const clip = upload(0).uri;
    await act(async () => upload(0).resolve('once'));
    await flush();
    await act(async () => dictation.retry(clip));
    await flush();
    expect(uploads).toHaveLength(1);
    expect(draft).toBe('once');
  });

  test('a missing saved file is not uploaded or removed from recovery', async () => {
    await mount();
    await recordAndFinish(61_000);
    const clip = upload(0).uri;
    await act(async () => upload(0).reject(networkDown()));
    await flush();
    files.delete(clip);
    await act(async () => dictation.retry(clip));
    await flush();
    expect(uploads).toHaveLength(1);
    expect(dictation.pending).toEqual([clip]);
  });

  test('a foreign clip cannot be retried through a stale callback', async () => {
    await mount();
    await act(async () => dictation.retry(`${CLIP_DIR}dictation-${OTHER_USER}-${PROJECT}-1.m4a`));
    await flush();
    expect(uploads).toHaveLength(0);
  });

  test('a server error and a timeout keep the clip too', async () => {
    await mount();
    await recordAndFinish(30_000);
    await act(async () => upload(0).reject(Object.assign(new Error('Bad gateway'), { status: 502 })));
    await flush();
    await recordAndFinish(30_000);
    await act(async () => upload(1).reject(Object.assign(new Error('Request timed out after 120s'), { code: 'TIMEOUT' })));
    await flush();
    expect(dictation.pending).toEqual([upload(0).uri, upload(1).uri]);
    expect(upload(0).uri).not.toBe(upload(1).uri);
    expect(files.size).toBe(2);
  });

  test('a failed clip survives closing the screen: the next composer offers it, and Retry lands it', async () => {
    await mount();
    await recordAndFinish(65_000);
    const clip = upload(0).uri;
    await act(async () => upload(0).reject(networkDown()));
    await flush();
    await unmount();

    await mount();
    expect(dictation.pending).toEqual([clip]);
    await act(async () => dictation.retry(clip));
    await flush();
    await act(async () => upload(1).resolve('after a relaunch'));
    await flush();
    expect(draft).toBe('after a relaunch');
    expect(files.has(clip)).toBe(false);
  });

  test('closing the screen while the clip uploads keeps it for the next composer', async () => {
    await mount();
    await recordAndFinish(90_000);
    const clip = upload(0).uri;
    await unmount();
    expect(upload(0).signal?.aborted).toBe(true);
    expect(files.has(clip)).toBe(true);

    await mount();
    expect(dictation.pending).toEqual([clip]);
  });

  test('the app leaving the foreground mid-take stops the recorder and sends the clip', async () => {
    await mount();
    await act(async () => dictation.start());
    await flush();
    takeMillis = 62_000;
    await act(async () => {
      for (const listener of appStateListeners) listener('background');
    });
    await flush();
    expect(recorder.stops).toBe(1);
    expect(uploads).toHaveLength(1);
    // Back in the foreground, the upload failed: the clip waits.
    await act(async () => upload(0).reject(networkDown()));
    await flush();
    expect(dictation.pending).toEqual([upload(0).uri]);
  });

  test('Discard deletes the kept clip', async () => {
    await mount();
    await recordAndFinish(20_000);
    const clip = upload(0).uri;
    await act(async () => upload(0).reject(networkDown()));
    await flush();
    await act(async () => dictation.discard(clip));
    await flush();
    expect(files.has(clip)).toBe(false);
    expect(dictation.pending).toEqual([]);
  });

  test('Cancel while recording drops the take; Cancel while uploading keeps it', async () => {
    await mount();
    await act(async () => dictation.start());
    await flush();
    const dropped = recorder.uri;
    await act(async () => dictation.cancel());
    await flush();
    expect(files.has(dropped!)).toBe(false);
    expect(uploads).toHaveLength(0);

    await recordAndFinish(40_000);
    const clip = upload(0).uri;
    await act(async () => dictation.cancel());
    await flush();
    expect(upload(0).signal?.aborted).toBe(true);
    expect(files.has(clip)).toBe(true);
    expect(dictation.pending).toEqual([clip]);
  });

  test("another user's or workspace's clip is never offered", async () => {
    files.set(`${CLIP_DIR}dictation-${OTHER_USER}-${PROJECT}-1.m4a`, 1);
    files.set(`${CLIP_DIR}dictation-${USER}-44444444-4444-4444-8444-444444444444-2.m4a`, 1);
    files.set(`${CLIP_DIR}recording-video.m4a`, 1);
    await mount();
    expect(dictation.pending).toEqual([]);
  });
});

describe('dictation clips on disk', () => {
  test('kept clips list oldest first', () => {
    const names = [
      `dictation-${USER}-${PROJECT}-300.m4a`,
      `dictation-${USER}-${PROJECT}-20.m4a`,
      `dictation-${OTHER_USER}-${PROJECT}-10.m4a`,
    ];
    expect(clips.clipsOf(names, USER, PROJECT)).toEqual([
      `${CLIP_DIR}dictation-${USER}-${PROJECT}-20.m4a`,
      `${CLIP_DIR}dictation-${USER}-${PROJECT}-300.m4a`,
    ]);
  });

  test("sign-out deletes every user's dictation clips and nothing else", async () => {
    files.set(`${CLIP_DIR}dictation-${USER}-${PROJECT}-1.m4a`, 1);
    files.set(`${CLIP_DIR}dictation-${OTHER_USER}-${PROJECT}-2.m4a`, 1);
    files.set(`${CLIP_DIR}recording-video.m4a`, 1);
    await clips.removeAllClips();
    expect([...files.keys()]).toEqual([`${CLIP_DIR}recording-video.m4a`]);
  });
});
