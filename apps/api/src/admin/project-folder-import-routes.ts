/**
 * Admin: copy a workspace's repository content into the project folder of its
 * Files (Config Volume Plan P6.1),
 * `POST /v1/admin/api/projects/:id/project-folder/import` (`?dry_run=1`).
 *
 * Operator only: `admin/index.ts` calls `registerProjectFolderImportRoutes()`
 * after its `supabaseAuth` + `requireAdmin` gate (a platform `admin` or
 * `super_admin`); no project membership is needed. Synchronous: more than
 * `PROJECT_FOLDER_IMPORT_ROUTE_LIMITS` (500 files, 25 MB) for the Drive is
 * refused with 413 `project_folder_import_use_script` and the batch script's
 * name. The import, its refusals and its audit event are
 * `projects/config-volume/project-folder-import.ts`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../types';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { logger } from '../lib/logger';
import { isUuid } from '../shared/validate';
import { loadProjectFolderImport } from '../projects/surface';

export const projectFolderImportApp = makeOpenApiApp<AppEnv>();

const Count = z.object({ files: z.number().int(), bytes: z.number().int() });
const UncopyableReason = z.enum(['symlink', 'submodule', 'file_too_large', 'path_rejected', 'path_too_long', 'name_too_long', 'collision']);

const ProjectFolderImportAnswer = z
  .object({
    project_id: z.string(),
    git_sha: z.string().openapi({ description: 'The default-branch commit the import read, pinned once.' }),
    status: z.enum(['copied', 'already_copied', 'would_copy']).openapi({ description: '`would_copy`: a dry run. `already_copied`: no file was written.' }),
    folder: z.string().openapi({ description: 'The project folder: `/Project` on the project drive.' }),
    drive_id: z.string().nullable().openapi({ description: 'The project drive; null in a dry run of a workspace that has none yet.' }),
    config_version_id: z.string().openapi({ description: 'The config volume version that holds the config files at `git_sha`.' }),
    config_tree_sha256: z.string().openapi({ description: "The config import's `tree_sha256` of the config files at `git_sha`." }),
    census: z
      .object({ volume: Count, drive_memory: Count, drive_apps: Count, drive_other: Count })
      .openapi({ description: 'Files and bytes per place: the config volume, and Memory/, Apps/ and the rest of the project folder.' }),
    copied: Count.extend({ paths: z.array(z.string()) }).openapi({
      description: 'Files written by this run (in a dry run: the files a real run writes now). `paths`: git paths, at most 200.',
    }),
    unchanged: Count.openapi({ description: "Files the Drive holds with git's bytes already." }),
    skipped: Count.extend({ paths: z.array(z.object({ path: z.string(), drive_path: z.string() })) }).openapi({
      description: 'Files the Drive holds with other bytes, or with a folder in the way: kept as they are, never overwritten. At most 200 paths.',
    }),
    uncopyable: Count.extend({
      reasons: z.record(UncopyableReason, z.number().int()),
      paths: z.array(z.object({ path: z.string(), reason: UncopyableReason })),
    }).openapi({
      description:
        "Paths not copied: a symlink, a submodule, a file over the Drive's file limit, a path the Drive's path rule refuses, a path storage refuses (over 4,096 bytes, or a name over 255), a collision (dry run). At most 200 paths.",
    }),
    executables: z.number().int().openapi({ description: 'Files of `copied` written with mode 0o755.' }),
    proof: z
      .object({
        volume_version_id: z.string(),
        git_paths: z.number().int(),
        volume: z.number().int(),
        drive: z.number().int(),
        both: z.number().int(),
        neither: z.number().int(),
        neither_paths: z.array(z.object({ path: z.string(), why: z.enum(['uncopyable', 'skipped', 'absent']) })),
      })
      .openapi({
        description:
          "Where every path of the commit is, from listings taken after the writes: the config volume at its head (`volume_version_id`) and the Drive's `/Project`. " +
          "Each path counts once: `volume`, `drive`, `both` or `neither` (a file at its path with git's size). An uncopyable or a skipped path is `neither`; `neither_paths` lists each with why (at most 200). " +
          'A run put every path in one place when `both` is 0 and no `neither` path is `absent`. In a dry run, what a real run would copy is `absent`.',
      }),
    timings_ms: z.object({ git: z.number(), volume_read: z.number(), drive_read: z.number(), write: z.number() }),
  })
  .openapi('ProjectFolderImport');

/** Registers the import route. `admin/index.ts` calls it, then mounts the app under `/api/projects`. */
export function registerProjectFolderImportRoutes(): void {
  projectFolderImportApp.openapi(
    createRoute({
      method: 'post',
      path: '/{id}/project-folder/import',
      tags: ['admin'],
      summary: "Copy a workspace's repository content into the project folder of its Files (operator)",
      description:
        'Copies every path of the default-branch tip that is no config path into `/Project` on the project drive: memory/ to `/Project/Memory/`, apps/<name>/ to `/Project/Apps/<name>/`, any other path under `/Project/`. ' +
        "Config paths stay on the config volume (the config import's classification). " +
        "Idempotent: a file the Drive holds with git's bytes is left, one with other bytes is kept and listed in `skipped`, nothing is deleted. " +
        '`dry_run=1` writes nothing and answers the census, the uncopyable paths and the proof. ' +
        'Refuses before any write, with a stable `code`: 404 `project_not_found`; 409 `config_import_no_repository`, `config_volume_missing` (no config volume version: import the config first), ' +
        "`config_import_stale` (the tip's config files differ from the config volume head, with `paths`), `project_folder_taken` (`/Project` holds files or grants Kortix did not make), " +
        '`project_folder_collision` (paths that would merge on the Drive, with `paths`), and the config import\'s refusals of the tip; ' +
        '413 `project_folder_import_use_script` over 500 files or 25 MB for the Drive (run the batch script); 502 `project_folder_fetch_failed`.',
      ...auth,
      request: {
        params: z.object({ id: z.string() }),
        query: z.object({ dry_run: z.enum(['0', '1', 'true', 'false']).optional() }),
      },
      responses: {
        200: json(ProjectFolderImportAnswer, 'Copied, already copied, or what a real run copies (dry run)'),
        ...errors(401, 403, 404, 409, 413, 422, 500, 502, 503),
      },
    }),
    async (c) => {
      const { id: projectId } = c.req.valid('param');
      const { dry_run } = c.req.valid('query');
      if (!isUuid(projectId)) return c.json({ error: 'Project not found', code: 'project_not_found' }, 404);
      const dryRun = dry_run === '1' || dry_run === 'true';
      const m = await loadProjectFolderImport();
      const operator = c.get('userId') ?? null;
      try {
        const result = await m.importProjectFolderFromGit(projectId, {
          limits: m.PROJECT_FOLDER_IMPORT_ROUTE_LIMITS,
          dryRun,
          actor: { via: 'operator', userId: operator },
        });
        logger.info(`[project-folder-import] operator ${operator ?? '-'}: project ${projectId} ${result.status} at git ${result.git_sha}`);
        return c.json(result, 200);
      } catch (err) {
        if (err instanceof m.ProjectFolderImportRefusedError || err instanceof m.ConfigImportRefusedError) {
          logger.info(`[project-folder-import] operator ${operator ?? '-'}: project ${projectId} refused ${err.code}`);
          return c.json({ error: err.message, code: err.code, ...err.detail }, err.status);
        }
        if (err instanceof m.ProjectFolderVerifyError) {
          logger.error(`[project-folder-import] project ${projectId}: ${err.message}`);
          return c.json({ error: err.message, code: 'project_folder_verify_failed', paths: err.paths.slice(0, m.PROJECT_FOLDER_ANSWER_PATHS) }, 500);
        }
        if (err instanceof m.DriveStorageError) {
          logger.warn(`[project-folder-import] project ${projectId}: Platinum ${err.status} ${err.code ?? ''}: ${err.message}`);
          const body = { code: err.code ?? 'drive_storage_error', ...(err.detail ? { detail: err.detail } : {}) };
          // The Drive's own refusals keep their status: its storage limits (403, 413, 422), a path that exists now (409).
          if (err.status === 403 || err.status === 409 || err.status === 413 || err.status === 422) return c.json({ error: err.message, ...body }, err.status);
          return c.json({ error: `Platinum answered ${err.status}: ${err.message}`, ...body }, err.status === 503 ? 503 : 502);
        }
        throw err;
      }
    },
  );
}
