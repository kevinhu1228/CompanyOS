import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import type { SessionParticipants } from '@kortix/sdk';

// The header's People sheet (KRTX-5414): Copy link and Share… for the session,
// and Add people only when the caller passes it (a viewer who may change
// access); Add people closes this sheet first, then opens the Share view.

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

type Row = { label: string; onPress?: () => unknown };
let rows: Row[] = [];
let events: string[] = [];

mock.module('react-native', () => ({ View: host('View'), Platform: { OS: 'ios' }, Share: { share: async () => {} } }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('expo-clipboard', () => ({ setStringAsync: async () => {} }));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('Scroll') }));
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: React.forwardRef<{ present: () => void; dismiss: () => void }, { children?: React.ReactNode; onDismiss?: () => void }>((props, ref) => {
    React.useImperativeHandle(ref, () => ({
      present() {},
      dismiss: () => {
        events.push('dismiss');
        props.onDismiss?.();
      },
    }));
    return React.createElement('Sheet', null, props.children);
  }),
  useSheetHandle: (_ref: unknown) => React.useRef<{ dismiss: () => void } | null>(null),
  useCloseThen: require('@/components/kortix/use-close-then').useCloseThen,
}));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('Group'),
  SettingsRow: (props: Row) => {
    rows.push(props);
    return null;
  },
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ success() {}, error() {} }) }));
mock.module('@/components/session/ParticipantAvatar', () => ({ ParticipantAvatar: () => null, PARTICIPANT_ROW_AVATAR_SIZE: 32 }));
mock.module('@/components/ui/text', () => ({ Text: host('Text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {}, success() {}, warning() {} } }));
mock.module('@/lib/icons', () => ({ ExportIcon: 'Export', LinkSimpleIcon: 'Link', UserPlusIcon: 'UserPlus' }));
mock.module('@/lib/session/participants', () => ({
  participantSheetRows: () => ({ rows: [{ key: 'a', name: 'Ada', email: null, person: {} }], more: 0 }),
}));

let SessionParticipantsSheet: typeof import('./SessionParticipantsSheet').SessionParticipantsSheet;
beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  SessionParticipantsSheet = (await import('./SessionParticipantsSheet')).SessionParticipantsSheet;
});
beforeEach(() => {
  rows = [];
  events = [];
});

const link = { url: 'https://kortix.test/workspaces/p-1/sessions/s-1', title: 'Pricing page' };
function render(onAddPeople?: () => void) {
  const participants = { total: 1 } as Partial<SessionParticipants> as SessionParticipants;
  void act(() => {
    create(<SessionParticipantsSheet participants={participants} link={link} onAddPeople={onAddPeople} />);
  });
  return rows.map((r) => r.label);
}

describe('SessionParticipantsSheet', () => {
  test('a viewer who may change access gets Add people, Copy link and Share… above the people', async () => {
    const onAddPeople = () => events.push('add-people');
    expect(render(onAddPeople)).toEqual(['Add people', 'Copy link', 'Share…', 'Ada']);
    await act(async () => {
      await rows.find((r) => r.label === 'Add people')?.onPress?.();
    });
    expect(events).toEqual(['dismiss', 'add-people']);
  });

  test('a viewer who may not change access gets the link actions and no Add people', () => {
    expect(render()).toEqual(['Copy link', 'Share…', 'Ada']);
  });
});
