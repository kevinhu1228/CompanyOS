Bring your own Git repository and clearer workspace settings

### New
- Move a managed workspace repository to your own GitHub, GitLab, or Bitbucket repository, keeping its Git history. Workspace security settings now show where the workspace configuration is stored and offer repository migration.
- Revert a merged change request from its change-request page.
- Send several titled files in one Slack message.
- Copy and share session links on mobile with the same access checks as the web app.

### Improved
- Workspace settings use a consistent card layout. Mobile workspace management is in one place, and the Library list shows small file previews.
- Mobile pickers fit their sheets and remember agent and model choices per session. Opening the project drawer gives light haptic feedback.
- Workspaces using config volumes read their configuration from the volume, with consistent evaluation and release behavior.

### Fixed
- Private work stays private unless its owner allows administrator access in Security settings. Audit-log searches and pages respect the reader's access.
- A config-volume outage no longer looks like an empty configuration.
- Git clients display repository-access refusals instead of an opaque discovery error.
- Workspace handlers can read their own App events.
- Question-card controls fit phone screens. Mobile loading indicators stay centered, and idle chats no longer leave extra footer space.
- Restored notification guidance and strengthened release checks for UI behavior, workspace fixtures, and cleanup.
