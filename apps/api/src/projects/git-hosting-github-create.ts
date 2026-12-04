import { z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { createInstallationToken, createRepo, getGitHubAppInstallation, verifyGitHubInstallationAdmin, type GitHubAuthContext } from './github';
import { normalizeGitHostingRepository } from './git-hosting';

export const GitHostingCreateBody = z.object({
  connection_id: z.string().uuid().optional(),
  installation_id: z.string().regex(/^\d+$/).optional(),
  github_user_token: z.string().min(1).optional(),
  name: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  namespace: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/).optional(),
}).strict().refine(value => value.connection_id ? !value.installation_id && !value.github_user_token : Boolean(value.installation_id && value.github_user_token), { message: 'Provide either connection_id or installation_id and github_user_token' });

/** Only an empty repository. Does not create a workspace or persist an installation grant. */
export async function createGitHubHostingRepository(input: { installation_id: string; github_user_token: string; name: string; namespace?: string }) {
  const parsed = GitHostingCreateBody.safeParse(input);
  if (!parsed.success) throw new HTTPException(400, { message: 'Invalid GitHub repository creation request' });
  const installation = await getGitHubAppInstallation(input.installation_id);
  try { await verifyGitHubInstallationAdmin(input.github_user_token, installation); }
  catch { throw new HTTPException(403, { message: 'GitHub installation administrator authorization required' }); }
  if (installation.permissions?.administration !== 'write' || installation.permissions?.contents !== 'write') throw new HTTPException(403, { message: 'GitHub installation requires administration and contents write permissions' });
  const owner = installation.account?.login;
  const ownerType = installation.account?.type ?? installation.target_type;
  if (!owner || !['User', 'Organization'].includes(ownerType ?? '')) throw new HTTPException(403, { message: 'GitHub installation unavailable' });
  if (input.namespace && input.namespace.toLowerCase() !== owner.toLowerCase()) throw new HTTPException(400, { message: 'Namespace must match the GitHub installation owner' });
  const auth: GitHubAuthContext = ownerType === 'User'
    ? { token: input.github_user_token, source: 'user_token', owner, ownerType: 'User' }
    : { token: (await createInstallationToken(input.installation_id)).token, source: 'app_installation', owner, ownerType: 'Organization', installationId: input.installation_id };
  const repository = await createRepo({ name: input.name, owner, isPrivate: true, autoInit: false, auth });
  return { repository: normalizeGitHostingRepository('github', repository) };
}
