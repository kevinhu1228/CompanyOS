'use client';

/**
 * Present mode. The header's Present (or ⌘Enter / F5) shows the deck full screen from the
 * current slide; Present with speaker notes also opens the presenter window
 * (`deck-presenter.tsx`).
 *
 * The audience view is a portal root on `document.body` that asks for the Fullscreen API. A
 * browser that refuses (no user gesture left, a frame without the permission) keeps the same root
 * as a fixed overlay over the whole viewport. Slides draw in the stage's sandboxed frame
 * (`sandbox="allow-same-origin"`, no scripts); the 200 ms crossfade is CSS inside that frame.
 *
 * Both views run from one `PresentState` in this component. Every change is a `PresentMessage`
 * (`present-channel.ts`), applied here and posted on `BroadcastChannel('kortix-deck-<id>')`.
 * Ending (Esc, End, closing either window) returns the editor to the last slide shown.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { infoToast, warningToast } from '@kortix/ui/toast';
import {
  ArrowsOutIcon,
  CaretLeftIcon,
  CaretRightIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from '@/i18n/use-translations';

import { DeckStageContext, useDeck, useDeckStore } from './deck-context';
import { PresentMedia } from './deck-present-media';
import { DeckPresenter, openPresenterWindow } from './deck-presenter';
import {
  PRESENT_FADE_MS,
  quietMedia,
  showPresentSlide,
  stageSrcdoc,
  syncStage,
} from './deck-stage-sync';
import { DeckBaseContext } from './deck-thumb';
import { SLIDE_H, SLIDE_W } from './deck-view';
import {
  commitDigits,
  initialPresent,
  isPresentMessage,
  presentableSlides,
  presentChannelName,
  presentKey,
  pushDigit,
  rebasePresent,
  reducePresent,
  startIndex,
  stepIndex,
  type PresentCommand,
  type PresentMessage,
  type PresentState,
} from './present-channel';

/** The pointer is hidden, and the control strip fades out, after this long without a move. */
const IDLE_MS = 2000;

interface Session {
  /** This presentation's id: channel messages of another session are ignored. */
  sid: string;
  root: HTMLDivElement;
  popup: Window | null;
  /** The page's other top-level nodes, made `inert` for the session (the editor behind). */
  inerted: Element[];
}

const newSid = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** Leave full screen, give the page back its focus and keys, remove the root, close the presenter. */
function teardown(s: Session): void {
  if (document.fullscreenElement === s.root) void document.exitFullscreen().catch(() => {});
  for (const el of s.inerted) el.removeAttribute('inert');
  s.root.remove();
  if (s.popup && !s.popup.closed) s.popup.close();
}

export interface PresentControls {
  state: PresentState;
  order: string[];
  send: (cmd: PresentCommand) => void;
  /** Run a present-mode key press from either window. True when it was handled. */
  onKey: (e: KeyboardEvent) => boolean;
  next: () => void;
  prev: () => void;
  end: () => void;
}

const prefersReducedMotion = (win: Window) =>
  win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/**
 * Pause every video and audio on this editor's stage. Only the stage: other media on the page
 * (a chat attachment, another tab's player) is not the deck's to stop.
 */
function quietStage(frame: HTMLIFrameElement | null): void {
  let media: HTMLMediaElement[] = [];
  try {
    media = [...(frame?.contentDocument?.querySelectorAll<HTMLMediaElement>('video, audio') ?? [])];
  } catch {
    // The stage is same-origin by design; a refused read leaves it playing.
  }
  for (const el of media) el.pause();
}

/**
 * Mount once inside the deck editor. It does nothing until `requestPresent` runs. The present
 * request is read in the store's own listener, so the Fullscreen request and `window.open` run
 * inside the click or key press that asked for them.
 */
