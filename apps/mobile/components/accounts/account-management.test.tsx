import { afterEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const pushes: unknown[] = [];
const links: string[] = [];
let account: { account_id: string } | undefined = { account_id: 'account-a' };
let permissions: Record<string, boolean> = {};
const targets: unknown[] = [];
const host = ({ children, ...props }: { children?: React.ReactNode }) =>
  React.createElement('host', props, children);
mock.module('expo-router', () => ({
  useRouter: () => ({ push: (target: unknown) => pushes.push(target) }),
}));
mock.module('@/lib/icons', () => ({ GitBranchIcon: host, ListIcon: host, UsersIcon: host }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host,
  SettingsRow: host,
}));
mock.module('@/components/accounts/account-shared', () => ({
  useEffectiveAccountCaps: (accountId: string, userId: string) => {
    targets.push({ accountId, userId });
    return { account, can: permissions };
  },
}));
mock.module('@/contexts', () => ({
  useAuthContext: () => ({ user: { id: 'synthetic-user' } }),
  useLanguage: () => ({ t: (_key: string, fallback: string) => fallback }),
}));
mock.module('@/lib/kortix-web', () => ({ KORTIX_WEB_URL: 'https://kortix.com' }));
mock.module('@/lib/utils/open-link', () => ({
  openLink: async (url: string) => {
    links.push(url);
  },
}));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));
mock.module('@/lib/logger', () => ({ log: { error() {} } }));
const { AccountManagement } = await import('./account-management');
let tree: ReactTestRenderer | undefined;
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const render = (accountId = 'account-a', projectId = 'workspace-a') =>
  act(() => {
    const element = <AccountManagement accountId={accountId} projectId={projectId} />;
    if (tree) tree.update(element);
    else tree = create(element);
  });
const row = (label: string) =>
  tree?.root
    .findAll((node) => typeof node.type === 'string')
    .find((node) => node.props.label === label);
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  account = { account_id: 'account-a' };
  permissions = {};
  pushes.length = 0;
  links.length = 0;
  targets.length = 0;
});

describe('workspace management destinations', () => {
  test('Billing uses the explicit account; Members names its external destination and current workspace', () => {
    render();
    row('Billing')?.props.onPress();
    row('Members')?.props.onPress();
    expect(pushes).toEqual([{ pathname: '/billing', params: { accountId: 'account-a' } }]);
    expect(links).toEqual([
      'https://kortix.com/workspaces/workspace-a?accountId=account-a&accountTab=members',
    ]);
    expect(row('Members')?.props.external).toBe(true);
    expect(row('Members')?.props.value).toBe('kortix.com');
    expect(targets.at(-1)).toEqual({ accountId: 'account-a', userId: 'synthetic-user' });
  });
  test('switching A to B never keeps the previous account or workspace in an action', () => {
    render();
    account = { account_id: 'account-b' };
    render('account-b', 'workspace-b');
    row('Billing')?.props.onPress();
    row('Members')?.props.onPress();
    expect(pushes).toEqual([{ pathname: '/billing', params: { accountId: 'account-b' } }]);
    expect(links).toEqual([
      'https://kortix.com/workspaces/workspace-b?accountId=account-b&accountTab=members',
    ]);
  });
  test('no actions while the account is unavailable or still belongs to the previous selection', () => {
    account = undefined;
    render();
    expect(tree?.toJSON()).toBeNull();
    account = { account_id: 'account-a' };
    render('account-b', 'workspace-b');
    expect(tree?.toJSON()).toBeNull();
  });
  test('Git and Audit log retain the existing independent capabilities', () => {
    render();
    expect(row('Git')).toBeUndefined();
    expect(row('Audit log')).toBeUndefined();
    permissions = { 'account.write': true };
    render();
    expect(row('Git')).toBeDefined();
    expect(row('Audit log')).toBeUndefined();
    permissions = { 'audit.read': true };
    render();
    expect(row('Git')).toBeUndefined();
    row('Audit log')?.props.onPress();
    expect(links).toEqual([
      'https://kortix.com/workspaces/workspace-a?accountId=account-a&accountTab=audit',
    ]);
  });
});
