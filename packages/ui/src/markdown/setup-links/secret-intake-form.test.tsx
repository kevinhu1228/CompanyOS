import { afterEach, expect, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { RadioGroup } from '../../primitives/radio-group';
import { SecretIntakeForm } from './secret-intake-form';

const originalFetch = globalThis.fetch;
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  globalThis.fetch = originalFetch;
});

test.each(['connector', 'runtime', undefined] as const)('shows %s delivery before accepting a value', async (scope) => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', fields: [{ name: 'DEMO_KEY', label: null, description: null }],
    expires_at: '2099-01-01T00:00:00Z', scope,
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const html = JSON.stringify(renderer?.toJSON());
  expect(html).toContain(scope === 'runtime' ? 'Delivery: runtime' : scope === 'connector' ? 'Delivery: connector' : 'Delivery scope is unavailable');
  expect(html).toContain('DEMO_KEY');
  if (scope === 'runtime') expect(html).toContain('Agent code can read it');
  if (scope === 'connector') expect(html).toContain('never enters the sandbox environment');
});

test('a provider key link says the gateway uses it and no sandbox receives it', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', fields: [{ name: 'DEMO_API_KEY', label: null, description: null }],
    expires_at: '2099-01-01T00:00:00Z', scope: 'provider',
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const html = JSON.stringify(renderer?.toJSON());
  expect(html).toContain('Delivery: model provider key');
  expect(html).toContain('it never enters a sandbox');
  expect(html).not.toContain('Delivery scope is unavailable');
});

test('the full form points the encryption promise at the disclosed delivery scope', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', fields: [{ name: 'DEMO_KEY', label: null, description: null }],
    expires_at: '2099-01-01T00:00:00Z', scope: 'connector',
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" />); });
  const html = JSON.stringify(renderer?.toJSON());
  expect(html).toContain('Encrypted at rest. Delivery follows the scope shown above.');
  expect(html).toContain('Delivery: connector');
});

test('a website login link shows its sites, starts private, and submits the login', async () => {
  const posts: unknown[] = [];
  globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, saved: ['CRM_LOGIN'] });
    }
    return Response.json({
      project_name: 'Synthetic project', scope: 'browser', requester: { label: 'Ada' },
      fields: [{ name: 'CRM_LOGIN', label: null, description: null, sites: ['app.example.test'] }],
      expires_at: '2099-01-01T00:00:00Z',
    });
  }, { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const root = renderer!.root;
  const html = JSON.stringify(renderer?.toJSON());
  expect(html).toContain('A website login for app.example.test.');
  expect(html).toContain('The agent sees only its name.');

  const username = root.findByProps({ id: 'login-CRM_LOGIN-username' });
  const password = root.findByProps({ id: 'login-CRM_LOGIN-password' });
  expect(password.props.type).toBe('password');
  // A login acts as one person: "Only Ada" is preselected.
  expect(root.findByType(RadioGroup).props.value).toBe('requester');

  // Nothing is sent until both parts are filled.
  const save = () => root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  await act(async () => { save(); });
  expect(posts).toEqual([]);
  expect(JSON.stringify(renderer?.toJSON())).toContain('Enter a username and a password.');

  await act(async () => { username.props.onChange({ target: { value: '  ada@example.test ' } }); });
  await act(async () => { password.props.onChange({ target: { value: ' pw with spaces ' } }); });
  await act(async () => { save(); });
  expect(posts).toEqual([
    { logins: { CRM_LOGIN: { username: 'ada@example.test', password: ' pw with spaces ' } }, only_requester: true },
  ]);
  expect(JSON.stringify(renderer?.toJSON())).toContain('Login saved');
});

// Password managers (Chrome's, 1Password, Bitwarden) generate, offer and save a
// password only on a real form: a named credential, a `new-password` field and a
// submit. The name is the secret's, never the Kortix sign-in account's.
test('a secret is a password-manager form that saves what the manager filled', async () => {
  const posts: unknown[] = [];
  globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, saved: ['DB_PASSWORD'] });
    }
    return Response.json({
      project_name: 'Synthetic project', scope: 'runtime',
      fields: [{ name: 'DB_PASSWORD', label: null, description: null }],
      expires_at: '2099-01-01T00:00:00Z',
    });
  }, { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const root = renderer!.root;

  const form = root.findByType('form');
  // A form that ever submits natively posts: a value never lands in the URL.
  expect(form.props.method).toBe('post');
  const name = root.findByProps({ autoComplete: 'username' });
  expect(name.props).toMatchObject({ value: 'DB_PASSWORD', hidden: true, readOnly: true });
  const secret = root.findByProps({ id: 'secret-DB_PASSWORD' });
  expect(secret.props).toMatchObject({ type: 'password', autoComplete: 'new-password' });
  expect(root.findAll((node) => node.type === 'button' && node.props.type === 'submit')).toHaveLength(1);

  // The manager fills the field (an input event), then the form submits.
  await act(async () => { secret.props.onChange({ target: { value: 'Generated-Pw_9x!' } }); });
  let prevented = false;
  await act(async () => { form.props.onSubmit({ preventDefault: () => { prevented = true; } }); });
  expect(prevented).toBe(true);
  expect(posts).toEqual([{ values: { DB_PASSWORD: 'Generated-Pw_9x!' } }]);
  expect(JSON.stringify(renderer?.toJSON())).toContain('Saved securely');
});

test('Enter saves a one-field form natively and never half a several-field form', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', scope: 'runtime',
    fields: [{ name: 'KEY_ID', label: null, description: null }, { name: 'KEY_SECRET', label: null, description: null }],
    expires_at: '2099-01-01T00:00:00Z',
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const root = renderer!.root;
  // Several fields: one secret each, so the manager offers no single credential name.
  expect(root.findAll((node) => node.props.autoComplete === 'username')).toHaveLength(0);
  let prevented = false;
  root.findByProps({ id: 'secret-KEY_ID' }).props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented = true; } });
  expect(prevented).toBe(true);
});

test('a website login names its username for the manager and keeps the password new', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', scope: 'browser', requester: null,
    fields: [{ name: 'CRM_LOGIN', label: null, description: null, sites: ['app.example.test'] }],
    expires_at: '2099-01-01T00:00:00Z',
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const root = renderer!.root;
  expect(root.findByProps({ id: 'login-CRM_LOGIN-username' }).props.autoComplete).toBe('username');
  // `new-password`: the browser never offers the Kortix sign-in password here.
  expect(root.findByProps({ id: 'login-CRM_LOGIN-password' }).props.autoComplete).toBe('new-password');
});

test('Enter in any field of several website logins never saves half of them', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({
    project_name: 'Synthetic project', scope: 'browser', requester: null,
    fields: [
      { name: 'CRM_LOGIN', label: null, description: null, sites: ['app.example.test'] },
      { name: 'MAIL_LOGIN', label: null, description: null, sites: ['mail.example.test'] },
    ],
    expires_at: '2099-01-01T00:00:00Z',
  }), { preconnect: originalFetch.preconnect });
  await act(async () => { renderer = create(<SecretIntakeForm token="synthetic-token" compact />); });
  const root = renderer!.root;
  for (const id of ['login-CRM_LOGIN-username', 'login-CRM_LOGIN-password', 'login-MAIL_LOGIN-username', 'login-MAIL_LOGIN-password']) {
    let prevented = false;
    root.findByProps({ id }).props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented = true; } });
    expect({ id, prevented }).toEqual({ id, prevented: true });
  }
});
