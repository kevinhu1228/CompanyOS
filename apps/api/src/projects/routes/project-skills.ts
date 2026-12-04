import { ManifestWriteRefusedError } from '../manifest-io';
import { configCommitMessage } from '../lib/config-commit-message';
// POST /v1/projects/:projectId/skills — create a skill on the default branch.
//
// The Skills catalog's "New" control has two ways in: a configure chat session
// (an agent edits the repo on a branch — needs a model) and this form path,
// which commits `skills/<slug>/SKILL.md` directly. The form path needs no
// model, so a free account without a paid model can still create a skill —
// that was a dead end before (dogfood journey `skill-create-assign`: the chat
// turn stops with "requires a paid plan" and the model picker offers only
// Upgrade / Connect provider).
//
// Manager-gated on project.skill.write (the same leaf the agent-config editor
// and every other customize mutation use), threaded through
// assertProjectCapability so the agent-grant fold fires. One commit per
// create, straight onto the default branch — the same direct-commit shape the
// v2 agent-config PUT uses (routes/agent-config.ts), so the file lands
// immediately and the catalog's next config read sees it.

import { createRoute, z } from '@hono/zod-openapi';
import { slugifySlug } from '@kortix/manifest-schema';
import { stringify as stringifyYaml } from 'yaml';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';

import { PROJECT_ACTIONS } from '../../iam/actions';
import { auth, boundedIssues, errors, json } from '../../openapi';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/branches';
import { isRepoFileNotFoundError, readRepoFile, listRepoFiles } from '../git/files';
import { isRemotePushPolicyRejection } from '../git/mirror';
import {
  assertAgentSessionWorkspaceAllowsRepository,
  assertProjectCapability,
  loadProjectForUser,
} from '../lib/access';
import { projectsApp } from '../lib/app';
import { withProjectGitAuth } from '../lib/git';

import { addedManifestErrors, readManifest, manifestWrites, synthesizeBlankManifest } from '../manifest-io';
import { resolveBranchTip } from '../git/commits';
import { refreshMirror } from '../git/mirror';
import { invalidateProjectResourceConfig } from '../lib/project-resources';
import { refusedServedConfigPaths, volumeServedWriteRule } from '../lib/config-volume-head';
import { isVolumeVersion, saveConfigChange } from '../lib/config-save';
import { loadManifestForEdit, manifestReadRefusal } from '../lib/triggers';
import { configReaderAt, rethrowConfigVolumeUnavailable } from '../config-source';
import { requestConfigWriter } from '../../middleware/config-writer';
import { planSkillRemoval } from '../lib/skill-removal';
import { logger } from '../../lib/logger';
import { isRepositoryDisconnectedError } from '../../shared/repository-health';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';

/** Longest name/description the route accepts. Bounds one line of YAML. */
const SKILL_NAME_MAX = 100;
const SKILL_DESCRIPTION_MAX = 1024;

const RemoveSkillSchema = z.object({ folder: z.string().min(1).max(1024), confirm: z.literal(true) });

const CreateSkillSchema = z.object({
  body: z.string().optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(SKILL_NAME_MAX)
    // One YAML line, like the description: a newline would turn the name into
    // a block scalar the summary reader cannot parse.
    .transform((value) => value.replace(/\r?\n/g, ' ')),
  description: z
    .string()
    .trim()
    .max(SKILL_DESCRIPTION_MAX)
    // A description is one YAML line; a newline would turn it into a block
    // scalar the summary reader cannot parse.
    .transform((value) => value.replace(/\r?\n/g, ' '))
    .optional(),
});
type CreateSkillInput = z.infer<typeof CreateSkillSchema>;

/** The committed file's full text: frontmatter (real YAML, the same writer
 *  `serializeAgentMarkdown` uses) plus the supplied or starter body. `lineWidth: 0` keeps
 *  every scalar on one line, which is what the summary's frontmatter reader
 *  parses. */
