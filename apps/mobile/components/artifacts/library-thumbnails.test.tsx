/**
 * Library row previews (KRTX-5421): the real `ArtifactsPage` and its real
 * thumbnails, slots and content rules. The WebView, the list and the UI
 * primitives are host stubs; the list reports which rows are on screen the
 * way `FlatList` does (`onViewableItemsChanged`).
 */
import { afterEach, beforeAll, beforeEach, expect, jest, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Props {
  children?: React.ReactNode;
  [key: string]: unknown;
}
const host =
  (name: string) =>
  ({ children, ...props }: Props) =>
    React.createElement(name, props, children);
const Pass = ({ children }: Props) => <>{children}</>;
const Empty = () => null;
const noop = () => {};

const view = (id: string, name: string) => ({
  artifact_id: id,
  title: name,
  type: name.endsWith('.md') ? 'doc' : 'html',
  entry: name,
  updated_at: '2026-12-01T00:00:00Z',
  view_url: `https://api.example.test/v1/artifacts/s/token-${id}/`,
});
let artifacts: Array<ReturnType<typeof view>> = [];
let apps: Array<Record<string, unknown>> = [];
let viewable: ((info: { viewableItems: Array<{ key: string }> }) => void) | undefined;
let listRefresh: (() => Promise<unknown>) | undefined;
let listEmptyLabel: string | null | undefined;
let folders: Array<{ folder_id: string; name: string }> = [];

const platform = { OS: 'ios' };
mock.module('react-native', () => ({
  View: host('view'),
  Platform: platform,
  BackHandler: { addEventListener: () => ({ remove: noop }) },
  StyleSheet: { absoluteFill: { position: 'absolute' } },
}));
mock.module('react-native-webview', () => ({
  WebView: (props: Props) => React.createElement('webview', { ...props, testID: 'frame' }),
}));
/** What the next Skia capture reads back: 4 channels a pixel. */
let capturedPixels = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
mock.module('@shopify/react-native-skia', () => ({
  makeImageFromView: async () => ({
    readPixels: () => capturedPixels,
    encodeToBase64: () => 'UE5H',
    dispose: noop,
  }),
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('expo-router', () => ({ useIsFocused: () => true }));
mock.module('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: apps,
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: async () => {},
  }),
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: () => ({ enabled: true, isLoading: false }),
  useArtifactFolders: () => ({ data: [], isSuccess: true }),
  useArtifacts: () => ({
    data: artifacts,
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: async () => {},
  }),
  useAppAccess: (_project: string, appId: string, options: { session: boolean }) => ({
    session: options.session
      ? { data: { url: `https://${appId}.apps.example.test/` }, isError: false }
      : {},
  }),
}));
mock.module('@/components/artifacts/ArtifactActionsSheet', () => ({ ArtifactActionsSheet: Empty }));
mock.module('@/components/artifacts/artifact-folders', () => ({
  ArtifactFolderGlyph: Empty,
  folderChildren: () => folders,
}));
mock.module('@/components/kortix/page-content', () => ({ PageContent: Pass }));
mock.module('@/components/kortix/page-header', () => ({ PageHeader: Empty }));
mock.module('@/components/kortix/page-list', () => ({
  PageList: <T,>({
    data,
    renderItem,
    keyExtractor,
    onViewableItemsChanged,
    onRefresh,
    emptyLabel,
  }: {
    emptyLabel?: string | null;
    data: readonly T[];
    renderItem: (item: T, index: number) => React.ReactNode;
    keyExtractor: (item: T) => string;
    onViewableItemsChanged: NonNullable<typeof viewable>;
    onRefresh: NonNullable<typeof listRefresh>;
  }) => {
    viewable = onViewableItemsChanged;
    listRefresh = onRefresh;
    listEmptyLabel = emptyLabel;
    return (
      <>
        {data.map((item, index) => (
          <React.Fragment key={keyExtractor(item)}>{renderItem(item, index)}</React.Fragment>
        ))}
      </>
    );
  },
}));
mock.module('@/components/kortix/search-list-header', () => ({ SearchListHeader: Empty }));
mock.module('@/components/kortix/bottom-search-bar', () => ({
  BottomSearchBar: Empty,
  useBottomSearchInset: () => 0,
  usesBottomSearch: () => true,
}));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: Pass,
  LIQUID_GLASS_AVAILABLE: false,
}));
mock.module('@/components/kortix/pinned-bar', () => ({
  PinnedBar: Pass,
  usePinnedBarInset: () => 0,
}));
mock.module('@/components/kortix/header-button', () => ({
  HEADER_BUTTON_SIZE: 'icon',
  HEADER_ICON_SIZE: 20,
}));
mock.module('@/components/kortix/native-select', () => ({ NativeSelect: Empty }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: Pass,
  SettingsGroupItem: Pass,
  SettingsRow: ({ leading, label, ...rest }: { leading: React.ReactNode; label: string }) =>
    React.createElement('row', { ...rest, label, testID: 'row' }, leading),
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: noop }) }));
mock.module('@/components/ui/button', () => ({ Button: Pass }));
mock.module('@/components/ui/icon', () => ({
  Icon: ({ as }: { as: { glyph: string } }) => React.createElement('glyph', { glyph: as.glyph }),
}));
mock.module('@/components/ui/text', () => ({ Text: Pass }));
const icon = (name: string) => Object.assign(() => null, { glyph: name });
mock.module('@/lib/icons', () => ({
  AppWindowIcon: icon('app'),
  BooksIcon: icon('books'),
  BrowserIcon: icon('page'),
  CaretDownIcon: icon('caret'),
  DotsThreeIcon: icon('dots'),
  FilePdfIcon: icon('pdf'),
  FileTextIcon: icon('doc'),
  HashIcon: icon('canvas'),
  PresentationChartIcon: icon('slides'),
  TableIcon: icon('sheet'),
  XIcon: icon('x'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: Empty }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: noop, selection: noop } }));
