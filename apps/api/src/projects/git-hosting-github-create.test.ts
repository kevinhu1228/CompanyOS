import { expect, mock, test } from 'bun:test';
let ownerType = 'Organization';
let proofValid = true;
let created: Record<string, unknown> | undefined;
let minted = 0;
mock.module('./github', () => ({ getGitHubAppInstallation: async () => ({ id: 7, account: { login: 'example-owner', type: ownerType }, permissions: { administration: 'write', contents: 'write' } }), verifyGitHubInstallationAdmin: async () => { if (!proofValid) throw new Error('invalid proof'); return { login: 'example-owner' }; }, createInstallationToken: async () => { minted++; return { token: 'installation-secret' }; }, createRepo: async (input: Record<string, unknown>) => { created = input; return { id: 1, name: 'repo', full_name: 'example-owner/repo', clone_url: 'https://github.com/example-owner/repo.git', private: true, default_branch: 'main' }; } }));
const { createGitHubHostingRepository, GitHostingCreateBody } = await import('./git-hosting-github-create');
test('organization empty creation uses installation token after proof', async () => {
  ownerType = 'Organization';
  await createGitHubHostingRepository({ installation_id: '7', github_user_token: 'proof-secret', name: 'repo' });
  expect(created?.autoInit).toBe(false);
  expect(created?.auth).toMatchObject({ token: 'installation-secret', source: 'app_installation' });
});
test('personal empty creation uses verified user proof without minting', async () => {
  ownerType = 'User'; const before = minted;
  await createGitHubHostingRepository({ installation_id: '7', github_user_token: 'proof-secret', name: 'repo' });
  expect(created?.auth).toMatchObject({ token: 'proof-secret', source: 'user_token' });
  expect(minted).toBe(before);
});
test('invalid proof and conflicting namespace never create', async () => {
  created = undefined; proofValid = false;
  await expect(createGitHubHostingRepository({ installation_id: '7', github_user_token: 'bad', name: 'repo' })).rejects.toThrow();
  expect(created).toBeUndefined(); proofValid = true;
  await expect(createGitHubHostingRepository({ installation_id: '7', github_user_token: 'proof', name: 'repo', namespace: 'another-owner' })).rejects.toThrow();
  expect(created).toBeUndefined();
});

test('rejects mixed, incomplete, and missing credential choices', () => {
  for (const body of [{ name: 'repo' }, { name: 'repo', installation_id: '7' }, { name: 'repo', github_user_token: 'proof' }, { name: 'repo', connection_id: '00000000-0000-4000-8000-000000000001', installation_id: '7', github_user_token: 'proof' }]) expect(GitHostingCreateBody.safeParse(body).success).toBe(false);
});
