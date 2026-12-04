/**
 * LinkShareGroup — Copy link · Share… for one URL, as one `SettingsGroup`: the
 * reusable link panel of a share surface (the session Share view, the People
 * sheet). Copy link puts the URL on the clipboard; Share… opens the system
 * share sheet with it (iOS shares a URL, Android's sheet takes text). Neither
 * changes who can open the link: access is the surface's own form.
 */
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { Platform, Share } from 'react-native';

import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { haptics } from '@/lib/haptics';
import { ExportIcon, LinkSimpleIcon } from '@/lib/icons';

interface LinkShareGroupProps {
  url: string;
  /** The subject line where the share target uses one (Android, mail). */
  title?: string;
}

export function LinkShareGroup({ url, title }: LinkShareGroupProps) {
  const toast = useToast();
  return (
    <SettingsGroup>
      <SettingsRow
        icon={LinkSimpleIcon}
        label="Copy link"
        right={null}
        onPress={async () => {
          await Clipboard.setStringAsync(url);
          haptics.success();
          toast.success('Link copied');
        }}
      />
      <SettingsRow
        icon={ExportIcon}
        label="Share…"
        right={null}
        onPress={() => {
          haptics.tap();
          Share.share(Platform.OS === 'ios' ? { url } : { message: url, title }, { subject: title }).catch(() => {
            haptics.warning();
            toast.error('Unable to open sharing. Try again.');
          });
        }}
      />
    </SettingsGroup>
  );
}