mock.module('@/lib/projects/hooks', () => ({
  projectKeys: { apps: (id: string) => ['apps', id] },
}));
mock.module('@/lib/ui/format', () => ({ formatRelativeTime: () => '1h' }));
mock.module('@/lib/utils/open-link', () => ({ openLink: async () => {} }));
mock.module('@/lib/ui/use-debounced-value', () => ({
  useDebouncedValue: (value: string) => value,
}));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { background: 'white' } } }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' }));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (url: string) => url }));
mock.module('@/stores/artifact-chat-store', () => ({
  useArtifactChatStore: { getState: () => ({ attach: noop }) },
}));
mock.module('@/stores/artifact-viewer-store', () => ({
  useArtifactViewerStore: { getState: () => ({ open: noop }) },
}));

let ArtifactsPage: typeof import('./ArtifactsPage').ArtifactsPage;
let tree: ReactTestRenderer;

beforeAll(async () => {
  ({ ArtifactsPage } = await import('./ArtifactsPage'));
});
beforeEach(() => {
  platform.OS = 'ios';
  folders = [];
  artifacts = [
    view('doc-1', 'index.md'),
    view('page-1', 'index.html'),
    view('pdf-1', 'report.pdf'),
    view('doc-2', 'notes.md'),
    view('doc-3', 'plan.md'),
  ];
  apps = [
    {
      app_id: 'app-1',
      name: 'Synthetic app',
      updated_at: '2026-11-01T00:00:00Z',
      viewer_can_access: true,
      active_deployment_id: 'dep-1',
      desired_state: 'running',
      hosting_type: 'static',
      capabilities: ['preview'],
      url: 'https://app-1.apps.example.test/',
      external_url: null,
    },
  ];
});
afterEach(async () => {
  await act(async () => tree.unmount());
});

async function mount() {
  await act(async () => {
    tree = create(<ArtifactsPage projectId="project-1" onNewChat={noop} />);
  });
}
async function onScreen(...keys: string[]) {
  await act(async () => viewable?.({ viewableItems: keys.map((key) => ({ key })) }));
}
const row = (label: string) =>
  tree.root.find((node) => node.props.testID === 'row' && node.props.label === label);
const tile = (label: string) =>
  row(label).find((node) => node.props.testID === 'library-thumbnail');
const frame = (label: string): ReactTestInstance | undefined =>
  row(label).findAll((node) => node.props.testID === 'frame')[0];
