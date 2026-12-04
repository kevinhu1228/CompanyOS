/** Existing account management destinations, shared by workspace and account settings. */
import * as React from 'react';
import { useRouter } from 'expo-router';
import { GitBranchIcon, ListIcon, UsersIcon } from '@/lib/icons';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { useEffectiveAccountCaps } from '@/components/accounts/account-shared';
import { useAuthContext, useLanguage } from '@/contexts';
import { accountHubUrl } from '@/lib/accounts/web-account-links';
import { KORTIX_WEB_URL } from '@/lib/kortix-web';
import { openLink } from '@/lib/utils/open-link';
import { haptics } from '@/lib/haptics';
import { log } from '@/lib/logger';

export function AccountManagement({
  accountId,
  projectId,
  billingSummary,
  children,
}: {
  accountId: string;
  projectId?: string;
  billingSummary?: string;
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const { user } = useAuthContext();
  const { t } = useLanguage();
  const { account, can } = useEffectiveAccountCaps(accountId, user?.id ?? null);
  if (!account || account.account_id !== accountId) return null;

  const openTab = (tab: 'members' | 'git' | 'audit') => {
    haptics.tap();
    void openLink(accountHubUrl(KORTIX_WEB_URL, accountId, tab, projectId)).catch((error) => {
      log.error('Error opening account web tab:', error);
    });
  };
  return (
    <SettingsGroup title={t('workspace.management', 'Management')}>
      <SettingsRow
        label={t('workspace.billing', 'Billing')}
        value={billingSummary}
        onPress={() => {
          haptics.tap();
          router.push({ pathname: '/billing', params: { accountId } });
        }}
      />
      <SettingsRow
        icon={UsersIcon}
        label={t('workspace.members', 'Members')}
        value="kortix.com"
        external
        onPress={() => openTab('members')}
      />
      {can['account.write'] && (
        <SettingsRow
          icon={GitBranchIcon}
          label={t('workspace.git', 'Git')}
          value="kortix.com"
          external
          onPress={() => openTab('git')}
        />
      )}
      {children}
      {can['audit.read'] && (
        <SettingsRow
          icon={ListIcon}
          label={t('workspace.auditLog', 'Audit log')}
          value="kortix.com"
          external
          onPress={() => openTab('audit')}
        />
      )}
    </SettingsGroup>
  );
}
