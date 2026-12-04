import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { ProjectSession } from '@kortix/sdk';

// The mobile Share view (KRTX-5414): Copy link and Share… hand out the
// session's web link and never touch its access; the access options follow
// web's rule (`sessionAccessView`, `@kortix/shared`). Real: the form, the
// link group, the shared access rule. Stubbed: React Native, the clipboard,
// the rows (captured), the API client, React Query.

// `react-test-renderer` ships no types in this workspace: type the part this test uses.
type TestNode = { props: Record<string, unknown> };
type ReactTestRenderer = {
  root: { findByType: (type: string) => TestNode; findAllByType: (type: string) => TestNode[] };
};
const { act, create } = require('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  create: (element: React.ReactElement) => ReactTestRenderer;
};

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

type Row = { label: string; checked?: boolean; disabled?: boolean; onPress?: () => unknown };
let rows: Row[] = [];
let clipboard: string[] = [];
let shares: unknown[] = [];
let sharingCalls: unknown[][] = [];

mock.module('react-native', () => ({
  View: host('View'),
  Platform: { OS: 'ios' },
  Share: { share: async (content: unknown) => void shares.push(content) },
}));
mock.module('expo-clipboard', () => ({ setStringAsync: async (text: string) => void clipboard.push(text) }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('Group'),
  SettingsRow: (props: Row) => {
    rows.push(props);
    return null;
  },
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ success() {}, error() {} }) }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: () => null }));
mock.module('@/components/session/ParticipantAvatar', () => ({ ParticipantAvatar: () => null }));
mock.module('@/components/ui/button', () => ({ Button: host('Button') }));
mock.module('@/components/ui/text', () => ({ Text: host('Text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {}, selection() {}, success() {}, warning() {} } }));
mock.module('@/lib/icons', () => ({ ExportIcon: 'Export', LinkSimpleIcon: 'Link', GlobeIcon: 'G', LockIcon: 'L', UsersIcon: 'U' }));
mock.module('@/lib/kortix-web', () => ({
  sessionWebUrl: (projectId: string, sessionId: string) => `https://kortix.test/workspaces/${projectId}/sessions/${sessionId}`,
}));
mock.module('@/lib/session/session-list', () => ({ sessionDisplayTitle: () => 'Pricing page' }));
mock.module('@/lib/projects/hooks', () => ({
  projectKeys: { projectSessions: () => ['project-sessions'] },
  useProjectAccess: () => ({ isLoading: false, data: { viewer_user_id: 'u-me', members: [{ user_id: 'u-1', email: 'one@example.test' }] } }),
}));
mock.module('@/lib/projects/projects-client', () => ({
  setProjectSessionSharing: async (...args: unknown[]) => void sharingCalls.push(args),
}));
mock.module('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries() {} }),
  useMutation: (options: { mutationFn: () => unknown }) => ({ isPending: false, mutate: () => options.mutationFn() }),
}));

let SessionShareForm: typeof import('./SessionShareForm').SessionShareForm;
beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  SessionShareForm = (await import('./SessionShareForm')).SessionShareForm;
});
beforeEach(() => {
  rows = [];
  clipboard = [];
  shares = [];
  sharingCalls = [];
});

const session = (over: Partial<ProjectSession> = {}): ProjectSession =>
  ({
    session_id: 's-1',
    is_owner: true,
    can_manage_sharing: true,
    owner_name: 'Ada',
    visibility: 'private',
    sharing: { mode: 'private', ownerId: '' },
    ...over,
  }) as Partial<ProjectSession> as ProjectSession;

function render(over: Partial<ProjectSession> = {}) {
  const box: { tree?: ReactTestRenderer } = {};
  void act(() => {
    box.tree = create(<SessionShareForm projectId="p-1" session={session(over)} onDone={() => {}} />);
  });
  const tree = box.tree;
  if (!tree) throw new Error('SessionShareForm did not render');
  const row = (label: string) => rows.find((r) => r.label === label);
  return { tree, row, labels: rows.map((r) => r.label) };
}

describe('SessionShareForm', () => {
  test('Copy link and Share… hand out the session web link and change no access', async () => {
    const { row } = render();
    await act(async () => {
      await row('Copy link')?.onPress?.();
      await row('Share…')?.onPress?.();
    });
    const url = 'https://kortix.test/workspaces/p-1/sessions/s-1';
    expect(clipboard).toEqual([url]);
    expect(shares).toEqual([{ url }]);
    expect(sharingCalls).toEqual([]);
  });

  test('the owner picks every mode and saves', () => {
    const { tree, row, labels } = render();
    expect(labels).toEqual(['Copy link', 'Share…', 'Only you', 'Whole workspace', 'Specific people']);
    expect(row('Only you')?.disabled).toBe(false);
    expect(tree.root.findAllByType('Button')).toHaveLength(1);
  });

  test("a manager who does not own it cannot pick or save the owner's private mode", () => {
    const { tree, row } = render({ is_owner: false });
    expect(row('Only you')).toBeUndefined();
    expect(row('Only Ada')?.disabled).toBe(true);
    expect(row('Whole workspace')?.disabled).toBe(false);
    // The session opened on "Only Ada": Save stays off until another mode.
    expect(tree.root.findByType('Button').props.disabled).toBe(true);
  });

  test('a member it was shared with reads who has access, with no options and no Save', () => {
    const { tree, labels } = render({ is_owner: false, can_manage_sharing: false });
    expect(labels).toEqual(['Copy link', 'Share…', 'Only Ada can open it.']);
    expect(tree.root.findAllByType('Button')).toHaveLength(0);
  });

  test('saving members keeps the group grants', async () => {
    const { tree } = render({ visibility: 'restricted', sharing: { mode: 'members', memberIds: ['u-1'], groupIds: ['g-1'] } });
    await act(async () => {
      await (tree.root.findByType('Button').props.onPress as () => Promise<void>)();
    });
    expect(sharingCalls).toEqual([['p-1', 's-1', { mode: 'members', memberIds: ['u-1'], groupIds: ['g-1'] }]]);
  });
});
