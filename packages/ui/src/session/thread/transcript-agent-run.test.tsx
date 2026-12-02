import { Window } from 'happy-dom';
import { afterEach, describe, expect, test } from 'bun:test';
import { peerMessagePromptText } from '@kortix/shared';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { hostAgentRuns, sessionLogAgentRuns, sessionLogOfV1Rows, sessionLogTurns } from '@kortix/sdk';

import { TranscriptTurnRow } from '../index';
import { sessionTurnDurationMs } from './session-turn-meta-rows';
import { useUserPreferencesStore } from '../../internal/stores/user-preferences-store';

/**
 * KRTX-4732, the run fold: a person's agents report back as one unit. KRTX-5238: the run's row
 * stands on the person's turn that started the work ("Worked for 5m · 3 agents") and never moves;
 * every report turn folds its steps into that row, the agent's words to the person stay in view
 * in order, the absorbed turns draw nothing, and the agent's relays between colleagues
 * (`send_message`) are not shown. Synthetic values only.
 */

type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];

const child = (n: number) => `${String(n).padStart(8, '0')}-0b7c-4000-8000-2f1e00000000`;
const T0 = Date.UTC(2026, 10, 12, 9, 0, 0);
const min = (m: number) => T0 + m * 60_000;

const subagentNotice = (n: number) =>
  [
    'A background subagent you started has finished. This message is from the platform, not from the user.',
    `task_id: ${child(n)}`,
    'status: completed',
    '',
    `<task_result>\nReport ${n}: synthetic result.\n</task_result>`,
  ].join('\n');

// A teammate's finish: its idle notice. A plain message from a launched agent is progress, not its report.
const peerReport = peerMessagePromptText({
  kind: 'idle_notice',
  from: 'metrics-checker',
  fromShortId: child(2).slice(0, 8),
  messageId: 'm_2',
  summary: '5 of 6 numbers match',
  text: 'metrics-checker finished its turn and is idle.\n\nIts last answer: Checked all 6 numbers; one corrected.',
});

const assistantInfo = (id: string, parent: string, created: number, completed: number) => ({
  id, sessionID: 'rs', role: 'assistant' as const, agent: 'build', modelID: 'test', providerID: 'test', mode: 'build',
  path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  parentID: parent, time: { created, completed },
});
const userRow = (id: string, text: string, created: number, synthetic = false): V1MessageRow => ({
  info: { id, sessionID: 'rs', role: 'user', agent: 'build', model: { providerID: 'test', modelID: 'test' }, time: { created } },
  parts: [{ id: `${id}-text`, sessionID: 'rs', messageID: id, type: 'text', ...(synthetic ? { synthetic: true } : {}), text }],
} as V1MessageRow);
const tool = (mid: string, n: number, name: string, input: Record<string, unknown>, metadata: Record<string, unknown> = {}) => ({
  id: `${mid}-t${n}`, sessionID: 'rs', messageID: mid, type: 'tool' as const, callID: `call-${mid}-${n}`, tool: name,
  state: { status: 'completed' as const, input, output: 'ok', title: name, metadata, time: { start: 1, end: 2 } },
});
const textPart = (mid: string, text: string) => ({ id: `${mid}-x`, sessionID: 'rs', messageID: mid, type: 'text' as const, text });

const rows: V1MessageRow[] = [
  userRow('launch', 'Ship the launch post.', min(0)),
  {
    info: assistantInfo('launch-a', 'launch', min(0), min(0.1)),
    parts: [
      tool('launch-a', 1, 'agent', { description: 'Draft the launch post', subagent_type: 'draft-writer' }, { sessionId: child(1) }),
      tool('launch-a', 2, 'agent', { description: 'Verify the numbers', subagent_type: 'metrics-checker' }, { sessionId: child(2) }),
      tool('launch-a', 3, 'agent', { description: 'Review the post', subagent_type: 'post-reviewer' }, { sessionId: child(3) }),
      textPart('launch-a', 'Three colleagues are on it.'),
    ],
  } as V1MessageRow,
  userRow('r1', subagentNotice(1), min(2), true),
  {
    info: assistantInfo('r1-a', 'r1', min(2), min(2.1)),
    parts: [tool('r1-a', 1, 'send_message', { to: 'post-reviewer', summary: 'Draft v1 is up', message: 'Review the draft.' })],
  } as V1MessageRow,
  userRow('r2', peerReport, min(3), true),
  { info: assistantInfo('r2-a', 'r2', min(3), min(3.1)), parts: [textPart('r2-a', 'Got the numbers, waiting on the review.')] } as V1MessageRow,
  userRow('r3', subagentNotice(3), min(5), true),
  { info: assistantInfo('r3-a', 'r3', min(5), min(5.1)), parts: [textPart('r3-a', 'The launch post is ready.')] } as V1MessageRow,
];