/** The frame of a row that must have one. */
function mounted(label: string): ReactTestInstance {
  const found = frame(label);
  if (!found) throw new Error(`no preview frame in the row ${label}`);
  return found;
}
/** The kind glyph inside a tile. */
const glyph = (node: ReactTestInstance) =>
  node.find((child) => typeof child.props.glyph === 'string').props.glyph;
async function post(label: string, data: string) {
  await act(async () => frame(label)?.props.onMessage({ nativeEvent: { data } }));
}

test('every row leads with a fixed tile holding its kind glyph, and off-screen rows load nothing', async () => {
  artifacts.push({ ...view('canvas-1', 'Planning canvas'), type: 'canvas' });
  await mount();
  const glyphs = ['index.md', 'index.html', 'report.pdf', 'Planning canvas', 'Synthetic app'].map((label) =>
    glyph(tile(label))
  );
  expect(glyphs).toEqual(['doc', 'page', 'pdf', 'canvas', 'app']);
  expect(tile('index.md').props.style).toEqual({ width: 56, aspectRatio: 1.6 });
  expect(tree.root.findAll((node) => node.props.testID === 'frame')).toHaveLength(0);
});

test('an App with an icon shows it in its tile instead of the App glyph, and the glyph again when it fails to load', async () => {
  apps = [{ ...apps[0], icon_url: 'https://api.example.test/v1/apps/icons/token-1' }];
  await mount();
  const image = tile('Synthetic app').find((node) => node.props.testID === 'library-app-icon');
  expect(image.props.source).toEqual({ uri: 'https://api.example.test/v1/apps/icons/token-1' });
  expect(tile('Synthetic app').findAll((node) => typeof node.props.glyph === 'string')).toHaveLength(0);
  await act(async () => image.props.onError());
  expect(glyph(tile('Synthetic app'))).toBe('app');
  expect(tile('Synthetic app').findAll((node) => node.props.testID === 'library-app-icon')).toHaveLength(0);
});

test('rows on screen load at most three previews at once, hidden until their page has drawn', async () => {
  await mount();
  await onScreen('doc-1', 'page-1', 'pdf-1', 'doc-2', 'doc-3', 'app:app-1');
  // A PDF never frames; doc-3 and the App wait for a slot.
  expect(
    ['index.md', 'index.html', 'report.pdf', 'notes.md', 'plan.md', 'Synthetic app'].map(
      (l) => !!frame(l)
    )
  ).toEqual([true, true, false, true, false, false]);
  const doc = mounted('index.md');
  expect(doc.props.source).toEqual({ uri: 'https://api.example.test/v1/artifacts/s/token-doc-1/' });
  expect(doc.props.incognito).toBe(true);
  expect(doc.props.style.opacity).toBe(0);
  // The glyph stays under the frame: the tile never changes size.
  expect(glyph(tile('index.md'))).toBe('doc');

  await post('index.md', 'content');
  expect(mounted('index.md').props.style.opacity).toBe(1);
  // Its slot goes to the next row on screen.
  expect(!!frame('plan.md')).toBe(true);
  expect(!!frame('Synthetic app')).toBe(false);

  await post('index.html', 'content');
  const app = mounted('Synthetic app');
  expect(app.props.source).toEqual({ uri: 'https://app-1.apps.example.test/' });
  expect(app.props.incognito).toBe(false);
});

test('an empty page keeps its glyph until a pull to refresh; a row that leaves the screen drops its frame', async () => {
  await mount();
  await onScreen('doc-1', 'page-1');
  await post('index.html', 'empty');
  expect(frame('index.html')).toBeUndefined();
  expect(glyph(tile('index.html'))).toBe('page');

  await onScreen('page-1');
  expect(frame('index.md')).toBeUndefined();
  expect(frame('index.html')).toBeUndefined();

  await act(async () => {
    await listRefresh?.();
  });
  expect(!!frame('index.html')).toBe(true);
});

