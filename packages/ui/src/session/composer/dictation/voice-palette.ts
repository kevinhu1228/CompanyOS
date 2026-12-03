'use client';

import { useMemo } from 'react';

import { useUserPreferencesStore } from '../../../internal/stores/user-preferences-store';
import {
  customGradientConfig,
  gradientColors,
  normalizeCustomWallpaper,
  normalizePresetOverrides,
  presetWithOverride,
} from '../../../theme/wallpaper-gradients';
import { DEFAULT_WALLPAPER_ID, getSelectableWallpaper } from '../../../theme/wallpapers';

/**
 * The glow takes the colours of the wallpaper behind the app. A black-and-white
 * wallpaper (Blank, the default; Dither; the monochrome shaders) has none, so
 * the glow uses the brand accent: the focus ring's blue (`--ring`, #0099ff),
 * from its deep shade to its light tint.
 */
export const RING_BLUE = ['#005fa3', '#0077cc', '#0099ff', '#4db8ff', '#99d6ff'];

/** The active wallpaper's palette (faint edge → core) in this theme, or null for a black-and-white one. */
export function useWallpaperPalette(dark: boolean): readonly string[] | null {
  const wallpaperId = useUserPreferencesStore((s) => s.preferences.wallpaperId ?? DEFAULT_WALLPAPER_ID);
  const storedCustom = useUserPreferencesStore((s) => s.preferences.customWallpaper);
  const storedOverrides = useUserPreferencesStore((s) => s.preferences.wallpaperOverrides);
  return useMemo(() => {
    const wallpaper = getSelectableWallpaper(wallpaperId);
    if (wallpaper.type === 'custom') {
      return gradientColors(customGradientConfig(normalizeCustomWallpaper(storedCustom)), dark);
    }
    if (wallpaper.type === 'gradient' && wallpaper.gradient) {
      const overrides = normalizePresetOverrides(storedOverrides);
      const override = overrides[wallpaper.id as keyof typeof overrides];
      return gradientColors(presetWithOverride(wallpaper.gradient, override), dark);
    }
    return null;
  }, [wallpaperId, storedCustom, storedOverrides, dark]);
}

