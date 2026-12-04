'use client';

import { useTranslations } from '../../i18n';
/**
 * `SessionDetailPanel` — the right-hand panel's entire body.
 *
 * One shell, one card, four views. Terminal, browser, files and file preview
 * all render inside `DetailLayer`'s card frame; none of them gets a surface of
 * its own. The terminal used to be the exception — a hand-copied second frame
 * living beside the shell, which is what made it read as its own sidebar — and
 * it now arrives as `DetailLayer`'s `persistentLayer`, mounted once so its PTY
 * WebSocket survives every close.
 *
 * Desktop has no home view behind the card: the Outputs/Context/Preview cards
 * moved to the floating overlay over the chat. The panel is content-driven, so
 * an empty home is never on screen — `closeDetail` closes the panel itself.
 *
 * Mobile keeps the old composition. There the panel is already a bottom drawer
 * and the overlay does not exist, so the cards remain the drawer's home view
 * and the terminal comes up as its own drawer (a second horizontal layer inside
 * a bottom sheet would be a maze).
 */

import { SessionMobileModal } from './session-mobile-modal';
import { SessionTerminalPanel } from '../../terminal/session-terminal-panel';
import { SessionBootStatus } from '../status/session-starting-loader';
import { useIsMobile } from '../../internal/hooks';
import { TerminalIcon } from '@phosphor-icons/react';
import { DetailLayer, type PersistentLayer } from './easy/detail-view';
import { EasyPanel } from './easy/easy-panel';
import { useOptionalSessionPanel } from './session-panel-provider';

export function SessionDetailPanel() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const isMobile = useIsMobile();
  const panel = useOptionalSessionPanel();
  if (!panel) return null;

  const { detail, closeDetail, terminalOpen, terminalSwap, closeTerminal, sessionId } = panel;
  const { projectId, projectSessionId, booting } = panel;
  // While the computer boots, a card wears its real chrome over the wake status,
  // and the panel with no card open shows that status alone, never blank.

  const terminalLayer: PersistentLayer = {
    open: terminalOpen,
    swap: terminalSwap,
    title: tI18nComplete.raw('texte0926fdac700'),
    icon: <TerminalIcon className="text-muted-foreground size-4 shrink-0" />,
    onClose: closeTerminal,
    body: booting ? (
      <SessionBootStatus projectId={projectId} sessionId={projectSessionId} />
    ) : (
      <SessionTerminalPanel
        sessionId={sessionId}
        projectId={projectId}
        projectSessionId={projectSessionId}
        hidden={!terminalOpen}
      />
    ),
  };

  if (isMobile && booting) {
    return <SessionBootStatus projectId={projectId} sessionId={projectSessionId} />;
  }

  if (isMobile) {
    return (
      <div className="relative h-full w-full">
        <DetailLayer detail={detail} onBack={closeDetail} isMobile>
          <div className="h-full overflow-auto p-3">
            <EasyPanel />
          </div>
        </DetailLayer>

        {/* The modal unmounts its content on close, so the shell reconnects on
            every open: the tradeoff mobile has always accepted. */}
        <SessionMobileModal
          open={terminalOpen}
          onClose={closeTerminal}
          title={tI18nComplete.raw('texte0926fdac700')}
          icon={<TerminalIcon />}
        >
            <div className="min-h-0 flex-1 overflow-hidden">
              <SessionTerminalPanel
                sessionId={sessionId}
                projectId={projectId}
                projectSessionId={projectSessionId}
              />
            </div>
        </SessionMobileModal>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <DetailLayer
        detail={detail}
        onBack={closeDetail}
        isMobile={false}
        persistentLayer={terminalLayer}
      >
        {/* Only while nothing covers the home: one wake status mounted at a time. */}
        {booting && !detail && !terminalOpen ? (
          <SessionBootStatus projectId={projectId} sessionId={projectSessionId} />
        ) : // Open with nothing on it — every path that opens the panel gives it
        // a detail or the terminal in the same update, but a click whose
        // content has not landed yet can sit in between. Name the state;
        // never draw a blank panel.
        !detail && !terminalOpen ? (
          <div className="text-muted-foreground flex h-full items-center justify-center p-8 text-center text-sm">
            {tI18nComplete.raw('text49abaf804ab3')}
          </div>
        ) : null}
      </DetailLayer>
    </div>
  );
}
