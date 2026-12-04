/**
 * KRTX-5413: the rendered transcript ends at the last turn plus the composer
 * clearance. The real `SessionPage` mounts with its imports stubbed; the test
 * plays the native layout pass (row and footer `onLayout`s, the list's
 * viewport, then the content size the rows and footer add up to) and reads
 * the offset the page settles at. Short and long transcripts, busy and idle:
 * no spacer below the newest turn, so a short chat stays at the top and a
 * long one rests with its last answer right above the composer.
 */
import { afterEach, beforeAll, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';
import { threadOf } from '@/lib/testing/session-log';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.requestAnimationFrame ??= (callback: FrameRequestCallback) => Number(setTimeout(() => callback(0), 0));
globalThis.cancelAnimationFrame ??= (id: number | null | undefined) => clearTimeout(id ?? undefined);

const VIEWPORT = 800;
const BOTTOM_INSET = 34;
const COMPOSER = 64;
// What the floating composer covers: its area, the safe area under it
// (`composerSafeAreaPadding`: the inset less the card's own 12pt) and the
// list's 12pt end gap.
const CLEARANCE = COMPOSER + (BOTTOM_INSET - 12) + 12;

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const Pass = ({ children }: HostProps) => <>{children}</>;
const noop = () => {};

// The list: rows through `renderItem`, then the footer; the page scrolls it
// through the ref.
const scrolls: number[] = [];
interface ListProps {
  data: { id: string }[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  ListFooterComponent?: React.ReactNode;
  ref?: React.Ref<unknown>;
  [prop: string]: unknown;
}
function FlatList({ data, renderItem, ListFooterComponent, ref, ...props }: ListProps) {
  React.useImperativeHandle(ref, () => ({
    scrollToOffset: ({ offset }: { offset: number }) => scrolls.push(offset),
    scrollToEnd: noop,
    scrollToIndex: noop,
  }));
  return React.createElement(
    'flat-list',
    props,
    data.map((item, index) => React.createElement('row', { key: item.id }, renderItem({ item, index }))),
    React.createElement('footer', null, ListFooterComponent),
  );
}

// Shared values are plain boxes; an animated style reads them when the test
// does, as the UI thread would.
const useAnimatedStyle = (fn: () => Record<string, unknown>) =>
  React.useMemo(() => new Proxy({}, { get: (_target, key) => (typeof key === 'string' ? fn()[key] : undefined) }), []);

let busy = false;
let thread: unknown = null;
const query = (data?: unknown) => ({ data, refetch: async () => ({ data }), isLoading: false });

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': {
    View: host('view'),
    FlatList,
    Platform: { OS: 'ios' },
    Animated: { Value: class {}, timing: () => ({ start: noop }) },
  },
  'react-native-reanimated': {
    default: { View: host('reanimated-view') },
    Easing: { bezier: () => noop },
    useAnimatedStyle,
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => React.useRef({ value }).current,
    withTiming: (value: unknown) => value,
  },
  'react-native-keyboard-controller': {
    // The pre-fix page subscribed to keyboard motion; kept so this file runs against it.
    KeyboardEvents: { addListener: () => ({ remove: noop }) },
    KeyboardGestureArea: Pass,
    useKeyboardHandler: noop,
    useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } }),
  },
  'react-native-safe-area-context': {
    useSafeAreaInsets: () => ({ top: 47, bottom: BOTTOM_INSET, left: 0, right: 0 }),
  },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@/lib/utils/theme': { THEME: { light: {}, dark: {} }, MOTION: { duration: { normal: 150, fast: 100 } }, withAlpha: (color: string) => color },
  'expo-router': { useRouter: () => ({}) },
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  '@/components/session/SessionRuntime': { useSessionRuntime: () => null },
  '@/contexts/SandboxContext': { useSandboxContext: () => ({ sandboxUrl: null }) },
  '@/contexts/AuthContext': { useAuthContext: () => ({}) },
  '@/components/kortix/toast-provider': { useToast: () => ({ error: noop }) },
  '@/hooks/useLiveUpdates': { useLiveUpdates: () => ({ paused: false, statusLabel: null }) },
  '@/lib/session/first-prompt-seed': { useThreadWithoutEchoedSeed: (_id: string, value: unknown) => value },
  '@/lib/session/failed-sends': { useFailedSends: () => ({}), unsentFailedSends: (stored: unknown) => stored },
  '@/lib/projects/hooks': {
    useProjectDetail: () => query(),
    useComposerModels: () => ({ providers: [], models: [], modelDefaults: undefined, isLoading: false, refetchModelCount: noop }),
    useSessionParticipants: () => query(),
    useSessionMessageAuthors: () => query(),
  },
  '@/stores/tab-store': { useTabStore: { getState: () => ({ tabStateById: {}, setTabState: noop, navigateToSession: noop }) } },
  '@/stores/message-queue-store': {
    useMessageQueueStore: { getState: () => ({ hydrate: async () => {}, getSessionMessages: () => [], remove: noop }) },
  },
  '@/lib/session/local-config': {
    useResolvedConfig: () => ({ agent: null, agents: [], model: null, modelKey: null, variant: null, variants: [], setAgent: noop, setModel: noop, setVariant: noop }),
  },
  '@/components/session/tool/shared/connector-handoff-context': { ConnectorHandoffContext: React.createContext(null) },
  '@/lib/logger': { log: { log: noop, error: noop } },
  '@/components/markdown/inline-code': { MarkdownActionsProvider: Pass },
  '@/components/session/FloatingMenuButton': { FLOATING_MENU_CLEARANCE: 72 },
  '@/components/session/SessionTurn': { SessionTurn: host('session-turn') },
  '@/components/session/composer-bottom-fade': { composerSafeAreaPadding: (inset: number) => Math.max(0, inset - 12) },
  '@/lib/review/use-review': { useReviewItems: () => query() },
  '@/stores/session-prompt-request-store': {
    useSessionPromptRequestStore: Object.assign((select: (s: unknown) => unknown) => select({ request: null }), { getState: () => ({ take: () => null }) }),
  },
  '@/lib/session/session-store': {
    useSessionStatus: () => ({ type: busy ? 'busy' : 'idle' }),
    usePendingQuestions: () => [],
    usePendingPermissions: () => [],
  },
  '@kortix/sdk/react': {
    useSessionLogThread: () => thread,
    useSessionLogRecord: () => null,
    useSessionStreamConnected: () => true,
    useSessionSync: () => ({ hasOlder: false, isLoadingOlder: false, loadOlder: noop, retryTranscript: noop }),
    useRuntimeSession: () => query(),
    useRuntimeSessions: () => query(),
    useRuntimeConfig: () => query(),
    useRuntimeCommands: () => query(),
    useSessionNeedsYou: () => ({ asks: [] }),
    useSessionAsks: () => query(),
    useAnswerSessionAsk: () => noop,
    useSessionMessages: () => [],
    useSessionPrompts: () => ({ prompts: [], sent: [] }),
    // Registered before the graph walk: every name the page imports must be here.
    ...Object.fromEntries(
      ['abortRuntimeSession', 'answerPermission', 'answerQuestion', 'executeRuntimeCommand', 'extractSendErrorMessage', 'promptRuntimeMessage', 'rejectQuestion', 'useSessionLogOlder', 'usePermissionSelfHeal', 'useQuestionSelfHeal', 'useSessionWorkingStore'].map((name) => [name, noop]),
    ),
  },
};