const turns = sessionLogTurns(sessionLogOfV1Rows('p', 'rs', rows).threads[0]!);
const layout = sessionLogAgentRuns(turns);
const byId = new Map(turns.map((turn) => [turn.id, turn]));
const anchor = byId.get('r3')!;
const run = layout.runs.get('r3')!;
const runTurns = run.turns.slice(0, -1).map((id) => byId.get(id)!);
const hosted = hostAgentRuns(turns, layout, sessionTurnDurationMs);
const launch = byId.get('launch')!;
const hostedRun = hosted.runs.get('launch')!;
const hostedTurns = hostedRun?.turns.map((id) => byId.get(id)!) ?? [];

type RowProps = ComponentProps<typeof TranscriptTurnRow>;
const base = (turn: RowProps['turn']): RowProps => ({
  turnId: turn.id, viewportClassName: '', suppressed: false, showBusyRow: false, turn, turnOutcome: {}, isLast: true,
  ownsPlan: false, sessionId: 's', sessionStatus: undefined, permissions: [], questions: [], sessionWorking: false,
  isWorkingTurn: false, suppressBusyIndicator: false, awaitingUser: false, pending: false, isFirstTurn: false,
  onPermissionReply: () => Promise.resolve(), onRewind: () => undefined, rewindDisabled: false, fullTextState: 'idle',
  onLoadFullText: () => undefined, modelOptions: 2,
});
const html = (props: RowProps) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(TranscriptTurnRow, props)));

const browser = new Window();
Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let mounted: ReactTestRenderer | undefined;
afterEach(async () => { await act(async () => mounted?.unmount()); });

