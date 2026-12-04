import { describe, expect, test } from 'bun:test';

import type { GitHostingProviderStatus } from '@kortix/sdk';

import { destinationReady, emptyDestination, providerAvailability, validRepositoryName } from './git-destination';

const status = (over: Partial<GitHostingProviderStatus>): GitHostingProviderStatus => ({
  provider: 'gitlab',
  configured: true,
  connected: false,
  connection_id: null,
  ...over,
});

describe('providerAvailability', () => {
  const inWorkspace = { hasWorkspace: true };

  test('no OAuth app on the instance: setup unavailable, never a Connect button', () => {
    expect(providerAvailability(status({ configured: false }), inWorkspace)).toBe('unavailable');
    expect(providerAvailability(undefined, inWorkspace)).toBe('unavailable');
  });

  test('a first create has no workspace to hold the connection', () => {
    expect(providerAvailability(status({}), { hasWorkspace: false })).toBe('no-workspace');
  });

  test('connected needs both the flag and a connection id', () => {
    expect(providerAvailability(status({ connected: true }), inWorkspace)).toBe('disconnected');
    expect(providerAvailability(status({ connected: true, connection_id: 'c1' }), inWorkspace)).toBe('connected');
  });
});

describe('destinationReady', () => {
  const connected = { ...emptyDestination('bitbucket'), connectionId: 'c1' };

  test('nothing is ready before the connection', () => {
    expect(destinationReady(null)).toBe(false);
    expect(destinationReady({ ...emptyDestination('gitlab'), newName: 'api', mode: 'new' })).toBe(false);
  });

  test('existing needs a picked repository, new needs a valid name', () => {
    expect(destinationReady(connected)).toBe(false);
    expect(
      destinationReady({ ...connected, repository: { full_name: 'a/b', clone_url: 'https://bitbucket.org/a/b.git' } }),
    ).toBe(true);
    expect(destinationReady({ ...connected, provider: 'gitlab', mode: 'new', newName: 'api' })).toBe(true);
    expect(destinationReady({ ...connected, provider: 'gitlab', mode: 'new', newName: 'my api' })).toBe(false);
  });

  test('a new Bitbucket repository needs its workspace slug; GitLab does not', () => {
    expect(destinationReady({ ...connected, mode: 'new', newName: 'api' })).toBe(false);
    expect(destinationReady({ ...connected, mode: 'new', newName: 'api', namespace: 'acme' })).toBe(true);
    expect(destinationReady({ ...connected, provider: 'gitlab', mode: 'new', newName: 'api' })).toBe(true);
  });
});

test('validRepositoryName accepts what all three providers accept', () => {
  for (const name of ['api', 'my-api_2', 'site.io']) expect(validRepositoryName(name)).toBe(true);
  for (const name of ['', ' ', '.', '..', 'a/b', 'a b', 'x'.repeat(101)]) expect(validRepositoryName(name)).toBe(false);
});