// Everything the page imports is stubbed but the scroll rules, the turns and
// the pure transcript helpers they read.
await mockGraph(
  ['components/session/SessionPage.tsx'],
  [
    '@kortix/sdk',
    '@kortix/shared',
    'lib/session/auto-scroll',
    'lib/session/stable-turns',
    'lib/session/turn-meta',
    'lib/session/turn-body',
    'lib/session/user-message',
    'lib/session/agent-runs',
    'lib/session/turn-stop',
    'lib/session/composer-config',
    'lib/session/composer-model',
    'lib/session/model-picker',
    'lib/session/participants',
    'lib/session/session-change-requests',
    'lib/session/older-history',
    'lib/session/permission-prompt',
    'lib/session/keyboard-inset',
  ],
  fakes,
);

let SessionPage: typeof import('./SessionPage').SessionPage;
let tree: ReactTestRenderer | undefined;
beforeAll(async () => {
  ({ SessionPage } = await import('./SessionPage'));
});
afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
  scrolls.length = 0;
});

/** `count` exchanges; every user/assistant pair renders as one turn. Busy: the last answer still streams. */
function rowsOf(count: number, streaming: boolean) {
  const rows: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const created = 1_000 + i * 10;
    rows.push({ info: { id: `msg_u${i}`, role: 'user', sessionID: 'ses_test', time: { created } }, parts: [{ id: `p_u${i}`, type: 'text', text: `question ${i}` }] });
    rows.push({
      info: {
        id: `msg_a${i}`,
        role: 'assistant',
        parentID: `msg_u${i}`,
        sessionID: 'ses_test',
        time: streaming && i === count - 1 ? { created: created + 1 } : { created: created + 1, completed: created + 2 },
      },
      parts: [{ id: `p_a${i}`, type: 'text', text: `answer ${i}` }],
    });
  }
  return rows;
}

