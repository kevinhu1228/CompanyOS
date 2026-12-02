/**
 * Apps and extensions is the app's one download surface (KRTX-5116): the
 * full-screen Download overlay is gone, so this dialog must carry what only
 * the overlay had, the phone app and a way to every installer.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Portals do not render on the server. Keep the real dialog and popover
// context and render their content in place.
const modal = await import('../../primitives/modal');
mock.module('../../primitives/modal', () => ({
  ...modal,
  ModalContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
const popover = await import('../../primitives/popover');
mock.module('../../primitives/popover', () => ({
  ...popover,
  PopoverContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
// The computer pairing read needs the SDK client: a viewer with no paired computer.
const computerConnect = await import('../tunnel/computer-connect');
mock.module('../tunnel/computer-connect', () => ({
  ...computerConnect,
  useOwnsPairedComputer: () => ({ isSuccess: true, owns: false, owned: [] }),
}));

// The server render reads a store's initial state, so the dialog renders open here.
const openState = { open: true, setOpen: () => {} };
mock.module('../stores/apps-modal-store', () => ({
  useAppsModalStore: Object.assign(
    (select: (state: typeof openState) => unknown) => select(openState),
    { getState: () => openState },
  ),
}));

const { AppsModal } = await import('./apps-modal');
const { APP_STORE_URL, GOOGLE_PLAY_URL } = await import('../lib/mobile-store-urls');

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function renderOn(userAgent: string): string {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
  return renderToStaticMarkup(
    <AppsModal chrome={false} onOpenComputer={() => {}} onOpenMcp={() => {}} />,
  );
}

afterEach(() => {
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
});

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';

test('on a computer: the desktop installer for this OS, the phone app through the store QR code, and a link to every installer', () => {
  const html = renderOn(MAC);
  expect(html).toContain('Your devices');
  expect(html).toContain('href="/download/macos"');
  expect(html).toContain('Phone app');
  expect(html).toContain('Get the app');
  expect(html).toContain('Scan to get the app');
  // The computer is not the phone a store link is for: no store button.
  expect(html).not.toContain(APP_STORE_URL);
  expect(html).not.toContain(GOOGLE_PLAY_URL);
  expect(html).toMatch(/href="\/download"[^>]*>All downloads/);
});

test('on an iPhone: the phone app row is the App Store button, no QR code', () => {
  const html = renderOn(IPHONE);
  expect(html).toContain('Phone app');
  expect(html).toContain(`href="${APP_STORE_URL}"`);
  expect(html).not.toContain(GOOGLE_PLAY_URL);
  expect(html).not.toContain('Scan to get the app');
});

test('on an Android phone: the phone app row is the Google Play button, no QR code', () => {
  const html = renderOn(ANDROID);
  expect(html).toContain(`href="${GOOGLE_PLAY_URL.replaceAll('&', '&amp;')}"`);
  expect(html).not.toContain(APP_STORE_URL);
  expect(html).not.toContain('Scan to get the app');
});