export function DeckPresent({
  artifactId,
  title,
  onEnd,
}: {
  artifactId: string;
  title: string;
  /** Presenting ended: the editor takes the keyboard back. */
  onEnd: () => void;
}) {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const stage = useContext(DeckStageContext);
  const slides = useDeck((s) => s.slides);
  const order = useMemo(() => presentableSlides(slides), [slides]);
  const orderRef = useRef(order);
  orderRef.current = order;

  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [state, setState] = useState<PresentState | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const channel = useRef<BroadcastChannel | null>(null);
  const digits = useRef({ value: '', at: 0 });
  const tRef = useRef(t);
  tRef.current = t;

  /** Apply a command here (no echo on the channel). */
  const apply = useCallback((cmd: PresentCommand) => {
    setState((prev) => (prev ? reducePresent(prev, cmd, orderRef.current) : prev));
  }, []);
  const send = useCallback(
    (cmd: PresentCommand) => {
      apply(cmd);
      const sid = sessionRef.current?.sid;
      if (!sid) return;
      try {
        channel.current?.postMessage({ ...cmd, sid } satisfies PresentMessage);
      } catch {
        // A closed channel: this window still follows the message.
      }
    },
    [apply],
  );

  // Start: run inside the store update, which runs inside the user's click or key press.
  useEffect(() => {
    return store.subscribe((s, prev) => {
      if (s.present.count === prev.present.count) return;
      if (stateRef.current && !stateRef.current.ended) return;
      const t = tRef.current;
      const ids = presentableSlides(s.slides);
      if (!ids.length) {
        infoToast(t('presentAllSkipped'));
        return;
      }
      const sid = newSid();
      let popup: Window | null = null;
      if (s.present.withNotes) {
        popup = openPresenterWindow(sid, t('presenterTitle', { title }));
        if (!popup) {
          warningToast(t('popupBlocked'));
          return;
        }
      }
      const root = document.createElement('div');
      root.setAttribute('data-testid', 'deck-present-root');
      root.className = 'dark fixed inset-0 z-[2147483000] bg-black';
      document.body.appendChild(root);
      // The editor behind takes no focus, clicks or keys while presenting.
      const inerted = [...document.body.children].filter(
        (el) => el !== root && !el.hasAttribute('inert'),
      );
      for (const el of inerted) el.setAttribute('inert', '');
      // A video playing on the editor's stage behind stops: only the presentation plays sound.
      quietStage(stage?.frame() ?? null);
      // Refused (no gesture left after the popup, or no permission): the root stays a fixed
      // overlay over the whole viewport.
      try {
        void root.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
      } catch {
        // Old browsers throw instead of rejecting.
      }
      digits.current = { value: '', at: 0 };
      setState(initialPresent(ids, startIndex(s.slides, ids, s.currentSlideId)));
      setSession({ sid, root, popup, inerted });
    });
  }, [store, artifactId, title, stage]);

  // The deck changed while presenting (an agent's write): stay on the same slide.
  useEffect(() => {
    setState((prev) => (prev ? rebasePresent(prev, order) : prev));
  }, [order]);

  // The channel: messages from another window of this origin presenting the same deck.
  useEffect(() => {
    if (!session || typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(presentChannelName(artifactId));
    channel.current = ch;
    const { sid } = session;
    ch.onmessage = (e) => {
      if (isPresentMessage(e.data, sid)) apply(e.data);
    };
    return () => {
      ch.close();
      if (channel.current === ch) channel.current = null;
    };
  }, [session, artifactId, apply]);

  const go = useCallback(
    (index: number) => {
      const ids = orderRef.current;
      const i = stepIndex(index, 0, ids.length);
      send({ type: 'goto', index: i, id: ids[i] });
    },
    [send],
  );
  const step = useCallback(
    (delta: number) => go(stepIndex(stateRef.current?.index ?? 0, delta, orderRef.current.length)),
    [go],
  );
  const next = useCallback(() => step(1), [step]);
  const prev = useCallback(() => step(-1), [step]);
  const end = useCallback(() => send({ type: 'end' }), [send]);

  const onKey = useCallback(
    (e: KeyboardEvent): boolean => {
      const s = stateRef.current;
      if (!s || s.ended || e.isComposing) return false;
      const action = presentKey(e);
      if (!action) return false;
      const buffer = digits.current;
      // A focused present-mode button (the strip, the presenter's controls) keeps Space and
      // Enter, except an Enter that ends a typed slide number.
      const target = e.target as Element | null;
      const root = sessionRef.current?.root;
      const ownButton =
        !!target?.closest?.('button') &&
        (!!root?.contains(target) || target.ownerDocument !== document);
      const jumping = action === 'enter' && !!buffer.value;
      if ((e.key === ' ' || e.key === 'Enter') && ownButton && !jumping) return false;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'digit') {
        const now = performance.now();
        digits.current = { value: pushDigit(buffer.value, e.key, now, buffer.at), at: now };
        return true;
      }
      digits.current = { value: '', at: 0 };
      const count = orderRef.current.length;
      switch (action) {
        case 'enter': {
          const jump = commitDigits(buffer.value, count);
          if (jump === null) next();
          else go(jump);
          break;
        }
        case 'next':
          next();
          break;
        case 'prev':
          prev();
          break;
        case 'first':
          go(0);
          break;
        case 'last':
          go(count - 1);
          break;
        case 'black':
          send({ type: 'black', on: s.screen !== 'black' });
          break;
        case 'white':
          send({ type: 'white', on: s.screen !== 'white' });
          break;
        case 'exit':
          end();
          break;
      }
      return true;
    },
    [go, next, prev, end, send],
  );

  // Keys in this window. Capture, so the editor's own keys never see a handled press.
  useEffect(() => {
    if (!session) return;
    const handler = (e: KeyboardEvent) => void onKey(e);
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [session, onKey]);

  // Leaving full screen (the browser's own Esc) ends presenting.
  useEffect(() => {
    if (!session) return;
    let entered = false;
    const onChange = () => {
      if (document.fullscreenElement === session.root) entered = true;
      else if (entered) end();
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [session, end]);

  // Closing the presenter window ends presenting; closing this page closes the presenter.
  useEffect(() => {
    if (!session) return;
    const { popup } = session;
    const closeAll = () => {
      if (popup && !popup.closed) popup.close();
    };
    window.addEventListener('pagehide', closeAll);
    if (!popup) return () => window.removeEventListener('pagehide', closeAll);
    popup.addEventListener('pagehide', end);
    const poll = window.setInterval(() => {
      if (popup.closed) end();
    }, 500);
    return () => {
      window.removeEventListener('pagehide', closeAll);
      popup.removeEventListener('pagehide', end);
      window.clearInterval(poll);
    };
  }, [session, end]);

  // End: leave full screen, remove the root, close the presenter, back to the last slide shown.
  useEffect(() => {
    if (!session || !state?.ended) return;
    teardown(session);
    if (state.id) store.getState().goTo(state.id);
    setSession(null);
    setState(null);
    onEnd();
  }, [session, state, store, onEnd]);

  // Unmount while presenting (the deck closed): clean up the same way.
  useEffect(
    () => () => {
      if (sessionRef.current) teardown(sessionRef.current);
    },
    [],
  );

  if (!session || !state || state.ended) return null;
  const controls: PresentControls = { state, order, send, onKey, next, prev, end };
  return (
    <>
      {createPortal(<AudienceView controls={controls} title={title} />, session.root)}
      {session.popup && !session.popup.closed
        ? createPortal(
            <DeckPresenter controls={controls} title={title} popup={session.popup} />,
            session.popup.document.body,
          )
        : null}
    </>
  );
}

/** The audience view: the slide letterboxed on black, the control strip on a pointer move. */
function AudienceView({ controls, title }: { controls: PresentControls; title: string }) {
  const t = useTranslations('artifacts.deck');
  const { state, order, next, prev, end } = controls;
  const [idle, setIdle] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const self = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  const wake = useCallback(() => {
    setIdle(false);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    const root = self.current?.parentElement;
    const read = () => setFullscreen(!!root && document.fullscreenElement === root);
    read();
    document.addEventListener('fullscreenchange', read);
    return () => document.removeEventListener('fullscreenchange', read);
  }, []);

  // The keyboard starts here, away from the editor's controls behind the overlay.
  useEffect(() => {
    self.current?.focus({ preventScroll: true });
  }, []);

  const onClick = (e: ReactMouseEvent) => {
    if (e.button !== 0 || (e.target as Element).closest('[data-present-controls]')) return;
    next();
  };
  const stop = (e: ReactMouseEvent) => e.stopPropagation();

  return (
    <div
      ref={self}
      tabIndex={-1}
      className="absolute inset-0 outline-none select-none"
      style={{ cursor: idle ? 'none' : 'default' }}
      onPointerMove={wake}
      onClick={onClick}
      aria-label={title}
      role="region"
    >
      <PresentFrame slideId={state.id} fade title={title} media />
      <ScreenCover screen={state.screen} />
      <div
        data-present-controls
        onClick={stop}
        className={cn(
          'bg-popover/90 text-popover-foreground absolute right-4 bottom-4 flex items-center gap-0.5 rounded-lg border p-0.5 shadow-md transition-opacity duration-moderate ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
          idle ? 'pointer-events-none opacity-0' : 'opacity-100',
        )}
        inert={idle}
      >
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('previous')}
          disabled={state.index <= 0}
          onClick={prev}
        >
          <CaretLeftIcon />
        </Button>
        <span className="px-1.5 text-xs tabular-nums" data-testid="present-position">
          {t('presentPosition', { current: state.index + 1, total: order.length })}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('next')}
          disabled={state.index >= order.length - 1}
          onClick={next}
        >
          <CaretRightIcon />
        </Button>
        {!fullscreen ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('presentFullscreen')}
            onClick={() => {
              const root = self.current?.parentElement;
              void root?.requestFullscreen?.().catch(() => {});
            }}
          >
            <ArrowsOutIcon />
          </Button>
        ) : null}
        <Button size="icon-sm" variant="ghost" aria-label={t('presentExit')} onClick={end}>
          <XIcon />
        </Button>
      </div>
    </div>
  );
}