const numeric = (value: unknown): number => (typeof value === 'number' ? value : 0);
const styleOf = (node: ReactTestInstance): Record<string, unknown> =>
  Array.isArray(node.props.style) ? Object.assign({}, ...node.props.style) : (node.props.style ?? {});
const allOf = (type: string) => tree!.root.findAll((node) => node.type === type);
/** The page's own wrapper View of a row (its gap and, before the fix, its height report). */
const wrapperOf = (row: ReactTestInstance) => row.findAll((node) => node.parent === row)[0];

/** Play one native layout pass with `turnHeight` per turn; returns the settled geometry. */
async function layOut(turnHeight: number) {
  const root = tree!.root;
  const [list] = allOf('flat-list');
  const rows = allOf('row');
  const [footer] = allOf('footer');
  await act(async () => {
    root.findByProps({ testID: 'session-composer-area' }).props.onLayout({ nativeEvent: { layout: { height: COMPOSER } } });
    list.props.onLayout({ nativeEvent: { layout: { height: VIEWPORT, width: 390, x: 0, y: 0 } } });
    for (const row of rows) {
      wrapperOf(row).props.onLayout?.({ nativeEvent: { layout: { height: turnHeight } } });
    }
    for (const node of footer.findAll((n) => typeof n.props.onLayout === 'function')) {
      node.props.onLayout({ nativeEvent: { layout: { height: numeric(styleOf(node).height) } } });
    }
  });
  // After the spacer's own layout: what the footer now adds up to.
  const rowsHeight = rows.reduce((sum, row) => sum + turnHeight + numeric(styleOf(wrapperOf(row)).marginTop), 0);
  const endPadding = numeric(styleOf(footer.findByProps({ testID: 'session-list-end-padding' })).height);
  const footerHeight = footer.findAll((n) => typeof n.type === 'string').reduce((sum, n) => sum + numeric(styleOf(n).height), 0);
  const top = numeric(list.props.contentContainerStyle.paddingTop);
  const content = top + rowsHeight + footerHeight;
  await act(async () => {
    list.props.onContentSizeChange(390, content);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const offset = scrolls.at(-1) ?? 0;
  // Viewport space under the newest turn's bottom edge.
  const below = VIEWPORT - (top + rowsHeight - offset);
  return { content, endPadding, footerHeight, offset, below };
}

async function mount(turns: number, isBusy: boolean) {
  busy = isBusy;
  thread = threadOf(rowsOf(turns, isBusy));
  await act(async () => {
    tree = create(<SessionPage sessionId="ses_test" onBack={noop} onOpenDrawer={noop} />);
  });
  const rendered = allOf('session-turn');
  expect(rendered).toHaveLength(turns);
  // Busy: the newest turn is the working one and carries the status.
  expect(rendered.at(-1)!.props.sessionStatus).toEqual(isBusy ? { type: 'busy' } : undefined);
}

for (const isBusy of [false, true]) {
  const state = isBusy ? 'busy' : 'idle';

  test(`short ${state} transcript: no spacer, the list stays at its top`, async () => {
    await mount(2, isBusy);
    const { footerHeight, endPadding, offset } = await layOut(120);
    expect(endPadding).toBe(CLEARANCE);
    // Only the composer clearance (and a busy row, which is no View height) ends the list.
    expect(footerHeight).toBe(endPadding);
    expect(offset).toBe(0);
  });

  test(`long ${state} transcript: the newest turn rests right above the composer`, async () => {
    await mount(12, isBusy);
    const { footerHeight, endPadding, content, offset, below } = await layOut(150);
    expect(footerHeight).toBe(endPadding);
    expect(offset).toBe(content - VIEWPORT);
    // The blank space under the last answer is the composer clearance, nothing more.
    expect(below).toBe(endPadding);
  });
}
