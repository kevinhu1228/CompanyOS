'use client';

/**
 * The phone's one surface for everything that opens over a session: the
 * panel's cards, a card's detail, an agent, and the dev tools (Terminal,
 * Browser, Desktop, Files). It is the stock `Modal` (`primitives/modal.tsx`)
 * with one compact 48px header row (icon, title, actions, close), not a
 * drawer and not a restyled card.
 *
 * One fixed height (90%, the Modal's own ceiling) for every use: the bodies
 * here stack absolutely positioned layers (the panel's cards under a detail
 * or a tool), which add no height, so a modal sized to its content collapsed
 * to its title row.
 */

import type { ReactNode } from 'react';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Close } from '../../icons/close';
import { Button } from '../../primitives/button';
import { Modal, ModalClose, ModalContent, ModalHeader, ModalTitle } from '../../primitives/modal';

export function SessionMobileModal({
  open,
  onClose,
  title,
  icon,
  meta,
  actions,
  hideHeader = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** The modal's name: drawn in its header, and its accessible name. */
  title: ReactNode;
  icon?: ReactNode;
  /** Beside the title, in body weight (a detail's "3 of 7"). */
  meta?: ReactNode;
  /** Buttons beside the Modal's own close button. */
  actions?: ReactNode;
  /** The body draws its own header and close: the title stays for screen readers only. */
  hideHeader?: boolean;
  children: ReactNode;
}) {
  const tCommon = useTranslations('common');
  return (
    <Modal open={open} onOpenChange={(next) => !next && onClose()}>
      <ModalContent
        closeLabel={tCommon('close')}
        // The close button sits in the compact header row, not floating in the corner.
        showCloseButton={false}
        className="flex h-[90%] flex-col space-y-0 overflow-hidden"
      >
        {hideHeader ? (
          <ModalTitle className="sr-only">{title}</ModalTitle>
        ) : (
          // One 48px row: icon, title, count, the body's actions, close.
          <ModalHeader className="border-border h-12 shrink-0 flex-row items-center gap-2 border-b pt-0 pr-2 pl-4">
            <ModalTitle className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
              {icon && <span className="text-muted-foreground flex shrink-0 [&_svg]:size-4">{icon}</span>}
              <span className="truncate">{title}</span>
              {meta && <span className="text-muted-foreground shrink-0 font-normal tabular-nums">{meta}</span>}
            </ModalTitle>
            {actions && <span className="flex shrink-0 items-center gap-1">{actions}</span>}
            <ModalClose asChild>
              <Button variant="ghost" size="icon-sm" aria-label={tCommon('close')}>
                <Close />
              </Button>
            </ModalClose>
          </ModalHeader>
        )}
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      </ModalContent>
    </Modal>
  );
}