function renderSkillMarkdown(skill: CreateSkillInput): string {
  const frontmatter: Record<string, string> = { name: skill.name };
  if (skill.description) frontmatter.description = skill.description;
  const header = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd();
  const body = skill.body?.trim() ? skill.body : [
    `# ${skill.name}`,
    '',
    ...(skill.description ? [skill.description, ''] : []),
    'Describe when the agent should load this skill and what to do. Edit this file',
    'in the repo, or ask an agent in chat to extend it.',
    '',
  ].join('\n');
  return `---\n${header}\n---\n\n${body}`;
}

/** Whether `predicate` holds for the error or any error in its cause chain. */
function hasCause(error: unknown, predicate: (candidate: unknown) => boolean): boolean {
  for (let depth = 0, current = error; current && depth < 5; depth += 1) {
    if (predicate(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function registerProjectSkillsRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/skills/remove', tags: ['projects'],
    summary: 'Remove a selected project skill folder, including edits', ...auth,
    request: {
      params: z.object({ workspaceId: z.string() }),
      body: { content: { 'application/json': { schema: RemoveSkillSchema } } },
    },
    responses: { 200: json(z.object({ ok: z.literal(true), commitSha: z.string().openapi({ description: 'The new commit, or on a workspace served from its config volume the new config version id (`vc_…`).' }), removed: z.array(z.string()) }), 'Removed skill'), ...errors(400, 403, 404, 409, 422, 502, 503) },
  }), async (c: Context<AppEnv>) => {
    const projectId = workspaceIdParam(c);
    if (!projectId) return c.json({ error: 'Not found' }, 404);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId);
    for (const action of [PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_AGENT_WRITE]) {
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
    }
    const body = RemoveSkillSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Explicit confirmation of whole-folder removal is required' }, 400);
    // A workspace served from its config volume saves this removal there,
    // before any git read. Every removal deletes the folder's SKILL.md
    // (`planSkillRemoval` requires it), so that path decides as the commit
    // writer would; a path the rule does not take goes on to the writer,
    // which checks every path of the commit.
    const served = await volumeServedWriteRule(loaded.row, loaded.row.defaultBranch);
    if (refusedServedConfigPaths(served, [`${body.data.folder}/SKILL.md`]).length > 0) return removeSkillOnVolume(c, loaded, body.data.folder);
    const project = await withProjectGitAuth(loaded.row);
    try {
      await refreshMirror(project, true);
      const commit = await resolveBranchTip(project, project.defaultBranch);
      // git-only: the git tip this removal commits on; a workspace served from its config volume saves above.
      const manifest = await readManifest(project, { rethrowReadErrors: true });
      if (!manifest || manifest.commit !== commit || manifest.revision === undefined) {
        return c.json({ error: 'A readable committed manifest is required; refresh and retry' }, 409);
      }
      let plan;
      try {
        // git-only: the files of the git commit this removal deletes from.
        plan = planSkillRemoval(manifest.raw, (await listRepoFiles(project, commit)).map((file) => file.path), body.data.folder);
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      const added = addedManifestErrors(manifest.raw, plan.raw);
      if (added.length > 0) return c.json({ error: 'Removal would leave invalid project configuration', ...boundedIssues(added) }, 409);
      manifest.raw = plan.raw;
      const writes = manifestWrites(manifest);
      // An imported manifest inside the removed folder would leave dangling imports.
      if ([manifest.path, ...writes.alsoExpect.map((file) => file.path)].some((path) => path?.startsWith(`${body.data.folder}/`))) {
        return c.json({ error: 'Skill folder contains manifest configuration' }, 409);
      }
      const result = await commitMultipleFilesToBranch(project, {
        files: writes.files, deletes: [...plan.deletes, ...writes.deletes], alsoExpect: writes.alsoExpect,
        branch: project.defaultBranch, expectedCommit: commit,
        expectedFileRevision: { path: manifest.path || loaded.row.manifestPath || 'kortix.yaml', sha: manifest.revision, candidatePaths: manifest.candidatePaths },
        message: configCommitMessage(`chore: remove project skill ${body.data.folder}`),
      });
      invalidateProjectResourceConfig(projectId);
      return c.json({ ok: true as const, commitSha: result.commitSha, removed: plan.deletes }, 200);
    } catch (error) {
      if (error instanceof ManifestWriteRefusedError) throw error;
      if (error instanceof GitFileRevisionConflictError || isRemotePushPolicyRejection(error)) {
        return c.json({ error: error.message }, 409);
      }
      // A disconnected repository needs a person to act: the global handler
      // answers the shared 409 that names the fix (KRTX-2979).
      if (hasCause(error, isRepositoryDisconnectedError)) throw error;
      // Git output can carry the remote URL, so the cause goes to the log only.
      logger.warn('[skills] remove failed', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ error: 'Could not remove the skill from the repository' }, 502);
    }
  });
  projectsApp.openapi(
  createRoute({
    method: 'post',
    path: '/{workspaceId}/skills',
    tags: ['projects'],
    summary: 'Create a skill on the default branch',
    ...auth,
    request: {
      params: z.object({ workspaceId: z.string() }),
      body: { content: { 'application/json': { schema: CreateSkillSchema } } },
    },
    responses: {
      201: json(
        z.object({
          ok: z.literal(true),
          slug: z.string(),
          path: z.string(),
        }),
        'Created skill',
      ),
      ...errors(400, 403, 404, 409, 422, 502, 503),
    },
  }),
  async (c: Context<AppEnv>) => {
    const projectId = workspaceIdParam(c);
    if (!projectId) return c.json({ error: 'Not found' }, 404);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    // A session whose workspace denies repository access must not reach the
    // repo, even with project.skill.write — the same gate every other
    // repo-writing route folds in before its capability check.
    await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId);
    await assertProjectCapability(
      c,
      loaded.userId,
      loaded.row.accountId,
      projectId,
      PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
    );

    const parsed = CreateSkillSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid body', code: 'invalid_body', ...boundedIssues(parsed.error.issues) },
        400,
      );
    }
    const skill = parsed.data;

    const slug = slugifySlug(skill.name, 'skill');
    const path = `skills/${slug}/SKILL.md`;

    // A workspace served from its config volume saves this create there,
    // before any git read. The SKILL.md is the one path every create writes;
    // its registration can land in an imported file instead of the manifest.
    const served = await volumeServedWriteRule(loaded.row, loaded.row.defaultBranch);
    if (refusedServedConfigPaths(served, [path]).length > 0) return createSkillOnVolume(c, loaded, skill, slug, path);
    const gitProject = await withProjectGitAuth(loaded.row);
    try {
      // git-only: the slug check of the git branch this create commits to; a workspace served from its config volume saves above.
      await readRepoFile(gitProject, path);
      // The file reads back: this slug is taken.
      return c.json(
        { error: `A skill named "${slug}" already exists`, code: 'skill_exists' },
        409,
      );
    } catch (err) {
      // Only a missing file means the slug is free. Any other read error is a
      // repo problem: failing open here would let a transient mirror error
      // turn the create into a silent overwrite of an existing skill.
      if (!isRepoFileNotFoundError(err)) {
        return c.json(
          {
            error: `Failed to read the workspace repo: ${(err as Error).message || String(err)}`,
            code: 'repo_read',
          },
          502,
        );
      }
      // Not there — the normal case.
    }

    try {
      const content = renderSkillMarkdown(skill);
      const message = `feat: add skill ${slug}`;
      await refreshMirror(gitProject, true);
      const commit = await resolveBranchTip(gitProject, gitProject.defaultBranch);
      // A project lists a skill only when kortix.yaml registers it
      // (`skills.<name>: <folder>`), so the SKILL.md and its registration land
      // in one commit (KRTX-2543). A project with no kortix.yaml gets the one
      // it already runs as (`synthesizeBlankManifest`). Same guards as removal.
      // git-only: the git tip this create commits on; a workspace served from its config volume saves above.
      const read = await readManifest(gitProject, { rethrowReadErrors: true });
      if (read && (read.commit !== commit || read.revision === undefined)) {
        return c.json({ error: 'A readable committed manifest is required; refresh and retry' }, 409);
      }
      const manifest = read ?? synthesizeBlankManifest({ name: loaded.row.name, manifestPath: loaded.row.manifestPath });
      const registered = registerSkill(manifest, slug);
      if ('status' in registered) return c.json(registered.body, registered.status);
      manifest.raw = registered.raw;
      const writes = manifestWrites(manifest);
      await commitMultipleFilesToBranch(gitProject, {
        files: [...writes.files, { path, content }],
        deletes: writes.deletes,
        alsoExpect: writes.alsoExpect,
        branch: gitProject.defaultBranch,
        expectedCommit: commit,
        expectedFileRevision: {
          path: manifest.path || loaded.row.manifestPath || 'kortix.yaml',
          sha: manifest.revision ?? null,
          candidatePaths: manifest.candidatePaths,
        },
        message: configCommitMessage(message),
      });
      invalidateProjectResourceConfig(projectId);
    } catch (err) {
      if (err instanceof ManifestWriteRefusedError) throw err;
      if (err instanceof GitFileRevisionConflictError) {
        return c.json({ error: err.message }, 409);
      }
      if (isRemotePushPolicyRejection(err)) {
        return c.json(
          { error: 'The repository rejected the push', code: 'push_policy' },
          409,
        );
      }
      rethrowDatabaseError(err);
      return c.json(
        { error: `Failed to commit the skill: ${(err as Error).message || String(err)}` },
        502,
      );
    }

    return c.json({ ok: true as const, slug, path }, 201);
  },
);
}

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/**
 * The skill registry of `manifest` with `slug` added at `skills/<slug>`, or
 * the answer that refuses it: 409 `skill_exists`, 409 `manifest_invalid`.
 */
