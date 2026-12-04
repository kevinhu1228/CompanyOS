import { describe, expect, test } from 'bun:test';
import { accountHubUrl } from './web-account-links';

describe('accountHubUrl', () => {
  test('builds the members tab url', () => {
    expect(accountHubUrl('https://kortix.com', 'acc-1', 'members')).toBe(
      'https://kortix.com/workspaces?accountId=acc-1&accountTab=members'
    );
  });

  test('builds every valid tab', () => {
    for (const tab of ['members', 'git', 'audit'] as const) {
      expect(accountHubUrl('https://kortix.com', 'acc-1', tab)).toBe(
        `https://kortix.com/workspaces?accountId=acc-1&accountTab=${tab}`
      );
    }
  });

  test('strips a trailing slash from the frontend url', () => {
    expect(accountHubUrl('https://kortix.com/', 'acc-1', 'git')).toBe(
      'https://kortix.com/workspaces?accountId=acc-1&accountTab=git'
    );
  });

  test('encodes the account id', () => {
    expect(accountHubUrl('https://kortix.com', 'acc 1/2', 'audit')).toBe(
      'https://kortix.com/workspaces?accountId=acc%201%2F2&accountTab=audit'
    );
  });
});

 test('keeps the selected workspace on account handoffs, including encoded ids', () => {
  expect(accountHubUrl('https://kortix.com/', 'account-b', 'members', 'workspace b/2')).toBe(
    'https://kortix.com/workspaces/workspace%20b%2F2?accountId=account-b&accountTab=members'
  );
 });
