import * as React from 'react';

import { useMediaQuery } from './use-media-query';

export const MOBILE_BREAKPOINT = 768;

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };
    mql.addEventListener('change', onChange);
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return !!isMobile;
}

/**
 * Below Tailwind's `sm` (640px): a phone. The composer's attach / agent row
 * moves under the card only here; a 720px desktop window keeps it inside.
 * The query is the one `max-sm:` compiles to, so a fractional width (zoom)
 * flips layout and CSS together.
 */
export function useIsPhone() {
  return useMediaQuery('not all and (min-width: 40rem)');
}
