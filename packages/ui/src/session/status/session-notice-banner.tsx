'use client';

import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertActions as BannerAlertActions, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import { type StatusTone } from '../../primitives/status';
import { WarningCircleIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';

export interface SessionNoticeProps {
  tone?: StatusTone;
  title: string;
  message?: string;
  action?: ReactNode;
}

/**
 * A session state that ends what the conversation can do, told beside a
 * readable conversation instead of in place of it.
 *
 * A start failure, a stopped session with no computer, and a lost computer each
 * replaced the whole session with a full-screen card, even when the
 * conversation was on screen a moment earlier: the saved copy paints the
 * transcript before the computer answers, so the card hid history the user
 * could read. The same state, its words and its action now sit in the
 * composer's slot (`SessionChat`'s `inputReplacement`): nothing can be sent,
 * and nothing covers the thread.
 */
export function SessionNotice({ tone = 'warning', title, message, action }: SessionNoticeProps) {
  return (
    <div role="status" aria-live="polite" data-session-notice-banner="">
      <BannerAlert variant={({ neutral: 'default', info: 'default', success: 'success', warning: 'warning', destructive: 'destructive' } as const)[tone ?? 'neutral']} ><BannerAlertMedia><WarningCircleIcon /></BannerAlertMedia><BannerAlertTitle>{title}</BannerAlertTitle><BannerAlertDescription>
        {message}
      </BannerAlertDescription><BannerAlertActions>{action}</BannerAlertActions></BannerAlert>
    </div>
  );
}

/**
 * The same notice above the thread, at the position `SessionConnectingBanner`
 * takes while a computer boots: for the rare state where the conversation is
 * readable but its chat cannot mount, so there is no composer slot to take.
 */
export function SessionNoticeBanner(props: SessionNoticeProps) {
  return (
    // Under the session header bar (h-11; on a phone plus the notch inset), never over it.
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 top-11 z-30 flex justify-center px-3 pt-2',
        'max-md:top-[calc(var(--spacing)*11+env(safe-area-inset-top))]', // audit:allow device safe-area inset, not a spacing step
      )}
    >
      {/* Solid ground under the banner's tinted fill, so the thread behind it
          never shows through. */}
      <div className="bg-background pointer-events-auto w-full max-w-xl rounded-md shadow-xs">
        <SessionNotice {...props} />
      </div>
    </div>
  );
}