function registerSkill(manifest: { raw: Record<string, unknown> }, slug: string): { raw: Record<string, unknown> } | { status: 409; body: Record<string, unknown> } {
  const registry = manifest.raw.skills;
  const skills = registry && typeof registry === 'object' && !Array.isArray(registry) ? (registry as Record<string, unknown>) : {};
  if (slug in skills) return { status: 409, body: { error: `A skill named "${slug}" already exists`, code: 'skill_exists' } };
  const next = { ...manifest.raw, skills: { ...skills, [slug]: `skills/${slug}` } };
  const added = addedManifestErrors(manifest.raw, next);
  if (added.length > 0) return { status: 409, body: { error: 'The skill would leave invalid project configuration', code: 'manifest_invalid', ...boundedIssues(added) } };
  return { raw: next };
}

/**
 * The manifest a skill write on the config volume edits, or the answer to a
 * read that failed, as the agent routes answer it: a database error and an
 * outage go to the global handler (the generic 500, 503
 * `config_volume_unavailable`); a version with no kortix.yaml is 409
 * `config_volume_no_manifest`; a storage refusal keeps its status and code.
 */
async function manifestForVolumeSkillWrite(c: Context<AppEnv>, loaded: LoadedProject) {
  try {
    return await loadManifestForEdit(loaded.row, undefined, { rethrowReadErrors: true });
  } catch (error) {
    rethrowDatabaseError(error);
    rethrowConfigVolumeUnavailable(error);
    const refused = manifestReadRefusal(error);
    if (refused) return c.json(refused.body, refused.status);
    return c.json({ error: (error as Error).message || 'failed to read manifest', code: 'manifest_read' }, 400);
  }
}

