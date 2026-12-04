import { beforeEach, describe, expect, mock, test } from 'bun:test';
import React, { useLayoutEffect, useState } from 'react';
import { act, create } from 'react-test-renderer';

// The project drawer's open haptic (KRTX-5423): one subtle haptic per
// closed → open change of the drawer, whatever opened it, and none for a
// rerender, a close, a repeated open or a canceled swipe.

type Call = [string, unknown?];
let calls: Call[] = [];
let reject = false;
const native = (name: string) => (arg?: unknown) => {
  calls.push([name, arg]);
  return reject ? Promise.reject(new Error('unavailable')) : Promise.resolve();
};
mock.module('expo-haptics', () => ({
  impactAsync: native('impact'),
  selectionAsync: native('selection'),
  notificationAsync: native('notification'),
  performAndroidHapticsAsync: native('android'),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
  AndroidHaptics: { Context_Click: 'context-click' },
}));
const platform = { OS: 'ios' };
mock.module('react-native', () => ({ Platform: platform }));

const { haptics, useOpenHaptic } = await import('./haptics');
const { useSoundStore } = await import('@/stores/sound-store');

beforeEach(() => {
  calls = [];
  reject = false;
  platform.OS = 'ios';
  useSoundStore.getState().setHapticsEnabled(true);
});

// `react-native-drawer-layout`'s Drawer as `Drawer.native.tsx` calls its
// callbacks: a layout effect runs `toggleDrawer(open)` on every change of
// `open` or of the callbacks, which calls `onOpen` / `onClose` again; the pan
// gesture's end calls `onOpen` for a committed swipe and `onClose` for a
// canceled one. ProjectScreen wires it the same way: `onOpen={openDrawer}`.
let swipeEnd: (nextOpen: boolean) => void = () => {};
function LibraryDrawer({
  open,
  onOpen,
  onClose,
}: { open: boolean; onOpen: () => void; onClose: () => void }) {
  useLayoutEffect(() => (open ? onOpen() : onClose()), [open, onOpen, onClose]);
  swipeEnd = (nextOpen) => (nextOpen ? onOpen() : onClose());
  return null;
}

const noop = () => {};
let screen = { open: noop, close: noop, rerender: noop };
function Screen() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [, setTick] = useState(0);
  // A new callback identity per render, the worst case: the library re-runs
  // toggleDrawer(open), so onOpen, after every render.
  const openDrawer = () => setDrawerOpen(true);
  const closeDrawer = () => setDrawerOpen(false);
  useOpenHaptic(drawerOpen);
  screen = { open: openDrawer, close: closeDrawer, rerender: () => setTick((n) => n + 1) };
  return <LibraryDrawer open={drawerOpen} onOpen={openDrawer} onClose={closeDrawer} />;
}

const opens = () => calls.filter(([name]) => name === 'impact' || name === 'android').length;
const mount = () =>
  act(() => {
    create(<Screen />);
  });
const run = (fn: () => void) => act(fn);

describe('the drawer open haptic', () => {
  test('mounting closed fires nothing', () => {
    mount();
    expect(opens()).toBe(0);
  });

  test('the menu button opens with exactly one haptic, though the library calls onOpen again', () => {
    mount();
    run(() => screen.open());
    expect(opens()).toBe(1);
  });

  test('a rerender, a repeated open and an open swipe that settles open add none', () => {
    mount();
    run(() => screen.open());
    run(() => screen.rerender());
    run(() => screen.open());
    run(() => swipeEnd(true));
    expect(opens()).toBe(1);
  });

  test('closing adds none; closing and reopening adds one', () => {
    mount();
    run(() => screen.open());
    run(() => screen.close());
    expect(opens()).toBe(1);
    run(() => screen.open());
    expect(opens()).toBe(2);
  });

  test('a committed swipe opens with one haptic; a canceled swipe adds none', () => {
    mount();
    run(() => swipeEnd(false));
    expect(opens()).toBe(0);
    run(() => swipeEnd(true));
    expect(opens()).toBe(1);
  });

  test('the app setting off silences it and the drawer still opens', () => {
    useSoundStore.getState().setHapticsEnabled(false);
    mount();
    run(() => screen.open());
    expect(calls).toEqual([]);
  });
});

describe('haptics.open', () => {
  test('iOS: one light impact (UIKit honors the System Haptics setting)', () => {
    haptics.open();
    expect(calls).toEqual([['impact', 'light']]);
  });

  test("Android: the view's haptic feedback, which honors the system touch feedback setting", () => {
    platform.OS = 'android';
    haptics.open();
    expect(calls).toEqual([['android', 'context-click']]);
  });

  test('an unavailable native module neither throws nor leaves a rejection unhandled', async () => {
    reject = true;
    expect(() => haptics.open()).not.toThrow();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
  });
});
