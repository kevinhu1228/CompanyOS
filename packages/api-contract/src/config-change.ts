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

/**
 * The most paths one change names (files plus removes) and the most bytes
 * its files hold in all (UTF-8): the bounds of one config import request, so
 * a change never holds more than an import may.
 */
export const CONFIG_CHANGE_MAX_PATHS = 500;
export const CONFIG_CHANGE_MAX_BYTES = 25 * 1024 * 1024;
/** The most bytes (UTF-8) the message of one change holds: it is written into the record of every path the change names. */
export const CONFIG_CHANGE_MAX_MESSAGE_BYTES = 4096;

/** A C0 control character (U+0000–U+001F), DEL (U+007F) or a C1 control character (U+0080–U+009F): never part of a config path. */
export const CONFIG_PATH_CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** What git reads as a pathspec, not a path: a segment that starts with `:` (pathspec magic such as `:(top)`), or a leading `-` (an option). Never part of a config path. */
export const CONFIG_PATH_PATHSPEC = /(?:^|\/):|^-/;

/** A repo-relative config path: not empty, no control character, nothing git reads as a pathspec. */
const ConfigChangePathSchema = z
  .string()
  .min(1)
  .refine((path) => !CONFIG_PATH_CONTROL_CHARACTER.test(path), { message: 'A config path holds no control character.' })
  .refine((path) => !CONFIG_PATH_PATHSPEC.test(path), { message: 'No segment of a config path starts with ":", and the path does not start with "-".' });

/** One file a change writes: its repo-relative path and its whole new text. */
export const ConfigChangeFileSchema = z.object({
  path: ConfigChangePathSchema,
  content: z.string(),
});
export type ConfigChangeFile = z.infer<typeof ConfigChangeFileSchema>;

/** A change saved as the new head version. */
export const ConfigChangeAppliedSchema = z.object({
  status: z.literal('applied'),
  version: ConfigVersionSchema,
});
export type ConfigChangeApplied = z.infer<typeof ConfigChangeAppliedSchema>;

/**
 * A change to save as one version (Config Volume Plan P4.1): the files it
 * writes, whole, and the paths it removes. A change carries only the files it
 * changed, so it never writes back an old copy of another file.
 */
export const ConfigChangeRequestSchema = z
  .object({
    files: z.array(ConfigChangeFileSchema),
    /** Repo-relative paths to remove; a rename is one remove plus one file. */
    removes: z.array(ConfigChangePathSchema),
    /** The version the writer read. */
    base: ConfigVersionIdSchema,
    /** At most {@link CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes (UTF-8). */
    message: z.string().refine((message) => new TextEncoder().encode(message).byteLength <= CONFIG_CHANGE_MAX_MESSAGE_BYTES, {
      message: `The message of a change holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes.`,
    }),
    /** A person who checked a secret finding saves anyway. Ignored for anything but a person's full identity. */
    allow_secrets: z.boolean().optional(),
  })
  .refine((change) => change.files.length + change.removes.length <= CONFIG_CHANGE_MAX_PATHS, {
    message: `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths.`,
  })
  .refine((change) => configChangeBytes(change.files) <= CONFIG_CHANGE_MAX_BYTES, {
    message: `The files of a change hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes in all.`,
  });
export type ConfigChangeRequest = z.infer<typeof ConfigChangeRequestSchema>;

/** The UTF-8 bytes the files of a change hold in all. */
export function configChangeBytes(files: ReadonlyArray<{ content: string }>): number {
  const encoder = new TextEncoder();
  let total = 0;
  for (const file of files) total += encoder.encode(file.content).byteLength;
  return total;
}

/** One secret a change adds: the file, the line and the rule, never the value. */
export const ConfigSecretFindingSchema = z.object({
  file: z.string(),
  line: z.number().int(),
  rule: z.string(),
  label: z.string(),
});

/** One reason a config does not validate. */
export const ConfigChangeIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
  severity: z.string().optional(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
});

/**
 * A change that was not saved, and why. `http_status` and `code` name the
 * refusal; the other fields carry its detail:
 * - 400 `config_path_invalid`, `config_path_not_found`, `config_change_empty`,
 *   `config_file_too_large`, `config_base_invalid`, `config_base_unknown`: `paths` or `base`;
 *   `config_change_too_large`: over {@link CONFIG_CHANGE_MAX_PATHS}, {@link CONFIG_CHANGE_MAX_BYTES} or {@link CONFIG_CHANGE_MAX_MESSAGE_BYTES};
 * - 403 a denial reason (`role`, `agent_scope_insufficient`, …) with `action`,
 *   or `agent_grant_escalation`, or `config_secret_override_refused`;
 * - 409 `config_conflict`: `files`, the paths that changed since `base`;
 * - 422 `MANIFEST_INVALID`: `issues`, `issue_count`; `config_secret_detected`: `findings`, `findings_total`;
 * - 503 `config_busy`: `retryable`.
 */