/**
 * A skill create on a workspace served from its config volume: the slug
 * check, the registration and the SKILL.md read and saved at the version the
 * manifest was read at (`saveConfigChange`). The answers are the git path's.
 */
async function createSkillOnVolume(c: Context<AppEnv>, loaded: LoadedProject, skill: CreateSkillInput, slug: string, path: string) {
  const manifest = await manifestForVolumeSkillWrite(c, loaded);
  if (manifest instanceof Response) return manifest;
  if (!isVolumeVersion(manifest.commit)) return c.json({ error: 'A readable committed manifest is required; refresh and retry' }, 409);
  const reader = await configReaderAt(loaded.row, manifest.commit);
  try {
    await reader.readFile(path);
    return c.json({ error: `A skill named "${slug}" already exists`, code: 'skill_exists' }, 409);
  } catch (err) {
    rethrowDatabaseError(err);
    rethrowConfigVolumeUnavailable(err);
    if (!isRepoFileNotFoundError(err)) {
      return c.json({ error: `Failed to read the workspace config: ${(err as Error).message || String(err)}`, code: 'repo_read' }, 502);
    }
  }
  const registered = registerSkill(manifest, slug);
  if ('status' in registered) return c.json(registered.body, registered.status);
  manifest.raw = registered.raw;
  const writes = manifestWrites(manifest);
  const saved = await saveConfigChange(requestConfigWriter(c, loaded.row.accountId), loaded.row, {
    files: [...writes.files, { path, content: renderSkillMarkdown(skill) }],
    removes: writes.deletes,
    base: manifest.commit,
    message: `feat: add skill ${slug}`,
  }, manifest.path || loaded.row.manifestPath || 'kortix.yaml');
  if (!saved.ok) return c.json(saved.body, saved.status);
  invalidateProjectResourceConfig(loaded.row.projectId);
  return c.json({ ok: true as const, slug, path }, 201);
}

