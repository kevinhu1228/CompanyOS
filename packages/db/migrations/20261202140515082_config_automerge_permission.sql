-- Migration: config_automerge_permission
--
-- NEW project.config.automerge: an agent's own configuration change request
-- merges without review, where the hidden workspace flag
-- change_request_automerge is on. No route asserts it yet (a later change adds
-- the check), so this migration changes no verdict a route asks for.
--
-- Separate from project.gitops.merge, which also merges other sessions' change
-- requests: neither implies the other (implies = {}).
--
-- Why roles get the row: the role editor's capability matrix
-- (apps/web/src/components/iam/role-capability-model.ts, buildAreaTable and
-- cellFold) puts every catalog action of area `git`, level `edit` in the Git
-- Edit cell. A role that holds every other action of that cell and not this one
-- renders the cell as partial. So every role that holds project.gitops.merge,
-- built-in and custom, gets this action too; in the seed that is the project
-- Manager. The role editor can still remove either action on its own afterwards.
-- Precedent: 20261009115640000_app_admin_permission.sql. An agent with
-- kortix_permissions "*" holds it through the default agent ceiling (every
-- grantable action).
--
-- mixed-version-safe: additive. What an old API replica does while the rollout
-- runs (the rollout minutes only; only custom roles and manifests that name the
-- new action are touched):
--   * Its catalog loader drops the unknown row (iam/catalog.ts, VALID_ACTIONS
--     filter). A role's action set is a membership test, so reads and verdicts
--     of every action it knows are unchanged.
--   * GET .../iam/roles/:id/permissions filters the unknown action out, and
--     validateActions rejects it ("unknown action"). PUT replaces the whole set.
--     So a custom role saved through an old replica either loses this one row
--     (GET and PUT on an old replica) or the save answers 400 (GET on a new
--     replica, PUT on an old one). Creating a role from the Manager's set
--     (clone) fails the same way. A save after the rollout works.
--   * A kortix.yaml that names the new action: the runtime parser drops that
--     one entry with a warning and keeps the rest of the grant; the manifest
--     validator reports it, so a change request merge that lands it answers
--     422 MANIFEST_INVALID there. "*" resolves normally.
--
-- backfill-safe: kortix.permissions gets one catalog row; kortix.role_permissions
-- gets one row per role that holds project.gitops.merge. Catalog tables written
-- only by migrations and the role editor; no user data or hot table is scanned.
set lock_timeout = '2s';
set statement_timeout = '30s';

INSERT INTO kortix.permissions
  (action, scope_type, resource_type, delegable, description, area, level, implies)
VALUES ('project.config.automerge', 'project', 'project', true,
  'Skip review for an agent''s own configuration change requests. Applies only where change request auto-merge is on.',
  'git', 'edit', '{}'::text[])
ON CONFLICT (action) DO NOTHING;

INSERT INTO kortix.role_permissions (role_id, action)
SELECT rp.role_id, 'project.config.automerge'
  FROM kortix.role_permissions rp
 WHERE rp.action = 'project.gitops.merge'
ON CONFLICT (role_id, action) DO NOTHING;
