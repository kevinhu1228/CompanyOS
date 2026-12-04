-- Workspace R2a: keep the original project cascade and check the workspace at commit.
SET lock_timeout = '2s';
SET statement_timeout = '30s';
ALTER TABLE kortix.bots
  ADD CONSTRAINT bots_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces(workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
