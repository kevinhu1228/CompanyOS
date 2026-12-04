/**
 * SessionParticipantsSheet — who can open this session, opened from the
 * header's avatar stack. Web's hover card on a phone: "People" with the
 * count, then one row per person: avatar, name, email. The person rows
 * open nothing. Above them, Add people (only for a viewer who may change the
 * session's access: it closes this sheet, then opens the session's Share
 * view) and `LinkShareGroup` (Copy link, Share…), which hands out the link
 * and grants nothing. `KortixBottomSheetModal` + `SettingsGroup` /
 * `SettingsRow`, the `SubAgentListSheet` pattern.
 */
import * as React from 'react';
import { View } from 'react-native';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { SessionParticipants } from '@kortix/sdk';

import { LinkShareGroup } from '@/components/kortix/link-share-group';
import { KortixBottomSheetModal, useCloseThen, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { ParticipantAvatar, PARTICIPANT_ROW_AVATAR_SIZE } from '@/components/session/ParticipantAvatar';
import { Text } from '@/components/ui/text';
import { UserPlusIcon } from '@/lib/icons';
import { participantSheetRows } from '@/lib/session/participants';

interface SessionParticipantsSheetProps {
  participants: SessionParticipants | undefined;
  /** The session's web link for Copy link / Share…; absent hides both. */
  link?: { url: string; title: string } | null;
  /** Opens the session's Share view; absent when the viewer may not change access. */
  onAddPeople?: () => void;
}

export const SessionParticipantsSheet = React.forwardRef<SheetRef, SessionParticipantsSheetProps>(
  function SessionParticipantsSheet({ participants, link, onAddPeople }, ref) {
    const insets = useSafeAreaInsets();
    const { deferAfterClose, takeAfterClose, clearAfterClose } = useCloseThen();
    const modalRef = useSheetHandle(ref, clearAfterClose);
    const { rows, more } = participantSheetRows(participants);

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        enableDynamicSizing
        title="People"
        // A count, not a button: no Liquid Glass behind it.
        titleTrailingGlass={false}
        titleTrailing={
          <View className="h-10 min-w-10 items-center justify-center">
            <Text variant="muted" style={{ fontVariant: ['tabular-nums'] }}>
              {participants?.total ?? 0}
            </Text>
          </View>
        }
        topInset={insets.top}
        onDismiss={() => takeAfterClose()?.()}
        enablePanDownToClose>
        <SheetScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
          <View className="gap-4 px-4">
            {onAddPeople ? (
              <SettingsGroup>
                <SettingsRow
                  icon={UserPlusIcon}
                  label="Add people"
                  onPress={() => {
                    deferAfterClose(onAddPeople);
                    modalRef.current?.dismiss();
                  }}
                />
              </SettingsGroup>
            ) : null}
            {link ? <LinkShareGroup url={link.url} title={link.title} /> : null}
            <View>
              <SettingsGroup>
                {rows.map((row) => (
                  <SettingsRow
                    key={row.key}
                    leading={<ParticipantAvatar person={row.person} size={PARTICIPANT_ROW_AVATAR_SIZE} />}
                    label={row.name}
                    description={row.email ?? undefined}
                    right={null}
                    accessibilityLabel={row.email ? `${row.name}, ${row.email}` : row.name}
                  />
                ))}
              </SettingsGroup>
              {more > 0 ? (
                <Text variant="muted" className="px-1 pt-3">
                  {more === 1 ? '1 more person can open this session' : `${more} more people can open this session`}
                </Text>
              ) : null}
            </View>
          </View>
        </SheetScrollView>
      </KortixBottomSheetModal>
    );
  },
);