/**
 * A skill removal on a workspace served from its config volume: the plan is
 * made from the files of the version the manifest was read at, and saved on
 * it (`saveConfigChange`). `commitSha` is the new version id.
 */
async function removeSkillOnVolume(c: Context<AppEnv>, loaded: LoadedProject, folder: string) {
  const manifest = await manifestForVolumeSkillWrite(c, loaded);
  if (manifest instanceof Response) return manifest;
  if (!isVolumeVersion(manifest.commit)) return c.json({ error: 'A readable committed manifest is required; refresh and retry' }, 409);
  const files = await (await configReaderAt(loaded.row, manifest.commit)).listFiles();
  let plan;
  try {
    plan = planSkillRemoval(manifest.raw, files.map((file) => file.path), folder);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
  const added = addedManifestErrors(manifest.raw, plan.raw);
  if (added.length > 0) return c.json({ error: 'Removal would leave invalid project configuration', ...boundedIssues(added) }, 409);
  manifest.raw = plan.raw;
  const writes = manifestWrites(manifest);
  // The manifest and every file it imports: a volume read carries no blob revisions, so `alsoExpect` is empty there.
  const configFiles = [manifest.path, ...(manifest.imports?.files ?? []).map((file) => file.path), ...writes.alsoExpect.map((file) => file.path)];
  if (configFiles.some((path) => path?.startsWith(`${folder}/`))) {
    return c.json({ error: 'Skill folder contains manifest configuration' }, 409);
  }
  const saved = await saveConfigChange(requestConfigWriter(c, loaded.row.accountId), loaded.row, {
    files: writes.files,
    removes: [...plan.deletes, ...writes.deletes],
    base: manifest.commit,
    message: `chore: remove project skill ${folder}`,
  }, manifest.path || loaded.row.manifestPath || 'kortix.yaml');
  if (!saved.ok) return c.json(saved.body, saved.status);
  invalidateProjectResourceConfig(loaded.row.projectId);
  return c.json({ ok: true as const, commitSha: saved.version.id, removed: plan.deletes }, 200);
}