test('a frame refuses to leave its artifact page; only exact content messages count', async () => {
  await mount();
  await onScreen('doc-1');
  const guard: (request: { url: string; isTopFrame?: boolean }) => boolean =
    mounted('index.md').props.onShouldStartLoadWithRequest;
  expect(
    guard({ url: 'https://api.example.test/v1/artifacts/s/token-doc-1/', isTopFrame: true })
  ).toBe(true);
  expect(guard({ url: 'https://elsewhere.example.test/', isTopFrame: true })).toBe(false);
  expect(guard({ url: 'tel:123', isTopFrame: true })).toBe(false);
  await post('index.md', 'hello');
  expect(mounted('index.md').props.style.opacity).toBe(0);
});

// react-native-webview's Android `incognito` calls the process-wide
// `CookieManager.removeAllCookies`: one artifact preview mounting would sign
// out every App WebView. The content server's CSP sandbox isolates the page.
test('Android: artifact and App previews load side by side; no frame empties the shared cookie store', async () => {
  platform.OS = 'android';
  await mount();
  await onScreen('app:app-1', 'doc-1', 'page-1');
  const frames = ['Synthetic app', 'index.md', 'index.html'].map(mounted);
  expect(frames.map((f) => f.props.incognito)).toEqual([false, false, false]);
  // The artifact pages take no third-party cookie; the App frame keeps the Apps card's defaults.
  expect(frames.map((f) => f.props.thirdPartyCookiesEnabled)).toEqual([true, false, false]);
  await post('Synthetic app', 'content');
  expect(mounted('Synthetic app').props.style.opacity).toBe(1);
});

test('iOS: artifact and App previews load side by side, each artifact in its own incognito store', async () => {
  await mount();
  await onScreen('app:app-1', 'doc-1');
  expect(mounted('Synthetic app').props.incognito).toBe(false);
  expect(mounted('index.md').props.incognito).toBe(true);
});

/** Runs the capture timer and lets the capture's promises settle. */
async function capture() {
  await act(async () => {
    jest.advanceTimersByTime(300);
  });
  for (let i = 0; i < 5; i++) await act(async () => {});
}
const snapshot = (label: string) =>
  row(label).findAll((node) => node.props.testID === 'library-snapshot')[0];

test('a drawn page is captured once: the tile shows the picture, drops its frame, and loads nothing when it returns', async () => {
  jest.useFakeTimers();
  try {
    artifacts = [view('snap-1', 'snap.md'), view('snap-2', 'other.md')];
    await mount();
    await onScreen('snap-1');
    await post('snap.md', 'content');
    expect(mounted('snap.md').props.style.opacity).toBe(1);
    await capture();
    expect(frame('snap.md')).toBeUndefined();
    expect(snapshot('snap.md')?.props.source).toEqual({ source: { uri: 'data:image/png;base64,UE5H' } });
    // The glyph stays under the picture.
    expect(glyph(tile('snap.md'))).toBe('doc');

    await onScreen('snap-2');
    await onScreen('snap-1');
    expect(frame('snap.md')).toBeUndefined();
    expect(!!snapshot('snap.md')).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

test('a blank capture keeps the live frame', async () => {
  jest.useFakeTimers();
  capturedPixels = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]);
  try {
    artifacts = [view('blank-1', 'blank.md')];
    await mount();
    await onScreen('blank-1');
    await post('blank.md', 'content');
    await capture();
    expect(mounted('blank.md').props.style.opacity).toBe(1);
    expect(snapshot('blank.md')).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

test('a level with child folders and no loose items lists the folders, not an empty line', async () => {
  artifacts = [];
  apps = [];
  folders = [{ folder_id: 'folder-1', name: 'Reports' }];
  await mount();
  expect(listEmptyLabel).toBeNull();
  folders = [];
  await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
  expect(listEmptyLabel).toBe('library.empty');
});

test('an App row says when it cannot open, and opens in a browser', async () => {
  apps = [
    { ...apps[0], app_id: 'app-denied', name: 'Locked app', viewer_can_access: false },
    { ...apps[0], app_id: 'app-off', name: 'Stopped app', desired_state: 'stopped', hosting_type: 'container' },
    apps[0],
  ];
  await mount();
  expect([row('Locked app').props.value, row('Locked app').props.disabled]).toEqual(['No access', true]);
  expect(row('Stopped app').props.value).toBe('Suspended');
  expect([row('Synthetic app').props.value, row('Synthetic app').props.external]).toEqual(['1h', true]);
});
