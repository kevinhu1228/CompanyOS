import * as P from '../rest/projects-client';
export function bindAccounts() {
  return {
    list: P.listAccounts,
    get: P.getAccount,
    create: P.createAccount,
    subscriptions: {
      list: P.listSubscriptionConnections,
      usage: P.refreshSubscriptionConnectionUsage,
    },
    secretResources: {
      list: P.listAccountSecretResources,
      create: P.createAccountSecretResource,
      rotate: P.rotateAccountSecretResource,
      retry: P.retryAccountSecretResource,
      update: P.updateAccountSecretResource,
      verify: P.verifyAccountSecretResource,
      usage: P.refreshAccountSecretUsage,
      remove: P.deleteAccountSecretResource,
      grant: P.grantAccountSecretResource,
      revoke: P.revokeAccountSecretResourceGrant,
      setAccess: P.setAccountSecretResourceAccess,
    },
    updateName: P.updateAccountName,
    /** Organization branding (Enterprise): own logo / icon / favicon (light + dark) and product name. */
    branding: {
      get: P.getAccountBranding,
      update: P.updateAccountBranding,
      uploadAsset: P.uploadAccountBrandingAsset,
      removeAsset: P.removeAccountBrandingAsset,
      reset: P.resetAccountBranding,
    },
    /** EU data boundary: keep the account's data in the EU; features that would send it elsewhere answer 403 `data_boundary`. AI models stay usable (the `models` part says where their data goes). */
    dataBoundary: {
      get: P.getAccountDataBoundary,
      set: P.setAccountDataBoundary,
      deleteSessions: P.deleteDataBoundarySessions,
    },
    leave: P.leaveAccount,
    members: P.listAccountMembers,
    invite: P.inviteAccountMember,
    removeMember: P.removeAccountMember,
    updateMemberRole: P.updateAccountMemberRole,
    invites: P.listAccountInvites,
    /** Cancel a pending account invite (accountId still known/scoped). */
    cancelInvite: P.cancelAccountInvite,
    /** Resend a pending account invite (accountId still known/scoped). */
    resendInvite: P.resendAccountInvite,
    /** CLI PAT minting — account-scoped personal access tokens (`kortix_pat_...`). */
    tokens: {
      list: P.listAccountTokens,
      create: P.createAccountToken,
      revoke: P.revokeAccountToken,
    },
    /** Connected apps — the OAuth / MCP clients this person approved, across all accounts. */
    connectedApps: {
      list: P.listOAuthGrants,
      revoke: P.revokeOAuthGrant,
    },
    /** Enterprise audit log — events + CSV/JSONL export + SIEM webhooks. */
    audit: {
      log: P.listAccountAudit,
      export: P.exportAccountAudit,
      /** Who was active and how often, per UTC day. */
      activity: P.getAccountAuditActivity,
      webhooks: {
        list: P.listAccountAuditWebhooks,
        create: P.createAccountAuditWebhook,
        update: P.updateAccountAuditWebhook,
        remove: P.removeAccountAuditWebhook,
      },
    },
  };

}
