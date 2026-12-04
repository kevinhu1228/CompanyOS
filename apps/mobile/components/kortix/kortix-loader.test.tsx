/**
 * The loader rule (KRTX-5412): `KortixLoader`, the loader of every list, page,
 * sheet, button and tool row, is the platform's own spinner. Only
 * `KortixBrandLoader`, the start-route screen right after the native splash,
 * draws the animated Kortix mark.
 */
import { describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let scheme: 'light' | 'dark' = 'light';

mock.module('react-native', () => ({ View: host('view'), ActivityIndicator: host('spinner') }));
mock.module('lottie-react-native', () => ({ default: host('lottie') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: scheme }) }));
mock.module('@/lib/utils', () => ({ cn: (...c: unknown[]) => c.filter(Boolean).join(' ') }));
mock.module('expo-router/react-navigation', () => ({ DarkTheme: { colors: {} }, DefaultTheme: { colors: {} } }));

const { KortixLoader, KortixBrandLoader } = await import('./kortix-loader');
const { THEME } = await import('@/lib/utils/theme');

function render(element: React.ReactElement) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(element);
  });
  if (!renderer) throw new Error('not rendered');
  const root = renderer.root;
  const all = (type: string) => root.findAll((n: ReactTestInstance) => n.type === type);
  return { spinners: all('spinner'), lotties: all('lottie') };
}

describe('KortixLoader', () => {
  test('draws the native spinner, never the animated logo', () => {
    const { spinners, lotties } = render(<KortixLoader />);
    expect(lotties).toHaveLength(0);
    expect(spinners).toHaveLength(1);
    expect(spinners[0].props.size).toBe('small');
  });

  test('maps the bigger presets to the large native spinner', () => {
    expect(render(<KortixLoader size="medium" />).spinners[0].props.size).toBe('large');
    expect(render(<KortixLoader size="large" />).spinners[0].props.size).toBe('large');
  });

  test('customSize scales the small spinner into a box of that size', () => {
    const { spinners } = render(<KortixLoader customSize={14} />);
    expect(spinners[0].props.size).toBe('small');
    expect(spinners[0].props.style).toEqual({ width: 14, height: 14, transform: [{ scale: 0.7 }] });
  });

  test('colors the spinner with the theme muted foreground, forceTheme wins', () => {
    scheme = 'dark';
    expect(render(<KortixLoader />).spinners[0].props.color).toBe(THEME.dark.mutedForeground);
    expect(render(<KortixLoader forceTheme="light" />).spinners[0].props.color).toBe(THEME.light.mutedForeground);
    scheme = 'light';
    expect(render(<KortixLoader />).spinners[0].props.color).toBe(THEME.light.mutedForeground);
  });
});

describe('KortixBrandLoader', () => {
  test('draws the animated logo at the 80 pt splash size, no spinner', () => {
    const { spinners, lotties } = render(<KortixBrandLoader />);
    expect(spinners).toHaveLength(0);
    expect(lotties).toHaveLength(1);
    expect(lotties[0].props.style).toEqual({ width: 80, height: 80 });
  });
});