/** The black (B) or white (W, .) screen over the slide. Instant: it is a keyboard action. */
export function ScreenCover({ screen }: { screen: PresentState['screen'] }) {
  if (screen === 'slide') return null;
  return (
    <div
      data-testid={`present-${screen}`}
      className={cn('absolute inset-0', screen === 'black' ? 'bg-black' : 'bg-white')}
    />
  );
}

/**
 * One slide of the deck, letterboxed at 16:9 in its parent (which must be positioned). The deck
 * runs in a sandboxed frame without scripts, written once and patched in place like the stage.
 */
export function PresentFrame({
  slideId,
  fade,
  title,
  slideClassName,
  mute = false,
  media = false,
}: {
  slideId: string | null;
  fade: boolean;
  title: string;
  /** Mute every media element (the presenter window: sound plays in the audience view only). */
  mute?: boolean;
  /** Classes of the letterboxed slide box (a border, rounded corners). */
  slideClassName?: string;
  /** Videos play over the slide (the audience view; the presenter shows posters). */
  media?: boolean;
}) {
  const store = useDeckStore();
  const base = useContext(DeckBaseContext);
  const deck = useDeck((s) => s.deck);
  const slideHtml = useDeck((s) => s.slideHtml);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [loaded, setLoaded] = useState(false);
  const [srcdoc] = useState(() => stageSrcdoc(store.getState().deck, base, null));
  const shown = useRef<string | null>(null);

  // The parent may live in the presenter window: observe with that window's ResizeObserver.
  useLayoutEffect(() => {
    const el = box.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new win.ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    syncStage(doc, deck, slideHtml, base);
    quietMedia(doc, shown.current, mute);
  }, [loaded, deck, slideHtml, base, mute]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    const win = box.current?.ownerDocument.defaultView;
    if (!loaded || !doc || !win) return;
    const animate = fade && shown.current !== null && !prefersReducedMotion(win);
    showPresentSlide(doc, slideId, shown.current, animate);
    quietMedia(doc, slideId, mute);
    shown.current = slideId;
    if (!animate) return;
    // Once the fade is over, the slide it left stops showing under the new one.
    const done = win.setTimeout(
      () => showPresentSlide(doc, slideId, null, true),
      PRESENT_FADE_MS + 20,
    );
    return () => win.clearTimeout(done);
  }, [loaded, slideId, fade, mute]);

  const scale = size.w && size.h ? Math.min(size.w / SLIDE_W, size.h / SLIDE_H) : 0;
  return (
    <div ref={box} className="absolute inset-0 overflow-hidden">
      <div
        className={cn('absolute overflow-hidden', slideClassName)}
        style={{
          width: SLIDE_W * scale,
          height: SLIDE_H * scale,
          left: (size.w - SLIDE_W * scale) / 2,
          top: (size.h - SLIDE_H * scale) / 2,
          visibility: loaded && scale ? 'visible' : 'hidden',
        }}
      >
        <iframe
          ref={frame}
          title={title}
          sandbox="allow-same-origin"
          srcDoc={srcdoc}
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
          className="pointer-events-none absolute top-0 left-0 origin-top-left border-0"
          style={{ width: SLIDE_W, height: SLIDE_H, transform: `scale(${scale})` }}
        />
        {media ? <PresentMedia frame={frame} loaded={loaded} slideId={slideId} scale={scale} /> : null}
      </div>
    </div>
  );
}