export const ConfigChangeRefusedSchema = z.object({
  status: z.literal('refused'),
  http_status: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(422), z.literal(503)]),
  code: z.string(),
  error: z.string(),
  action: z.string().optional(),
  paths: z.array(z.string()).optional(),
  base: z.string().optional(),
  files: z.array(z.string()).optional(),
  issues: z.array(ConfigChangeIssueSchema).optional(),
  issue_count: z.number().int().optional(),
  findings: z.array(ConfigSecretFindingSchema).optional(),
  findings_total: z.number().int().optional(),
  retryable: z.boolean().optional(),
});
export type ConfigChangeRefused = z.infer<typeof ConfigChangeRefusedSchema>;

// ─── The config version routes (Config Volume Plan P4.3) ────────────────────

/** `POST /config/changes`, `/config/restore` and `/config/versions/:id/revert` on a workspace whose config is in git: 409. */
export const CONFIG_VOLUME_OFF_CODE = 'config_volume_off';
/** An agent session's change that may not land without review (no `change_request_automerge`, or the agent lacks `project.config.automerge`): 409, nothing saved. */
export const CONFIG_CHANGE_NEEDS_REVIEW_CODE = 'config_change_needs_review';
/** A version id the config volume does not hold: 404. */
export const CONFIG_VERSION_NOT_FOUND_CODE = 'config_version_not_found';
/** A version id that is not one (`vc_` and 26 characters): 400. */
export const CONFIG_VERSION_INVALID_CODE = 'config_version_invalid';
/** A revert of the first version of a config: there is no version before it. 400. */
export const CONFIG_VERSION_NO_PARENT_CODE = 'config_version_no_parent';
/** A restore path that neither the version nor the head holds: 400. */
export const CONFIG_PATH_NOT_FOUND_CODE = 'config_path_not_found';
/** A restore or a revert would write bytes that are not UTF-8 text: 422, nothing saved. */
export const CONFIG_FILE_NOT_TEXT_CODE = 'config_file_not_text';
/** Another write changed a path the change writes, removes or relies on since the version it read: 409, nothing saved. */
export const CONFIG_CONFLICT_CODE = 'config_conflict';
/** A write that touches a path the caller's agent and skill scope hides: 404 that names no path, nothing saved. */
export const CONFIG_FILE_HIDDEN_CODE = 'config_file_not_found';

/** Versions per page of `GET /config/versions` when `limit` is not sent, and the most one page holds. */
export const CONFIG_VERSIONS_PAGE_DEFAULT = 20;
export const CONFIG_VERSIONS_PAGE_MAX = 100;
/**
 * The most versions one page holds when the caller's agent and skill scope
 * applies: each version's paths are filtered by the scope at that version and
 * at its parent, one config read per version, so the page is smaller.
 */
export const CONFIG_VERSIONS_SCOPED_PAGE_MAX = 20;
/** The most files `GET /config/versions/:id` lists, the first in byte order; `files_truncated` says when the version holds more. */
export const CONFIG_VERSION_FILES_MAX = 1000;
/**
 * The most bytes, both sides together, of a file whose change
 * `GET /config/versions/:id` answers as a unified text diff. Over it, or for a
 * file with a NUL byte in its first 8,000 bytes, `patch` is null.
 */
export const CONFIG_VERSION_DIFF_TEXT_MAX_BYTES = 1024 * 1024;
/**
 * The most bytes of patch text one `GET /config/versions/:id` answers in all.
 * Files are diffed in byte order; a file whose patch does not fit in what is
 * left has `patch_omitted: "too_large"`, and a later file that fits still has
 * its patch.
 */
export const CONFIG_VERSION_DIFF_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The most bytes of files one `GET /config/versions/:id` reads to hash, by
 * their listed sizes. Files are hashed in byte order. A file that does not fit
 * in what is left, or whose size the listing does not name, is not read: it is
 * listed with `sha256: null`, its listed size and its mode. A later file that
 * fits is still hashed. The diff's reads are not counted here.
 */
export const CONFIG_VERSION_HASH_MAX_BYTES = 64 * 1024 * 1024;
/**
 * The most bytes of files one `GET /config/versions/:id` reads to diff, by the
 * listed sizes of both sides of each changed path, in byte order. A path whose
 * two sizes together pass {@link CONFIG_VERSION_DIFF_TEXT_MAX_BYTES}, that does
 * not fit in what is left, or that a listing names no size for, is not read:
 * `patch_omitted: "too_large"`, its status from the two listings. A later path
 * that fits is still read. The hash's reads are not counted here.
 */
export const CONFIG_VERSION_DIFF_READ_MAX_BYTES = 64 * 1024 * 1024;