describe('agent runs (KRTX-4732)', () => {
  test('the fixture is one run of three agents, anchored on the answer', () => {
    expect([...layout.absorbed]).toEqual(['r1', 'r2']);
    expect(run.agents).toBe(3);
    // r1's relay has no delivered result in this fixture, so it hands the reviewer nothing and waits on nothing.
    expect([...layout.settledLaunches].sort()).toEqual(['launch', 'r1']);
  });

  test('the run moves to the person\'s turn that started it: one row, every report absorbed (KRTX-5238)', () => {
    expect([...hosted.runs.keys()]).toEqual(['launch']);
    expect(hostedRun.turns).toEqual(['r1', 'r2', 'r3']);
    expect([...hosted.absorbed].sort()).toEqual(['r1', 'r2', 'r3']);
    expect(hosted.anchorOf.get('r3')).toBe('launch');
    expect(hostedRun.agents).toBe(3);
  });

  test('a first report still waiting in the inbox sits under the person\'s turn from its first frame (KRTX-5238)', () => {
    // The SDK keeps a queued turn out of every run, so the first report had no run to join: it drew
    // on its own row, then moved 22 px up into the run once placed.
    const turn = (id: string, internal: boolean, queued = false) =>
      ({ id, internal, queued, live: false, user: { ...turns[0]!.user, message_id: id }, assistant: [] }) as unknown as (typeof turns)[number];
    const list = [turn('launch', false), turn('later', false), turn('report', true, true)];
    const out = hostAgentRuns(list, { runs: new Map(), absorbed: new Set(), anchorOf: new Map(), settledLaunches: new Set() }, sessionTurnDurationMs);
    // The newest person's turn holds it: the report reads after the message sent before it.
    expect([...out.runs.keys()]).toEqual(['later']);
    expect(out.runs.get('later')!.turns).toEqual(['report']);
    expect(out.runs.get('later')!.live).toBe(true);
    expect([...out.absorbed]).toEqual(['report']);
    // Placed, the SDK's run lands on the same host: the report does not move.
    const placed = [turn('launch', false), turn('later', false), turn('report', true)];
    const run = { anchor: 'report', turns: ['report'], agents: 1, started: 1, reported: 1, durationMs: null, live: true, stopped: false };
    const next = hostAgentRuns(placed, { runs: new Map([['report', run]]), absorbed: new Set(), anchorOf: new Map(), settledLaunches: new Set() }, sessionTurnDurationMs);
    expect([...next.runs.keys()]).toEqual(['later']);
    expect(next.runs.get('later')!.turns).toEqual(['report']);
  });

  test('a person\'s message waiting in the inbox is no report: nothing joins a run for it', () => {
    const turn = (id: string, internal: boolean, queued = false) =>
      ({ id, internal, queued, live: false, user: { ...turns[0]!.user, message_id: id }, assistant: [] }) as unknown as (typeof turns)[number];
    const list = [turn('launch', false), turn('waiting', false, true)];
    const layoutIn = { runs: new Map(), absorbed: new Set<string>(), anchorOf: new Map(), settledLaunches: new Set<string>() };
    expect(hostAgentRuns(list, layoutIn, sessionTurnDurationMs)).toBe(layoutIn);
  });

  test('a report turn that asks the person joins the run it follows, never a row of its own (KRTX-5238)', () => {
    // The SDK ends a run at a turn that asks the person; the next report starts a new run.
    const turn = (id: string, internal: boolean) =>
      ({ id, internal, live: false, user: { ...turns[0]!.user, message_id: id }, assistant: [] }) as unknown as (typeof turns)[number];
    const list = [turn('p', false), turn('r1', true), turn('ask', true), turn('r3', true)];
    const run = (id: string) => ({ anchor: id, turns: [id], agents: 1, started: 2, reported: 1, durationMs: 1000, live: false, stopped: false });
    const out = hostAgentRuns(list, { runs: new Map([['r1', run('r1')], ['r3', run('r3')]]), absorbed: new Set(), anchorOf: new Map(), settledLaunches: new Set() }, sessionTurnDurationMs);
    expect([...out.runs.keys()]).toEqual(['p']);
    expect(out.runs.get('p')!.turns).toEqual(['r1', 'ask', 'r3']);
    expect([...out.absorbed].sort()).toEqual(['ask', 'r1', 'r3']);
  });

  test('every report and every reply stays in view, in call order, with no row over the turn (KRTX-5238)', () => {
    const out = html({ ...base(launch), agentRun: hostedRun, runTurns: hostedTurns, foldStartedWork: layout.settledLaunches.has(launch.id) });
    expect(out).not.toContain('Worked for');
    expect(out).not.toContain('agents reported');
    const replies = ['Three colleagues are on it.', 'Got the numbers, waiting on the review.', 'The launch post is ready.'].map((text) => out.indexOf(text));
    expect(replies.every((at) => at > -1)).toBe(true);
    expect(replies).toEqual([...replies].sort((a, b) => a - b));
    // The teammate's report reads before the reply it led to.
    const report = out.indexOf('metrics-checker');
    expect(report).toBeGreaterThan(replies[0]!);
    expect(report).toBeLessThan(replies[1]!);
    // The three launches are one closed run of steps, before the reply that announced them (Kortix grouping).
    const launches = out.indexOf('Worked with 3 helper agents');
    expect(launches).toBeGreaterThan(-1);
    expect(launches).toBeLessThan(replies[0]!);
    // Each reply draws once.
    expect(out.split('Got the numbers, waiting on the review.')).toHaveLength(2);
  });

  test('an absorbed turn draws nothing', () => {
    const out = html({ ...base(byId.get('r2')!), suppressed: true });
    expect(out).not.toContain('peer-message-turn');
    expect(out).not.toContain('Got the numbers');
  });

  test('each report and its work are in view, never the relay calls', async () => {
    await act(async () => {
      mounted = create(
        <QueryClientProvider client={new QueryClient()}>
          <TranscriptTurnRow {...base(anchor)} agentRun={run} runTurns={runTurns} />
        </QueryClientProvider>,
      );
    });
    const members = mounted!.root.findAll((node) => node.props['data-testid'] === 'agent-run-member');
    expect(members).toHaveLength(2);
    const text = JSON.stringify(mounted!.toJSON());
    expect(text).toContain('metrics-checker');
    expect(text).not.toContain('post-reviewer · summary');
    expect(text.toLowerCase()).not.toContain('send message');
  });

  test('only the agents work: no busy line claims the agent itself works (KRTX-5238)', () => {
    const live = { ...run, live: true, durationMs: null, reported: 2 };
    const idleAgent = html({ ...base(anchor), agentRun: live, runTurns, isWorkingTurn: false, sessionWorking: false });
    expect(idleAgent).not.toContain('session-busy-indicator');
    // The agent working on a report shows it.
    expect(html({ ...base(anchor), agentRun: live, runTurns, isWorkingTurn: true, sessionWorking: true })).toContain('session-busy-indicator');
  });

  test('live peer activity shows in view', async () => {
    const live = { ...run, live: true, durationMs: null, reported: 2 };
    await act(async () => {
      mounted = create(
        <QueryClientProvider client={new QueryClient()}>
          <TranscriptTurnRow {...base(byId.get('r2')!)} agentRun={live} runTurns={runTurns.slice(0, 1)} isWorkingTurn sessionWorking />
        </QueryClientProvider>,
      );
    });
    const notice = mounted!.root.find((node) => node.props['data-testid'] === 'peer-message-turn');
    let ancestor = notice.parent;
    while (ancestor) {
      expect(ancestor.props.hidden).not.toBe(true);
      ancestor = ancestor.parent;
    }
  });

  test('agent rows stay in view while the agents work and after they all report', async () => {
    const liveLaunch = sessionLogTurns(sessionLogOfV1Rows('p', 'rs', [
      rows[0]!,
      { info: assistantInfo('live-a', 'launch', min(0), min(0.1)),
        parts: [tool('live-a', 1, 'agent', { description: 'Review the draft', subagent_type: 'draft-reviewer' }, { sessionId: child(4), background: true }),
          textPart('live-a', 'The reviewer is checking the draft.')] } as V1MessageRow,
    ]).threads[0]!)[0]!;
    const client = new QueryClient();
    const render = (foldStartedWork: boolean) => (
      <QueryClientProvider client={client}>
        <TranscriptTurnRow {...base(liveLaunch)} isWorkingTurn sessionWorking foldStartedWork={foldStartedWork} />
      </QueryClientProvider>
    );
    const draftVisible = () => {
      const draft = mounted!.root.findAll(node => node.type === 'span' && node.props.children === 'Review the draft')[0];
      if (!draft) return false;
      let ancestor = draft.parent;
      while (ancestor) { if (ancestor.props.hidden === true) return false; ancestor = ancestor.parent; }
      return true;
    };
    await act(async () => { mounted = create(render(false)); });
    expect(draftVisible()).toBe(true);
    await act(async () => { mounted!.update(render(true)); });
    expect(draftVisible()).toBe(true);
  });
});

