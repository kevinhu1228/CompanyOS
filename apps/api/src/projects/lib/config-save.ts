/**
 * The config writers' door to the config volume (Config Volume Plan P4.2).
 *
 * A writer saves to the store it read. A manifest read on a workspace served
 * from its config volume carries the volume version id it was read at
 * (`ParsedManifest.commit`, `vc_…`): that writer saves its change through
 * `applyConfigChange` with that version as `base`. Any other read (git) keeps
 * today's git write, unchanged: no query and no call is added before it.
 *
 * Who writes: a request passes its own writer (`requestConfigWriter` in
 * `middleware/config-writer.ts`); a write with no request (a sync, an install
 * on a flag, an OAuth finish) passes {@link systemConfigWriter}. Both are
 * resolved only when the change goes to the volume, so a git write runs no
 * actor query.
 *
 * The answers map to what each writer answers today (see
 * {@link saveConfigChange}).
 *
 * Who may write, flag on. The volume runs the section checks of
 * `applyConfigChange`; today's direct git writes run none. These writers
 * answer differently with the flag on (to be decided before any production
 * flip):
 * - connector delete and a policy-set rename that rewrite
 *   `agents[].policy_sets`: 403 without `project.agent.write`;
 * - the in-request connector move that rewrites Composio triggers: 403
 *   without `project.trigger.update` (the OAuth finish writes as Kortix);
 * - an agent prompt in a `prompt_file` outside `agents/`: 403 without
 *   `project.file.write`;
 * - the account rename: 403 without `project.settings.write` (the route
 *   checks `account.write` only);
 * - a person's change that adds what looks like a secret: 422
 *   `config_secret_detected` (git saves it; no writer here passes
 *   `allowSecrets`);
 * - a skill removal of more than 500 paths: 400 `config_change_too_large`.
 * The tests: `integration-config-volume-writers-rights.test.ts`, and the
 * file editor's secret in `integration-config-volume-writers-direct.test.ts`.
 *
 * A save that may have landed (`CONFIG_SAVE_MAY_HAVE_LANDED`:
 * `config_save_unknown`, `config_head_not_recorded`, …) returns before the
 * writer updates its rows. Those mirrors then stay stale until the next
 * sync reads the volume: `metadata.default_agent`, App rows, the project and
 * account names, connector rows. No job repairs them sooner.
 */
import { CONFIG_CHANGE_MAX_MESSAGE_BYTES, type ConfigChangeFile, type ConfigVersion } from '@kortix/api-contract';
import type { ManifestIssue } from '@kortix/manifest-schema';
import { DriveStorageError } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actorForUser, type Actor } from '../../iam/actor';
import { buildDenialError } from '../../iam/denial-message';
import { accountOwnersByJoinDate } from '../../iam/membership-read';
import { logger } from '../../lib/logger';
import { applyConfigChange } from '../config-source/apply-change';
import type { ConfigStoreProject } from '../config-source/git';
import { VOLUME_VERSION_ID } from '../config-source/types';
import { volumeReadUnavailable } from '../config-source/volume';
import { CONFIG_SAVE_MAY_HAVE_LANDED } from '../config-volume';
import { ManifestWriteRefusedError } from '../manifest-io';
import { ATTRIBUTION_LIMITS } from '../config-volume/attribution';
import { boundConfigMessage } from './config-commit-message';

/** Who saves a config change, and what the request says about them. */
export type ConfigWriterContext = { actor: Actor } & (
  | {
      /** Kortix itself writes: the version author is `Kortix`, never the actor's name. */
      system: true;
      authType?: undefined;
      sessionPrincipal?: undefined;
    }
  | {
      system?: false;
      /** `c.get('authType')`. */
      authType: string;
      /** The request acts as a session principal (`isProjectSessionPrincipal`). */
      sessionPrincipal: boolean;
    }
);

/** The writer of a change, resolved only when the change goes to the volume. Null: no writer could be found; the write fails closed. */
export type ConfigWriterRef = () => Promise<ConfigWriterContext | null>;

/** Whether `id` is a config volume version id: the manifest was read from the volume. */
export function isVolumeVersion(id: string | null | undefined): id is string {
  return typeof id === 'string' && VOLUME_VERSION_ID.test(id);
}

/**
 * Kortix itself, for a write with no request (a connector sync, an install
 * on a flag, an OAuth finish). It authorizes as the account's earliest owner,
 * with a verified second factor, so it passes the checks an owner passes and
 * a closing workspace refuses it. The version author is `Kortix`. No owner:
 * null, and the write fails closed.
 */
export function systemConfigWriter(accountId: string): ConfigWriterRef {
  return async () => {
    const [owner] = await accountOwnersByJoinDate([accountId]);
    if (!owner) {
      logger.warn('[config-save] no account owner to save a system config change as; nothing was saved', { accountId });
      return null;
    }
    return { actor: actorForUser(owner.userId, accountId, { mfaAal: 'aal2' }), system: true };
  };
}

/** One change a writer saves on the volume. */
export interface ConfigSaveChange {
  files: ConfigChangeFile[];
  removes: string[];
  /** The volume version the writer read. */
  base: string;
  /** Bounded here to `CONFIG_CHANGE_MAX_MESSAGE_BYTES` and the attribution's 2000 code points, never refused for its size. */
  message: string;
}

