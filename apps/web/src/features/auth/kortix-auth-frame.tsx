'use client';

import { KortixLogo } from '@kortix/ui/kortix-logo';

/**
 * The frame every Kortix sign-in surface shares (`/auth`, forgot password,
 * reset password): one centered column under the Kortix symbol, and nothing
 * beside it. KortixLogo swaps in a branded instance's own icon.
 */
export function useKortixAuthFrame() {
  return {
    centered: true,
    mark: <KortixLogo variant="icon" size={28} className="text-foreground" />,
  };
}