/** One version in a list: who, why, when, the version before it and the paths it changed. */
export const ConfigVersionEntrySchema = ConfigVersionSchema.extend({
  /** The version before it; null for the volume's first version. */
  parent_id: z.string().nullable(),
  /** The paths it changed against `parent_id`, in byte order. */
  paths: z.array(z.string()),
});
export type ConfigVersionEntry = z.infer<typeof ConfigVersionEntrySchema>;

/** `GET /config/versions`: newest first; send `next_cursor` as `cursor` for the next page (null on the last). */
export const ConfigVersionListSchema = z.object({
  versions: z.array(ConfigVersionEntrySchema),
  next_cursor: z.string().nullable(),
  /** The current version (the head), on every page. */
  head: z.string(),
});
export type ConfigVersionList = z.infer<typeof ConfigVersionListSchema>;

/**
 * One file of a version: the sha256 of its bytes (hex), its size in bytes, and
 * its permission bits (null when the store names none). `sha256` is null for
 * a file past {@link CONFIG_VERSION_HASH_MAX_BYTES} or whose size the listing
 * does not name; `size` is then the listed size, null when there is none.
 */
export const ConfigVersionFileSchema = z.object({
  path: z.string(),
  sha256: z.string().nullable(),
  size: z.number().int().nullable(),
  mode: z.number().int().nullable(),
});
export type ConfigVersionFile = z.infer<typeof ConfigVersionFileSchema>;

/**
 * One path a version changed against its parent. `patch`: the unified diff
 * (git's format, 3 lines of context); null with `patch_omitted`: `binary`, or
 * `too_large` for a file over {@link CONFIG_VERSION_DIFF_TEXT_MAX_BYTES}, a
 * file the diff does not read ({@link CONFIG_VERSION_DIFF_READ_MAX_BYTES}), a
 * patch that does not fit in what is left of
 * {@link CONFIG_VERSION_DIFF_MAX_BYTES}, or a line diff that did not finish in
 * the detail's time budget. A file the diff does not read is never `binary`.
 */
export const ConfigVersionDiffFileSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'removed', 'changed']),
  patch: z.string().nullable(),
  patch_omitted: z.enum(['binary', 'too_large']).nullable(),
});
export type ConfigVersionDiffFile = z.infer<typeof ConfigVersionDiffFileSchema>;

/** `GET /config/versions/:id`: the version, every file it holds, and its diff against its parent. */
export const ConfigVersionDetailSchema = z.object({
  version: ConfigVersionEntrySchema,
  /** At most {@link CONFIG_VERSION_FILES_MAX}, the first in byte order. */
  files: z.array(ConfigVersionFileSchema),
  /** True when the version holds more files than `files` lists. */
  files_truncated: z.boolean(),
  diff: z.array(ConfigVersionDiffFileSchema),
});
export type ConfigVersionDetail = z.infer<typeof ConfigVersionDetailSchema>;

/** A message a caller adds to a restore or a revert: after the generated first line. */
const ConfigCallerMessageSchema = z.string().refine((message) => new TextEncoder().encode(message).byteLength <= CONFIG_CHANGE_MAX_MESSAGE_BYTES - 1024, {
  message: `A caller's message holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES - 1024} bytes.`,
});

/** `POST /config/restore`: make the head equal to `version` for `paths` (every path when omitted), as one new version. */
export const ConfigRestoreRequestSchema = z.object({
  version: ConfigVersionIdSchema,
  paths: z.array(ConfigChangePathSchema).min(1).max(CONFIG_CHANGE_MAX_PATHS).optional(),
  message: ConfigCallerMessageSchema.optional(),
});
export type ConfigRestoreRequest = z.infer<typeof ConfigRestoreRequestSchema>;

/** `POST /config/versions/:id/revert`: undo version `:id` on the head, as one new version. */
export const ConfigRevertRequestSchema = z.object({
  message: ConfigCallerMessageSchema.optional(),
});
export type ConfigRevertRequest = z.infer<typeof ConfigRevertRequestSchema>;

/** A write route's 200: the version the head is now; `noop` when the change equals the head and no version was made. */
export const ConfigChangeResultSchema = ConfigChangeAppliedSchema.extend({
  noop: z.boolean(),
});
export type ConfigChangeResult = z.infer<typeof ConfigChangeResultSchema>;

/**
 * A refusal of a config version route, in the write path's shape
 * ({@link ConfigChangeRefusedSchema}), with 404 for a version the config does
 * not hold or a path the caller's scope hides.
 */
export const ConfigRouteRefusedSchema = ConfigChangeRefusedSchema.extend({
  http_status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(422), z.literal(503)]),
  version: z.string().optional(),
});
export type ConfigRouteRefused = z.infer<typeof ConfigRouteRefusedSchema>;
