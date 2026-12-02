/**
 * KRTX-5377: one prompt whose agent reports back several times reads as ONE "Worked for" row on
 * mobile, hosted on the person's prompt (web KRTX-5238). The real SDK turns, the real run layout
 * (`useAgentRunLayout`) and the real `SessionTurn`; only the leaf rows are host elements.
 * Synthetic values only. Run with `bun test --isolate`.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer, type ReactTestRendererJSON } from 'react-test-renderer';
import { sessionLogOfV1Rows, sessionLogTurns, type SessionLogTurn } from '@kortix/sdk';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);
const none = () => null;

mock.module('react-native', () => ({ View: host('view') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@kortix/sdk/react', () => ({ useSchedulingState: () => ({ data: undefined }) }));
mock.module('@/components/kortix/text-shimmer', () => ({ LoopMotionContext: React.createContext(true) }));
mock.module('./tool/shared/connector-handoff-context', () => ({ ConnectorHandoffContext: React.createContext(null) }));
mock.module('./tool/shared/infrastructure', () => ({
  ImageGenDigestsContext: React.createContext(new Set()),
  ImageGenPathsContext: React.createContext(new Set()),
  ImageGenRunsContext: React.createContext(new Map()),
  TurnLiveContext: React.createContext(false),
}));
mock.module('./tool/tool-part-renderer', () => ({ ToolPartRenderer: host('tool') }));
mock.module('./tool/tools/register', () => ({}));
mock.module('./session-busy-indicator', () => ({
  SessionBusyIndicator: host('busy'),
  useTurnBusyStatus: () => ({ statusText: 'Working', elapsedLabel: '' }),
}));
mock.module('./session-retry-display', () => ({ SessionRetryDisplay: none, useRetrySecondsLeft: () => 0 }));
mock.module('./SessionErrorBanner', () => ({ TurnErrorDisplay: host('error') }));
mock.module('./SessionChangeRequests', () => ({ SessionChangeRequests: none }));
mock.module('./turn/activity-burst', () => ({
  ActivityBurst: ({ segment }: { segment: { blocks: { id: string }[] } }) =>
    React.createElement('burst', { id: segment.blocks.map((b) => b.id).join(',') }),
}));
mock.module('./turn/command-output', () => ({ CommandOutputCard: host('command') }));
mock.module('./turn/compaction-divider', () => ({ CompactionFailedRow: none, CompactionMarker: none }));
mock.module('./turn/text-part', () => ({ TextPartBlock: host('text') }));
mock.module('./turn/turn-actions', () => ({ TurnActions: host('actions') }));
mock.module('./turn/turn-stopped-by', () => ({ TurnStoppedBy: none }));
mock.module('./turn/user-message', () => ({
  UserMessage: ({ turn }: { turn: SessionLogTurn }) => React.createElement('user-message', { id: turn.id }),
}));
mock.module('./turn/work-row', () => ({ WorkRow: host('work-row') }));

let SessionTurn: typeof import('./SessionTurn').SessionTurn;
let useAgentRunLayout: typeof import('@/lib/session/agent-runs').useAgentRunLayout;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionTurn } = await import('./SessionTurn'));
  ({ useAgentRunLayout } = await import('@/lib/session/agent-runs'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

// ─── Fixture: one prompt, one agent that reports back three times ─────────────

type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];
const CHILD = '00000001-0b7c-4000-8000-2f1e00000000';
const T0 = Date.UTC(2026, 11, 2, 9, 0, 0);
const min = (m: number) => T0 + m * 60_000;

const notice = (n: number) =>
  [
    'A background subagent you started has finished. This message is from the platform, not from the user.',
    `task_id: ${CHILD}`,
    'status: completed',
    '',
    `<task_result>\nReport ${n}: synthetic result.\n</task_result>`,
  ].join('\n');

const userRow = (id: string, text: string, created: number, synthetic = false): V1MessageRow =>
  ({
    info: { id, sessionID: 'rs', role: 'user', agent: 'build', model: { providerID: 'test', modelID: 'test' }, time: { created } },
    parts: [{ id: `${id}-text`, sessionID: 'rs', messageID: id, type: 'text', ...(synthetic ? { synthetic: true } : {}), text }],
  }) as V1MessageRow;
const assistantRow = (id: string, parent: string, created: number, completed: number | undefined, parts: unknown[]): V1MessageRow =>
  ({
    info: {
      id, sessionID: 'rs', role: 'assistant', agent: 'build', modelID: 'test', providerID: 'test', mode: 'build',
      path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      parentID: parent, time: completed === undefined ? { created } : { created, completed },
    },
    parts,
  }) as V1MessageRow;
const tool = (mid: string, name: string, input: Record<string, unknown>, running = false, metadata: Record<string, unknown> = {}) => ({
  id: `${mid}-tool`, sessionID: 'rs', messageID: mid, type: 'tool', callID: `call-${mid}`, tool: name,
  state: running
    ? { status: 'running', input, title: name, metadata, time: { start: 1 } }
    : { status: 'completed', input, output: 'ok', title: name, metadata, time: { start: 1, end: 2 } },
});
const textPart = (mid: string, text: string) => ({ id: `${mid}-x`, sessionID: 'rs', messageID: mid, type: 'text', text });

const report = (n: number, at: number) => [
  userRow(`r${n}`, notice(n), min(at), true),
  assistantRow(`r${n}-a`, `r${n}`, min(at), min(at + 0.1), [
    tool(`r${n}-a`, 'read', { filePath: `/workspace/notes-${n}.md` }),
    textPart(`r${n}-a`, `Answer ${n}.`),
  ]),
];

const launch = [
  userRow('launch', 'Draft the launch post.', min(0)),
  assistantRow('launch-a', 'launch', min(0), min(0.1), [
    tool('launch-a', 'agent', { description: 'Draft the post', subagent_type: 'writer' }, false, { sessionId: CHILD }),
    textPart('launch-a', 'A colleague is on it.'),
  ]),
];

const settledRows = [...launch, ...report(1, 2), ...report(2, 3), ...report(3, 5)];
// The third report is still being answered: its step runs and it has no words yet.
const liveRows = [
  ...launch,
  ...report(1, 2),
  ...report(2, 3),
  userRow('r3', notice(3), min(5), true),
  assistantRow('r3-a', 'r3', min(5), undefined, [tool('r3-a', 'read', { filePath: '/workspace/notes-3.md' }, true)]),
];

const turnsOf = (rows: V1MessageRow[], busy: boolean) => sessionLogTurns(sessionLogOfV1Rows('p', 'rs', rows).threads[0]!, { busy });

function Transcript({ turns }: { turns: readonly SessionLogTurn[] }) {
  const layout = useAgentRunLayout(turns);
  return (
    <>
      {turns.map((turn) =>
        layout.absorbed.has(turn.id) ? null : <SessionTurn key={turn.id} turn={turn} {...layout.propsOf(turn.id)} />,
      )}
    </>
  );
}

// ─── Reading the tree ─────────────────────────────────────────────────────────

interface Shown {
  type: string;
  props: Record<string, unknown>;
}

const isHidden = (style: unknown): boolean =>
  Array.isArray(style) ? style.some(isHidden) : !!style && (style as { display?: string }).display === 'none';

/** The host elements a reader sees, in document order: nothing under a `display: none` view. */
function shown(node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null, out: Shown[] = []): Shown[] {
  if (!node || typeof node === 'string') return out;
  if (Array.isArray(node)) {
    for (const child of node) shown(child, out);
    return out;
  }
  if (isHidden(node.props.style)) return out;
  out.push({ type: node.type, props: node.props });
  for (const child of node.children ?? []) shown(child, out);
  return out;
}