/**
 * KRTX-4975: an agent reported back three times after one prompt, and with "Fold finished work" on
 * every report drew its own "Worked for" line under the answer. The run reads as one piece of work:
 * one line over the prompt's work and every report's, the run's whole time; every answer stays open.
 */
describe('one "Worked for" line per run (KRTX-4975)', () => {
  const sh = (mid: string, n: number) => tool(mid, n, 'bash', { command: `echo ${mid}` });
  const reportRows: V1MessageRow[] = [
    userRow('ask', 'Fix the synthetic panel shift.', min(0)),
    {
      info: assistantInfo('ask-a', 'ask', min(0), min(0.5)),
      parts: [
        sh('ask-a', 1),
        tool('ask-a', 2, 'agent', { description: 'Reproduce the shift', subagent_type: 'engineer' }, { sessionId: child(7) }),
        textPart('ask-a', 'Engineering is on it.'),
      ],
    } as V1MessageRow,
    ...[1, 2, 3].flatMap((n): V1MessageRow[] => [
      userRow(`n${n}`, subagentNotice(7), min(n * 2), true),
      { info: assistantInfo(`n${n}-a`, `n${n}`, min(n * 2), min(n * 2 + 1)), parts: [sh(`n${n}-a`, 1), textPart(`n${n}-a`, `Update ${n} is in.`)] } as V1MessageRow,
    ]),
  ];
  const reportTurns = sessionLogTurns(sessionLogOfV1Rows('p', 'rs', reportRows).threads[0]!);
  const reportLayout = hostAgentRuns(reportTurns, sessionLogAgentRuns(reportTurns), sessionTurnDurationMs);
  const ask = reportTurns[0]!;
  const askRun = reportLayout.runs.get(ask.id)!;
  const reportById = new Map(reportTurns.map((turn) => [turn.id, turn]));
  const askMembers = askRun.turns.map((id) => reportById.get(id)!);

  const setFold = (fold: boolean) => useUserPreferencesStore.setState((s) => ({ preferences: { ...s.preferences, foldFinishedWork: fold } }));
  afterEach(() => setFold(false));
  const folds = () => mounted!.root.findAll((node) => node.type === 'button' && node.props['data-testid'] === 'turn-work-fold');
  const textOf = (node: ReturnType<typeof folds>[number] | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''));
  const hidden = (text: string) =>
    mounted!.root
      .findAll((node) => node.type === 'div' && typeof node.props.className === 'string' && /(^| )hidden( |$)/.test(node.props.className))
      .some((node) => textOf(node).includes(text));
  const mount = async (agentRun = askRun, working = false) => {
    await act(async () => {
      mounted = create(
        <QueryClientProvider client={new QueryClient()}>
          <TranscriptTurnRow {...base(ask)} agentRun={agentRun} runTurns={askMembers} isWorkingTurn={working} sessionWorking={working} />
        </QueryClientProvider>,
      );
    });
  };

  test('the fixture: three reports after one prompt, hosted on it', () => {
    expect([...reportLayout.runs.keys()]).toEqual(['ask']);
    expect(askRun.turns).toEqual(['n1', 'n2', 'n3']);
  });

  test('fold on: one closed line for the run, its whole time; every answer stays open', async () => {
    setFold(true);
    await mount();
    expect(folds()).toHaveLength(1);
    expect(textOf(folds()[0]!)).toBe('Worked for 7m');
    expect(folds()[0]!.props['aria-expanded']).toBe(false);
    for (const text of ['Engineering is on it.', 'Update 1 is in.', 'Update 2 is in.', 'Update 3 is in.']) expect(hidden(text)).toBe(false);
    // The reports' own steps fold with the prompt's.
    const steps = ['Ran a command, asked a helper agent', 'echo n1-a', 'echo n2-a', 'echo n3-a'];
    for (const step of steps) expect(hidden(step)).toBe(true);
    // Opened, the line shows the work of the prompt and of every report.
    await act(async () => folds()[0]!.props.onClick());
    expect(folds()).toHaveLength(1);
    for (const step of steps) expect(hidden(step)).toBe(false);
  });

  test('fold on, while the run works: no line, nothing folds', async () => {
    setFold(true);
    await mount({ ...askRun, live: true, durationMs: null });
    expect(folds()).toHaveLength(0);
    expect(hidden('echo n1-a')).toBe(false);
  });

  test('fold on, while the prompt\'s own turn works: no line, nothing folds', async () => {
    setFold(true);
    await mount(askRun, true);
    expect(folds()).toHaveLength(0);
    expect(hidden('echo n1-a')).toBe(false);
  });

  test('fold off: no line at all', async () => {
    await mount();
    expect(folds()).toHaveLength(0);
  });
});
