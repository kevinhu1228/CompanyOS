/**
 * URL builder for the account admin surfaces mobile hands off to web
 * (Members, Git, Audit log). Mobile has no in-app
 * screens for these (see apps/mobile/design.md → Account page and account
 * screens): the account detail page opens the equivalent web tab in the
 * in-app browser (`expo-web-browser`).
 */

export type AccountHubTab = 'members' | 'git' | 'audit';

/** Keep the current workspace in the path when known; legacy account-only links still resolve on web. */
export function accountHubUrl(frontendUrl: string, accountId: string, tab: AccountHubTab, projectId?: string): string {
  const path = projectId ? `/workspaces/${encodeURIComponent(projectId)}` : '/workspaces';
  return `${frontendUrl.replace(/\/$/, '')}${path}?accountId=${encodeURIComponent(accountId)}&accountTab=${tab}`;
}