/** One word per element a reader sees: `answer:Answer 1.`, `notice:r1`, `steps:r1-a-tool`, `row:…`, `busy`. */
const read = () =>
  shown(tree!.toJSON()).flatMap((el): string[] => {
    if (el.type === 'text') return [`answer:${String(el.props.text)}`];
    if (el.type === 'user-message') return [`${el.props.id === 'launch' ? 'prompt' : 'notice'}:${String(el.props.id)}`];
    if (el.type === 'burst') return [`steps:${String(el.props.id)}`];
    if (el.type === 'work-row') return [`row:${String(el.props.label ?? 'own')}`];
    if (el.type === 'busy' || el.type === 'actions') return [el.type];
    return [];
  });

function render(turns: readonly SessionLogTurn[]) {
  act(() => {
    tree = create(<Transcript turns={turns} />);
  });
}

function toggleRow() {
  const rows = tree!.root.findAllByType('work-row' as never);
  act(() => (rows[0]!.props.onToggle as () => void)());
}

describe('an agent that reports back three times (KRTX-5377)', () => {
  test('draws exactly one "Worked for" row, on the prompt, carrying the run\'s whole time', () => {
    render(turnsOf(settledRows, false));
    const rows = read().filter((word) => word.startsWith('row:'));
    // The prompt at 09:00 to the last reply at 09:05:06: one row for all of it.
    expect(rows).toEqual(['row:Worked for 5m 6s · 1 agent']);
    expect(read().slice(0, 2)).toEqual(['prompt:launch', 'row:Worked for 5m 6s · 1 agent']);
  });

  test('closed, every answer stays in view in call order; opened, each report\'s notice and steps sit between them', () => {
    render(turnsOf(settledRows, false));
    expect(read()).toEqual([
      'prompt:launch',
      'row:Worked for 5m 6s · 1 agent',
      'answer:A colleague is on it.',
      'answer:Answer 1.',
      'answer:Answer 2.',
      'answer:Answer 3.',
      'actions',
    ]);
    toggleRow();
    const open = read();
    expect(open.filter((word) => word.startsWith('row:'))).toHaveLength(1);
    const at = (word: string) => open.indexOf(word);
    const order = [
      'answer:A colleague is on it.',
      'notice:r1', 'steps:r1-a-tool', 'answer:Answer 1.',
      'notice:r2', 'steps:r2-a-tool', 'answer:Answer 2.',
      'notice:r3', 'steps:r3-a-tool', 'answer:Answer 3.',
      'actions',
    ];
    expect(order.map(at).every((i) => i > -1)).toBe(true);
    expect(order.map(at)).toEqual([...order.map(at)].sort((a, b) => a - b));
    // One action bar for the whole run, under its last answer: its Copy copies that answer.
    expect(open.filter((word) => word === 'actions')).toHaveLength(1);
    expect(tree!.root.findByType('actions' as never).props.response).toBe('Answer 3.');
    toggleRow();
  });

  test('while a report is still being answered, its live steps and the busy line stay in view', () => {
    render(turnsOf(liveRows, true));
    const words = read();
    expect(words.filter((word) => word.startsWith('row:'))).toHaveLength(1);
    expect(words).toContain('steps:r3-a-tool');
    expect(words).toContain('busy');
    // The finished reports' steps stay folded; their answers stay in view, in order, above the live work.
    expect(words).not.toContain('steps:r1-a-tool');
    expect(words.indexOf('answer:Answer 2.')).toBeLessThan(words.indexOf('steps:r3-a-tool'));
    expect(words.indexOf('steps:r3-a-tool')).toBeLessThan(words.indexOf('busy'));
    // No action bar while the run still works.
    expect(words).not.toContain('actions');
  });
});