/** A save that did not land. `conflict`: today's git revision conflict, which a retrying writer reads again on. */
export interface ConfigSaveFailure {
  ok: false;
  status: 400 | 403 | 409 | 422 | 503;
  error: string;
  /** Absent on a conflict: its answer is today's `{ error }`, unchanged. */
  code?: string;
  conflict: boolean;
  /** The response body: `{ error, code, … }` with the refusal's detail; `{ error }` on a conflict. */
  body: Record<string, unknown>;
}

export type ConfigSaveResult = { ok: true; version: ConfigVersion } | ConfigSaveFailure;

/** The text of today's git revision conflict (`GitFileRevisionConflictError`), which the manifest retry recognizes. */
export function revisionConflictMessage(path: string): string {
  return `File "${path}" changed since it was read`;
}

function failure(status: ConfigSaveFailure['status'], code: string, error: string, detail: Record<string, unknown> = {}): ConfigSaveFailure {
  return { ok: false, status, code, error, conflict: false, body: { error, code, ...detail } };
}

const MAY_HAVE_LANDED = new Set<string>(Object.values(CONFIG_SAVE_MAY_HAVE_LANDED));

/**
 * Save `change` on the config volume of `project` through `applyConfigChange`,
 * with each answer in the shape the writer answers today:
 * - applied: `ok` with the new version;
 * - `config_conflict`, a git `head_moved`, `config_base_invalid` or
 *   `config_base_unknown` (the head or the flag changed under the request):
 *   today's revision conflict, 409 `{ error: 'File "<path>" changed since it
 *   was read' }`, which a retrying writer reads again on;
 * - a 403 (a permission, `agent_grant_escalation`): thrown as the route's own
 *   permission check throws it (`buildDenialError`);
 * - 422 `MANIFEST_INVALID`: thrown as today's write refusal, 409
 *   `manifest_invalid` with the issues (`ManifestWriteRefusedError`);
 * - any other refusal (`config_secret_detected`, `config_path_invalid`,
 *   `config_change_too_large`, `config_busy`, …): its status, with
 *   `{ error, code, … }`;
 * - a save whose outcome is not known (`CONFIG_SAVE_MAY_HAVE_LANDED`:
 *   `config_save_unknown`, `config_save_queued`, …): its status (503 or 409)
 *   and code, never a conflict, so no writer sends it again;
 * - a volume outage: thrown as `ConfigVolumeUnavailableError` (503
 *   `config_volume_unavailable`).
 * No writer: 503 `config_writer_missing`, nothing saved.
 */
export async function saveConfigChange(
  writerRef: ConfigWriterRef,
  project: ConfigStoreProject,
  change: ConfigSaveChange,
  conflictPath: string,
): Promise<ConfigSaveResult> {
  const writer = await writerRef();
  if (!writer) return failure(503, 'config_writer_missing', 'No one could be found to save this config change as. Nothing was saved.');
  const conflict = (): ConfigSaveFailure => {
    const error = revisionConflictMessage(conflictPath);
    return { ok: false, status: 409, error, conflict: true, body: { error } };
  };
  let outcome: Awaited<ReturnType<typeof applyConfigChange>>;
  try {
    outcome = await applyConfigChange(
      writer.actor,
      project,
      // A system write never passes `allowSecrets`; no writer here does.
      // Bound by bytes (the change's limit) and by code points (the version's attribution keeps 2000), so the marker survives both.
      { files: change.files, removes: change.removes, base: change.base, message: boundConfigMessage(change.message, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message) },
      writer.system ? { system: true } : { authType: writer.authType, sessionPrincipal: writer.sessionPrincipal },
    );
  } catch (err) {
    if (err instanceof DriveStorageError && err.code && MAY_HAVE_LANDED.has(err.code)) {
      logger.warn('[config-save] the outcome of a config save is not known', { projectId: project.projectId, code: err.code, status: err.status });
      return failure(err.status === 409 ? 409 : 503, err.code, 'The config save may have landed. Read the config again before you change it.');
    }
    throw volumeReadUnavailable(project.projectId, err) ?? err;
  }
  if (outcome.status === 'applied') return { ok: true, version: outcome.version };
  if (outcome.status === 'head_moved') return conflict();
  const { status: _status, http_status: httpStatus, code, error, ...detail } = outcome;
  if (code === 'config_base_invalid' || code === 'config_base_unknown') {
    // The head or the flag changed under the request: the writer reads again. Logged, so a base error that persists
    // (a bug, not a race) is seen, not only read as "kortix.yaml changed" by the caller.
    logger.warn('[config-save] the save base is not a version the store serves; answered as a revision conflict', { projectId: project.projectId, code, base: change.base });
    return conflict();
  }
  if (code === 'config_conflict') return conflict();
  if (httpStatus === 403) throw buildDenialError(detail.action ?? PROJECT_ACTIONS.PROJECT_FILE_WRITE, code, error);
  if (code === 'MANIFEST_INVALID') throw new ManifestWriteRefusedError(error, (detail.issues ?? []) as ManifestIssue[]);
  return failure(httpStatus, code, error, detail);
}
