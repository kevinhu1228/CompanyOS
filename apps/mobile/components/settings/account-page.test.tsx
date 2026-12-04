import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host = ({ children, ...props }: { children?: React.ReactNode }) =>
  React.createElement('host', props, children);
let opened = 0;
await mockGraph(['@/components/settings/AccountPage'], [], {
  'react-native': { View: host, Pressable: host },
  'expo-router': { useRouter: () => ({ push() {} }) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  contexts: {
    useAuthContext: () => ({ user: null, signOut() {}, isSigningOut: false }),
    useLanguage: () => ({
      t: (_key: string, fallback: string) => fallback,
      availableLanguages: [],
      currentLanguage: 'en',
    }),
  },
  'hooks/useActiveAccount': {
    useActiveAccount: () => ({ account: { account_id: 'synthetic-account' } }),
  },
  'hooks/useActivePlanName': { useActivePlanName: () => 'Free' },
  'hooks/useProfileEditor': {
    useProfileEditor: () => ({ displayName: 'Synthetic viewer', email: '', avatarUrl: null }),
  },
  'hooks/useAccountDeletion': { useAccountDeletionStatus: () => ({ data: { supported: false } }) },
  'stores/genui-store': { useGenuiStore: () => false },
  'components/kortix/settings-list': {
    SettingsHeader: host,
    SettingsPage: host,
    SettingsGroup: host,
    SettingsRow: host,
    AppearanceRow: host,
  },
  'components/kortix/switch': { Switch: host },
  'components/ui/text': { Text: host },
  'components/kortix/avatar': { Avatar: host },
  'components/settings/EditProfileSheet': { EditProfileSheet: React.forwardRef(() => null) },
  'expo-constants': { default: { expoConfig: { version: '1.6.83' } } },
  'lib/haptics': { haptics: { tap() {} } },
});
const { AccountPage } = await import('./AccountPage');
let tree: ReactTestRenderer | undefined;
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  opened = 0;
});
test('Settings has one workspace settings entry, no competing billing/member row, and separate personal preferences', () => {
  act(() => {
    tree = create(
      <AccountPage
        presentation="project"
        projectName="Synthetic workspace"
        onOpenProjectSettings={() => {
          opened++;
        }}
      />
    );
  });
  const nodes = tree?.root.findAll((node) => typeof node.type === 'string') ?? [];
  const workspace = nodes.filter((node) => node.props.label === 'Workspace settings');
  expect(workspace).toHaveLength(1);
  expect(nodes.some((node) => node.props.label === 'Billing and members')).toBe(false);
  expect(nodes.some((node) => node.props.title === 'Personal preferences')).toBe(true);
  expect(nodes.some((node) => node.props.title === 'Synthetic workspace')).toBe(true);
  workspace[0].props.onPress();
  expect(opened).toBe(1);
});
