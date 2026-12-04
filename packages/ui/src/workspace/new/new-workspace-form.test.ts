import { describe, expect, test } from 'bun:test';

import { emptyDestination } from '../git/git-destination';
import { INITIAL_FORM_STATE, buildProvisionPayload, isSubmittable } from './new-workspace-form';

const GITLAB_EXISTING = {
  ...emptyDestination('gitlab'),
  connectionId: 'conn-1',
  repository: { full_name: 'acme/api', clone_url: 'https://gitlab.com/acme/api.git' },
};

describe('INITIAL_FORM_STATE', () => {
  test('defaults to a Kortix-managed repo on main, with no icon', () => {
    expect(INITIAL_FORM_STATE).toEqual({
      name: '',
      icon: null,
      source: 'managed',
      defaultBranch: 'main',
      accountId: null,
      // The two GitHub sources need an installation, and `github-import`
      // additionally a repository. Null on a `managed` default, where neither
      // is read — but present in the shape, so `isSubmittable`'s
      // `githubSourceReady` gate reads a defined field rather than
      // `undefined`.
      installationId: null,
      repoFullName: null,
      // No own Git: the managed repository.
      git: null,
      gitSourceWorkspaceId: null,
    });
  });
});

describe('isSubmittable — one form, no account to pick', () => {
  test('false while the name is empty', () => {
    expect(isSubmittable(INITIAL_FORM_STATE)).toBe(false);
  });

  test('true with a valid name: the managed source needs no account', () => {
    expect(isSubmittable({ ...INITIAL_FORM_STATE, name: 'suna-web' })).toBe(true);
  });

  test('false when the name breaks the charset rule', () => {
    expect(isSubmittable({ ...INITIAL_FORM_STATE, name: 'my/agi' })).toBe(false);
  });

  test('a GitHub source needs the account its installation lives in', () => {
    const github = {
      ...INITIAL_FORM_STATE,
      name: 'suna-web',
      source: 'github-create' as const,
      installationId: '84',
    };
    expect(isSubmittable(github)).toBe(false);
    expect(isSubmittable({ ...github, accountId: 'a1' })).toBe(true);
  });

  test('own Git picked: blocked until connected, a repository picked and a source workspace known — never managed instead', () => {
    const named = { ...INITIAL_FORM_STATE, name: 'suna-web', gitSourceWorkspaceId: 'w1' };
    expect(isSubmittable({ ...named, git: emptyDestination('gitlab') })).toBe(false);
    expect(isSubmittable({ ...named, git: { ...GITLAB_EXISTING, repository: null } })).toBe(false);
    expect(isSubmittable({ ...named, git: GITLAB_EXISTING, gitSourceWorkspaceId: null })).toBe(false);
    expect(isSubmittable({ ...named, git: GITLAB_EXISTING })).toBe(true);
    const fresh = { ...GITLAB_EXISTING, mode: 'new' as const, repository: null };
    expect(isSubmittable({ ...named, git: { ...fresh, newName: 'bad name' } })).toBe(false);
    expect(isSubmittable({ ...named, git: { ...fresh, newName: 'suna-web' } })).toBe(true);
  });
});

describe('buildProvisionPayload', () => {
  test('sends the trimmed name and seeds the starter', () => {
    const payload = buildProvisionPayload({ ...INITIAL_FORM_STATE, name: '  suna-web  ' });
    expect(payload.name).toBe('suna-web');
    expect(payload.seed_starter).toBe(true);
  });

  test('omits icon keys entirely when no icon is picked', () => {
    const payload = buildProvisionPayload({ ...INITIAL_FORM_STATE, name: 'x' });
    expect('icon' in payload).toBe(false);
    expect('icon_glyph' in payload).toBe(false);
  });

  test('sends icon for an emoji and never both icon keys', () => {
    const payload = buildProvisionPayload({
      ...INITIAL_FORM_STATE,
      name: 'x',
      icon: { emoji: '\u{1F680}' },
    });
    expect(payload.icon).toBe('\u{1F680}');
    expect('icon_glyph' in payload).toBe(false);
  });

  test('sends icon_glyph for a glyph and never both icon keys', () => {
    const payload = buildProvisionPayload({
      ...INITIAL_FORM_STATE,
      name: 'x',
      icon: { glyph: { name: 'Rocket', color: 'green' } },
    });
    expect(payload.icon_glyph).toEqual({ name: 'Rocket', color: 'green' });
    expect('icon' in payload).toBe(false);
  });

  test('own Git rides the provision as `git`, naming the source workspace', () => {
    const state = { ...INITIAL_FORM_STATE, name: 'x', gitSourceWorkspaceId: 'w1' };
    expect('git' in buildProvisionPayload(state)).toBe(false);
    expect(buildProvisionPayload({ ...state, git: GITLAB_EXISTING }).git).toEqual({
      source_workspace_id: 'w1',
      provider: 'gitlab',
      connection_id: 'conn-1',
      repository: { clone_url: 'https://gitlab.com/acme/api.git' },
    });
    const fresh = { ...GITLAB_EXISTING, mode: 'new' as const, repository: null, newName: ' api ' };
    expect(buildProvisionPayload({ ...state, git: fresh }).git).toEqual({
      source_workspace_id: 'w1',
      provider: 'gitlab',
      connection_id: 'conn-1',
      create: { name: 'api' },
    });
  });

  test('never sends account_id: the server picks the account for a new workspace', () => {
    expect('account_id' in buildProvisionPayload({ ...INITIAL_FORM_STATE, name: 'x' })).toBe(false);
    expect('account_id' in buildProvisionPayload({ ...INITIAL_FORM_STATE, name: 'x', accountId: 'a1' })).toBe(
      false,
    );
  });
});
