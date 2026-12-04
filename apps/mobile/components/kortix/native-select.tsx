/**
 * NativeSelect — a control that opens the platform's own dropdown to pick one
 * value (Jay, 2026-12-04: the Library's kind pill and its header ···).
 *
 * - iOS: a SwiftUI `Menu` through `@expo/ui` (Liquid Glass on iOS 26), the
 *   chosen row checked. The trigger is SwiftUI too: `ios.label` draws a pill
 *   (glyph · title · chevron), `ios.icon` a 44pt header glyph.
 * - Android: a Material 3 dropdown (`DropdownMenuPopup` through `@expo/ui`),
 *   anchored to the React Native trigger the caller draws (`renderTrigger`),
 *   the chosen row selected.
 *
 * `@expo/ui` is required, not imported, and only where the binary has the
 * `ExpoUI` native module, so bun tests and an older binary never load it.
 * Without it the trigger steps to the next value on each press: still usable,
 * never a dead control.
 */
import * as React from 'react';
import { Platform, View } from 'react-native';
import { useColorScheme } from 'nativewind';

import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type SwiftUIModifiers = typeof import('@expo/ui/swift-ui/modifiers');
type ComposeModule = typeof import('@expo/ui/jetpack-compose');
type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

const native: { ios: { ui: SwiftUIModule; modifiers: SwiftUIModifiers } | null; android: ComposeModule | null } = (() => {
  const none = { ios: null, android: null };
  const os = Platform?.OS;
  if (os !== 'ios' && os !== 'android') return none;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return none;
    if (os === 'ios') {
      return {
        ios: {
          ui: require('@expo/ui/swift-ui') as SwiftUIModule,
          modifiers: require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers,
        },
        android: null,
      };
    }
    return { ios: null, android: require('@expo/ui/jetpack-compose') as ComposeModule };
  } catch {
    return none;
  }
})();

export interface NativeSelectOption<T extends string> {
  value: T;
  label: string;
  /** The row's glyph on iOS. */
  systemImage?: SFSymbol;
}

interface NativeSelectProps<T extends string> {
  value: T;
  options: readonly NativeSelectOption<T>[];
  onChange: (value: T) => void;
  accessibilityLabel: string;
  /** The Android (and fallback) trigger: a React Native control that calls `open` on press. */
  renderTrigger: (open: () => void) => React.ReactElement;
  /** The iOS trigger: a pill with a title, or a header glyph. */
  ios: { kind: 'label'; title: string; systemImage?: SFSymbol } | { kind: 'icon'; systemImage: SFSymbol };
}

export function NativeSelect<T extends string>(props: NativeSelectProps<T>) {
  if (native.ios) return <IosSelect {...props} />;
  if (native.android) return <AndroidSelect {...props} />;
  return <FallbackSelect {...props} />;
}

function IosSelect<T extends string>({ value, options, onChange, accessibilityLabel, ios }: NativeSelectProps<T>) {
  const { colorScheme } = useColorScheme();
  const { Host, Menu, Button, Image, HStack, Text } = native.ios!.ui;
  const m = native.ios!.modifiers;
  const ink = colorScheme === 'dark' ? 'white' : 'black';
  const glass = Number.parseInt(String(Platform.Version), 10) >= 26;

  const label =
    ios.kind === 'icon' ? (
      <Image
        systemName={ios.systemImage}
        size={19}
        modifiers={[
          m.frame({ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }),
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(ink),
          m.accessibilityLabel(accessibilityLabel),
        ]}
      />
    ) : (
      <HStack spacing={6} modifiers={[m.foregroundStyle(ink), m.accessibilityLabel(accessibilityLabel)]}>
        {ios.systemImage ? <Image systemName={ios.systemImage} size={15} /> : null}
        <Text>{ios.title}</Text>
        <Image systemName="chevron.down" size={11} />
      </HStack>
    );

  const menu = (
    <Menu
      label={label}
      modifiers={ios.kind === 'label' ? [m.buttonStyle(glass ? 'glass' : 'bordered'), m.controlSize('large')] : undefined}>
      {options.map((option) => (
        <Button
          key={option.value}
          label={option.label}
          systemImage={option.value === value ? 'checkmark' : option.systemImage}
          onPress={() => onChange(option.value)}
        />
      ))}
    </Menu>
  );

  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  if (ios.kind === 'icon') {
    return (
      <View style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }}>
        <Host style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }} colorScheme={scheme}>
          {menu}
        </Host>
      </View>
    );
  }
  return (
    <Host matchContents colorScheme={scheme}>
      {menu}
    </Host>
  );
}

function AndroidSelect<T extends string>({ value, options, onChange, renderTrigger }: NativeSelectProps<T>) {
  const { colorScheme } = useColorScheme();
  const [open, setOpen] = React.useState(false);
  const { Host, Box, RNHostView, DropdownMenuPopup, DropdownMenuGroup, SelectableDropdownMenuItem, Text } = native.android!;
  const count = options.length;

  return (
    <Host matchContents colorScheme={colorScheme === 'dark' ? 'dark' : 'light'}>
      {/* The popup anchors to its parent: the Box around the trigger. */}
      <Box>
        <RNHostView matchContents>{renderTrigger(() => setOpen(true))}</RNHostView>
        <DropdownMenuPopup expanded={open} onDismissRequest={() => setOpen(false)}>
          <DropdownMenuGroup shapes={{ index: 0, count: 1 }}>
            {options.map((option, index) => (
              <SelectableDropdownMenuItem
                key={option.value}
                selected={option.value === value}
                shapes={{ index, count }}
                onClick={() => {
                  setOpen(false);
                  onChange(option.value);
                }}>
                <SelectableDropdownMenuItem.Text>
                  <Text>{option.label}</Text>
                </SelectableDropdownMenuItem.Text>
              </SelectableDropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuPopup>
      </Box>
    </Host>
  );
}

/** No `ExpoUI` in this binary: each press steps to the next value. */
function FallbackSelect<T extends string>({ value, options, onChange, renderTrigger }: NativeSelectProps<T>) {
  const next = () => {
    const index = options.findIndex((option) => option.value === value);
    onChange(options[(index + 1) % options.length].value);
  };
  return renderTrigger(next);
}
