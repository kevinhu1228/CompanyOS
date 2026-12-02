/**
 * Workspace config versions: one versioned store per workspace for
 * `kortix.yaml`, `agents/`, `skills/`, prompts, `workflows/`, `tools/` and the
 * other config files.
 *
 * Every change to config is one version with an author and a message. The
 * store is git (a version id is the commit sha on the project's default
 * branch) or, for a project with the `config_volume` flag, the config volume
 * (a version id the API assigns). A client never needs to know which.
 */
import { z } from 'zod';

/** A version id: a commit sha (git store) or a config volume version id. */
export const ConfigVersionIdSchema = z.string().min(1);
export type ConfigVersionId = z.infer<typeof ConfigVersionIdSchema>;

/**
 * Who made a version.
 * - `person`: `id` is the person's user id.
 * - `agent`: `id` is the `session_id` of the session whose agent made it.
 * - `system`: Kortix itself (a migration, a scheduled job); `id` is null.
 */
export const ConfigAuthorSchema = z.object({
  kind: z.enum(['person', 'agent', 'system']),
  id: z.string().nullable(),
  /** The name to show for the author. */
  label: z.string(),
});
export type ConfigAuthor = z.infer<typeof ConfigAuthorSchema>;

/** One saved state of the whole config. */
export const ConfigVersionSchema = z.object({
  id: ConfigVersionIdSchema,
  author: ConfigAuthorSchema,
  message: z.string(),
  /** ISO 8601 time the version was saved. */
  created_at: z.string(),
});
export type ConfigVersion = z.infer<typeof ConfigVersionSchema>;

/** One file a change writes: its repo-relative path and its whole new text. */
export const ConfigChangeFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
export type ConfigChangeFile = z.infer<typeof ConfigChangeFileSchema>;

/** A change saved as the new head version. */
export const ConfigChangeAppliedSchema = z.object({
  status: z.literal('applied'),
  version: ConfigVersionSchema,
});
export type ConfigChangeApplied = z.infer<typeof ConfigChangeAppliedSchema>;
