'use client';

import type { Bot, SessionLogBlock } from '@kortix/sdk';
import { useAddBotMemoryNote, useBotRuns, useSessionLogThread, useSessionPrompts, useUnarchiveBot, type UseSessionResult } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { useUiViewerId } from '../../providers/ui-provider';
import { SessionPanelFallback } from '../../session/panel/panel-fallback';
import { markdownToPlainText } from '../spaces/space-timeline';
import { BotComposer, focusBotComposer, type BotOutgoing, type BotReplyTarget } from './bot-composer';
import {
  conversationItems,
  conversationRows,
  lastPersonText,
  parseReply,
  replyExcerpt,
  showSender,
  taskReports,
  withTasks,
  type BotSender,
  type ConversationItem,
} from './bot-conversation-items';
import { BotConversationEmpty } from './bot-conversation-empty';
import { BotGroup, RowView, UnreadLine } from './bot-conversation-rows';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { BotTasksBar } from './bot-tasks-bar';
import { BotRememberContext } from './bot-message-actions';

/**
 * The conversation column: the width of the session transcript. The stream
 * and the composer share it, so their edges are one x. The gutter follows
 * the chat's own width (`@container/botchat`), not the window: the column
 * narrows when the right panel opens.
 */
const COLUMN = 'mx-auto w-full max-w-3xl min-w-0 px-4 @xl/botchat:px-7';
/** How close to the end counts as "at the end" (px): a pixel of drift does not stop the follow. */
const END_SLACK_PX = 64;
/** The paced read of the live thread, as the session transcript paces it. */
const THREAD_THROTTLE_MS = 50;
/** How long the "New" line stays once it is on screen with the tab visible (ms). */
const UNREAD_CLEAR_MS = 2000;

/** What the chat knows beyond its current session (`BotChat`). */
interface ChatScope {
  /** The chat's older sessions, newest first (`BotChat.previous_session_ids`). */
  previousSessionIds: readonly string[];
  /** People in the chat (`BotChat.member_count`): more than one draws sender names. */
  memberCount: number;
}

/**
 * The Bot chat as a plain conversation: people's messages in bubbles on the
 * right, the Bot's replies in bubbles on the left, the files it shows as
 * cards on the left, and a centred time line between quiet runs. In a chat
 * shared by several people, a run from someone else opens with their name.
 * Above the current session, the chat's older sessions load as one history.
 * The session behind it keeps every tool call and step; "View work" in a
 * reply's More menu opens it.
 */
export function BotConversation({ bot, session, previousSessionIds, memberCount }: { bot: Bot; session: UseSessionResult } & ChatScope) {
  const { projectId, sessionId, runtimeSessionId } = session;
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      {/* The Bot's files live in its drive folder (`/drives/bot`): cards, the side panel and
          downloads read them through the drive API, as on the session page. */}
      <SessionDriveFilesScope projectId={projectId} sessionId={sessionId} />
      <div className="@container/botchat relative flex min-h-0 flex-1 flex-col">
        <ConversationBody bot={bot} session={session} previousSessionIds={previousSessionIds} memberCount={memberCount} />
        {/* Renders nothing once the bot view's side panel is mounted; it covers the window before the runtime is up. */}
        <SessionPanelFallback projectId={projectId} projectSessionId={sessionId} runtimeSessionId={runtimeSessionId} />
      </div>
    </ProjectScope>
  );
}

function ConversationBody({ bot, session, previousSessionIds, memberCount }: { bot: Bot; session: UseSessionResult } & ChatScope) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  // The viewer's own message before its echo: the same sender as the echo, so the run does not split.
  const self = useMemo<BotSender | null>(() => (viewerId ? { id: viewerId, name: '' } : null), [viewerId]);
  const senderName = useCallback(
    (item: ConversationItem) => (item.kind === 'person' && showSender(item, viewerId, memberCount) ? (item.sender?.name ?? null) : null),
    [viewerId, memberCount],
  );
  // The session's inbox joins the thread, as on the session page. The server
  // re-mints a prompt's id when it delivers it (a prompt that waited for the
  // computer to boot or for a turn to end): only the inbox row names both ids,
  // so without it the bubble drawn at Enter and the delivered message both stay.
  // It also draws a prompt the log does not hold yet, files included. Another
  // person's queued prompt waits for the log, where it carries their name.
  const inbox = useSessionPrompts(session.projectId, session.sessionId);
  const ownInbox = useMemo(() => {
    const mine = (author: string | null | undefined) => !author || author === viewerId;
    return { prompts: inbox.prompts.filter((p) => mine(p.author_user_id)), sent: inbox.sent.filter((p) => mine(p.author_user_id)) };
  }, [inbox.prompts, inbox.sent, viewerId]);
  const thread = useSessionLogThread(session, undefined, {
    throttleMs: THREAD_THROTTLE_MS,
    prompts: ownInbox,
  });
  const busy = session.isBusy;
  // The Bot's runs: its tasks join the chat (`withTasks`) and the bar above the composer.
  // The list re-reads every 5 s while a task runs (`useBotRuns`).
  const runs = useBotRuns(session.projectId, bot.bot_id);
  const runList = runs.data;
  const items = useMemo(() => {
    const all = conversationItems(thread?.messages ?? []);
    // A failed model call the turn is still retrying is not a failed reply yet.
    const settled = busy && all[all.length - 1]?.kind === 'failed' ? all.slice(0, -1) : all;
    return withTasks(settled, runList ?? [], session.sessionId, taskReports(thread?.messages ?? []));
  }, [thread, busy, runList, session.sessionId]);
  const workHref = uiRoutes().session(session.projectId, session.sessionId);
  const ready = session.switched && !!session.runtimeSessionId;
  const canChat = !bot.archived_at && bot.access.use;

  // "Remember this" on a reply: shared memory for people who configure the Bot, their own otherwise.
  const addNote = useAddBotMemoryNote(session.projectId, bot);
  const remember = useCallback(
    (text: string) =>
      addNote.mutate(
        {
          scope: bot.access.configure ? 'bot' : 'mine',
          text,
          source_session_id: session.sessionId,
        },
        {
          onSuccess: () => successToast(t('chat.remembered')),
          onError: () => errorToast(t('chat.rememberFailed')),
        },
      ),
    [addNote, bot.access.configure, session.sessionId, t],
  );

  // A message sent before the bot's computer is up waits here, drawn as sent, and goes out once it is.
  const [waiting, setWaiting] = useState<{ text: string; at: string }[]>([]);
  const { send } = session;
  useEffect(() => {
    if (!ready || waiting.length === 0) return;
    for (const item of waiting) send(item.text);
    setWaiting([]);
  }, [ready, waiting, send]);

  // A message with files, drawn as sent while its uploads finish (see `fromComposer`).
  const personCount = useMemo(() => items.filter((item) => item.kind === 'person').length, [items]);
  const [outgoing, setOutgoing] = useState<{ key: string; text: string; files: SessionLogBlock[]; at: string; after: number }[]>([]);

  // The last message sent, so a send that failed keeps its bubble and offers Retry.
  const [lastSent, setLastSent] = useState<{ text: string; at: string } | null>(null);
  const unsent = session.sendError && lastSent ? lastSent : null;

  const shown = useMemo<ConversationItem[]>(() => {
    const out: ConversationItem[] = [
      ...items,
      ...waiting.map((item, i) => ({
        kind: 'person' as const,
        key: `waiting:${i}`,
        ...item,
        sender: self,
      })),
    ];
    // Until its echo is in the log: one bubble, never two.
    for (const item of outgoing)
      if ((item.text || item.files.length > 0) && personCount <= item.after)
        out.push({
          kind: 'person',
          key: item.key,
          text: item.text,
          at: item.at,
          sender: self,
          ...(item.files.length > 0 ? { blocks: item.files } : {}),
        });
    if (unsent && lastPersonText(out, viewerId, memberCount > 1) !== unsent.text) out.push({ kind: 'person', key: 'unsent', ...unsent, sender: self });
    return out;
  }, [items, waiting, outgoing, personCount, unsent, self, viewerId, memberCount]);
  // Typing dots while the Bot itself writes. Work it handed to background sessions shows
  // as task cards in the chat and in the tasks bar above the composer (`BotTasksBar`).
  const working = session.isBusy || waiting.length > 0 || outgoing.some((item) => personCount <= item.after);

  const { scrollRef, contentRef, onScroll, unseen, far, atEnd, follow, jump, keepPlace } = useConversationScroll(shown, working);
  const enter = useEnteringKeys(shown, thread !== null);
  const unread = useUnreadMarker(shown, thread !== null, atEnd);

  const submit = useCallback(
    (text: string) => {
      follow();
      const at = new Date().toISOString();
      setLastSent({ text, at });
      if (ready) send(text);
      else setWaiting((queue) => [...queue, { text, at }]);
    },
    [ready, send, follow],
  );

  // A message with files: drawn as sent at once, posted once its uploads are done. The
  // bubble stays until the session log has a newer person message (its echo), and goes
  // when the post fails, which gives the draft back to the composer.
  const fromComposer = useCallback(
    async ({ text, files = [], deliver }: BotOutgoing) => {
      if (!deliver) {
        if (text) submit(text);
        return;
      }
      follow();
      const at = new Date().toISOString();
      const key = `outgoing:${at}`;
      // Echoed ones are already hidden (`shown`); drop them here rather than in an effect.
      // Its files draw by name until the post lands; the delivered message draws the pictures.
      const blocks = files.map((file, i): SessionLogBlock => ({ type: 'attachment', id: `${key}:file:${i}`, name: file.filename, mime: file.mime }));
      setOutgoing((list) => [...list.filter((item) => personCount <= item.after), { key, text, files: blocks, at, after: personCount }]);
      try {
        await deliver();
      } catch (error) {
        setOutgoing((list) => list.filter((item) => item.key !== key));
        throw error;
      }
    },
    [submit, follow, personCount],
  );

  // The message the next send replies to: Reply on a bubble sets it, the composer clears it.
  const [replyTo, setReplyTo] = useState<BotReplyTarget | null>(null);
  const startReply = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'person' && item.kind !== 'bot') return;
      const own = item.kind === 'bot' ? markdownToPlainText(item.text) : parseReply(item.text).text;
      const quote = replyExcerpt(own);
      if (!quote) return;
      setReplyTo({
        key: item.key,
        // Another person's message names them, in any chat; the viewer's own reads as "yourself".
        author: item.kind === 'bot' ? bot.name : item.kind === 'person' && item.sender && item.sender.id !== viewerId ? item.sender.name : null,
        quote,
      });
      focusBotComposer();
    },
    [bot.name, viewerId],
  );

  // An example the person picked from the empty chat: it fills the composer, it does not send.
  const [draft, setDraft] = useState<{ id: number; text: string } | null>(null);
  const pick = useCallback((text: string) => setDraft((prev) => ({ id: (prev?.id ?? 0) + 1, text })), []);

  // A chat with older sessions draws them at once: a session just switched has no log yet
  // (its box is booting), and a blank page there read as a brand-new Bot.
  const loading = shown.length === 0 && !thread && !session.conversationEmpty && !session.isError && previousSessionIds.length === 0;
  if (loading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  }
  if (shown.length === 0 && session.isError) {
    return (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.startFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={session.retry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  const rows = conversationRows(shown, viewerId, memberCount > 1);
  const lastItem = shown[shown.length - 1];
  // Three dots in the Bot's lane while it works and no reply streams in.
  const typing = working && !(lastItem?.kind === 'bot' && lastItem.streaming);
  const lastRow = rows[rows.length - 1];
  const typingAlone = typing && !(lastRow?.type === 'group' && lastRow.side === 'bot');
  const retry = (() => {
    // Only the viewer's own last message: never resend someone else's under the viewer's name.
    const text = lastPersonText(shown, viewerId, memberCount > 1);
    return canChat && !working && text ? () => submit(text) : undefined;
  })();
  const groupProps = {
    enter,
    workHref,
    runtimeSessionId: session.runtimeSessionId ?? undefined,
    sessionId: session.sessionId,
    onReply: canChat ? startReply : undefined,
    senderName,
  };
  const history = previousSessionIds.length > 0;

  // The composer floats over the bottom of the conversation: no band behind it, the
  // messages scroll under it, and the column's bottom padding keeps the last one clear.
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <BotRememberContext.Provider value={canChat ? remember : null}>
        <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
          {shown.length === 0 && !working && !history ? (
            <div className={cn(COLUMN, 'pt-6 pb-40')}>
              <BotConversationEmpty bot={bot} onPick={canChat ? pick : undefined} />
            </div>
          ) : (
            <div ref={contentRef} className={cn(COLUMN, 'flex flex-col gap-4 pt-6 pb-40')}>
              {/* The older sessions sit above this one's own older pages: they load once those are all in. */}
              {history && !session.hasOlder ? <BotEarlierSessions projectId={session.projectId} sessionIds={previousSessionIds} senderName={senderName} onReply={canChat ? startReply : undefined} runs={runList} shared={memberCount > 1} /> : null}
              {session.hasOlder ? <EarlierButton session={session} keepPlace={keepPlace} /> : null}
              {rows.map((row, index) => (
                <Fragment key={row.key}>
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                  <RowView
                    row={row}
                    {...groupProps}
                    typing={typing && index === rows.length - 1}
                    retry={retry}
                    resend={canChat ? submit : undefined}
                    unsent={unsent && row.type === 'group' && row.side === 'person' && index === rows.length - 1 ? unsent.text : null}
                    unread={unread}
                  />
                </Fragment>
              ))}
              {typingAlone ? <BotGroup {...groupProps} items={[]} typing retry={undefined} unread={unread} /> : null}
            </div>
          )}
        </div>
      </BotRememberContext.Provider>
      <div className="absolute inset-x-0 bottom-0">
        {/* The fade: the page colour at the bottom, clear a little above the composer, so
            messages dissolve as they scroll under it. Never takes a click. */}
        <div
          aria-hidden
          className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent"
        />
        <div className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} onClick={jump} />
          <BotTasksBar runs={runList ?? []} />
          {canChat ? (
            <BotComposer
              session={session}
              placeholder={t('chat.placeholder', { name: bot.name })}
              onSend={fromComposer}
              prefill={draft}
              replyTo={replyTo}
              onReplyChange={setReplyTo}
              messages={thread?.messages.length ? thread.messages : undefined}
              onStop={session.isBusy && session.canStop ? () => void session.cancel() : undefined}
            />
          ) : (
            <ClosedComposer projectId={session.projectId} bot={bot} />
          )}
        </div>
      </div>
    </div>
  );
}

/** The composer slot of a chat the viewer cannot write to: archived, or no longer theirs to use. */
function ClosedComposer({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage');
  const unarchive = useUnarchiveBot(projectId);
  const archived = !!bot.archived_at;
  return (
    <div className="bg-background text-muted-foreground flex min-h-11 items-center justify-center gap-3 rounded-xl border px-3.5 text-sm">
      <span className="text-pretty">{archived ? t('chat.archivedLine') : t('chat.noAccessLine')}</span>
      {archived && bot.access.configure ? (
        <Button
          variant="link"
          size="sm"
          className="h-auto px-0"
          disabled={unarchive.isPending}
          aria-busy={unarchive.isPending || undefined}
          onClick={() =>
            unarchive.mutate(bot.bot_id, {
              onError: () => errorToast(t('chat.unarchiveFailed')),
            })
          }
        >
          {t('chat.unarchive')}
        </Button>
      ) : null}
    </div>
  );
}

/** "New messages" after one arrived while the reader was away from the end; "Jump to latest" a screen or more up. */
function ScrollButton({ unseen, far, onClick }: { unseen: boolean; far: boolean; onClick: () => void }) {
  const t = useTranslations('botPage');
  if (!unseen && !far) return null;
  return (
    // 12px above the composer card, whatever its height: the button hangs off the composer slot's top edge.
    <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-3">
      {/* The session page's scroll button: an icon-only round outline button. */}
      <Button
        variant="outline"
        size="icon-md"
        aria-label={unseen ? t('chat.newMessages') : t('chat.jumpToLatest')}
        className="hit-area-2 bg-background hover:bg-muted pointer-events-auto rounded-full active:scale-[0.96] motion-reduce:scale-100"
        onClick={onClick}
      >
        <CaretDownIcon className="size-4" />
      </Button>
    </div>
  );
}

function EarlierButton({ session, keepPlace }: { session: UseSessionResult; keepPlace: ConversationScroll['keepPlace'] }) {
  const t = useTranslations('botPage');
  return (
    <div className="flex justify-center">
      <Button
        variant="ghost"
        size="sm"
        className="text-muted-foreground"
        disabled={session.isLoadingOlder}
        aria-busy={session.isLoadingOlder || undefined}
        onClick={() => void keepPlace(session.loadOlder)}
      >
        {t('chat.earlier')}
      </Button>
    </div>
  );
}

interface ConversationScroll {
  scrollRef: (node: HTMLDivElement | null) => void;
  contentRef: (node: HTMLDivElement | null) => void;
  onScroll: () => void;
  /** A message arrived after the reader left the end. */
  unseen: boolean;
  /** The reader is more than one screen above the end. */
  far: boolean;
  /** The reader is at the end (a ref: read it in effects, not in render). */
  atEnd: { readonly current: boolean };
  /** Stick to the end again (the person just sent). */
  follow: () => void;
  jump: () => void;
  /** Run a load that adds messages above, and keep the ones on screen where they are. */
  keepPlace: (load: () => Promise<void>) => Promise<void>;
}

/**
 * Follow the newest message while the reader is at the end. Scrolled up, the
 * list stays put and "New messages" offers the way back once a message
 * arrives after the reader left the end.
 */
function useConversationScroll(items: ConversationItem[], working: boolean): ConversationScroll {
  const scroller = useRef<HTMLDivElement | null>(null);
  const atEnd = useRef(true);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const lastKey = items[items.length - 1]?.key ?? null;
  const lastKeyRef = useRef(lastKey);
  useEffect(() => {
    lastKeyRef.current = lastKey;
  }, [lastKey]);
  // The newest message when the reader left the end; undefined while at the end.
  const [leftAt, setLeftAt] = useState<string | null | undefined>(undefined);
  const [far, setFar] = useState(false);

  const toEnd = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth && !reduce ? 'smooth' : 'auto',
    });
  }, []);

  // Content that grows (a streamed word, a card's image) keeps the end in view.
  useEffect(() => {
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (atEnd.current) toEnd();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [content, toEnd]);

  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
  }, [lastKey, working, toEnd]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const end = distance < END_SLACK_PX;
    atEnd.current = end;
    setFar(distance > el.clientHeight);
    setLeftAt((prev) => (end ? undefined : prev === undefined ? lastKeyRef.current : prev));
  }, []);

  const follow = useCallback(() => {
    atEnd.current = true;
    setLeftAt(undefined);
    setFar(false);
  }, []);
  const jump = useCallback(() => {
    follow();
    toEnd(true);
  }, [follow, toEnd]);
  const keepPlace = useCallback(async (load: () => Promise<void>) => {
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    await load();
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - before;
    });
  }, []);
  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
  }, []);

  const unseen = leftAt !== undefined && lastKey !== leftAt;
  return {
    scrollRef,
    contentRef: setContent,
    onScroll,
    unseen,
    far,
    atEnd,
    follow,
    jump,
    keepPlace,
  };
}

/**
 * The first message of the Bot that arrived while the reader was away (the
 * tab hidden, or scrolled up from the end). The "New" line sits above it and
 * clears 2 s after it is on screen with the tab visible. Client only: a
 * reload forgets it.
 */
function useUnreadMarker(items: ConversationItem[], loaded: boolean, atEnd: { readonly current: boolean }) {
  const [key, setKey] = useState<string | null>(null);
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    if (known.current === null) {
      known.current = new Set(items.map((item) => item.key));
      return;
    }
    const seen = known.current;
    // Only items after the last known one are new; a page loaded above is history.
    let lastKnown = -1;
    items.forEach((item, index) => {
      if (seen.has(item.key)) lastKnown = index;
    });
    const fresh = items.slice(lastKnown + 1);
    for (const item of items) seen.add(item.key);
    const first = fresh.find((item) => item.kind !== 'person');
    if (!first || (!document.hidden && atEnd.current)) return;
    setKey((prev) => prev ?? first.key);
  }, [items, loaded, atEnd]);

  const [line, setLine] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!key || !line) return;
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      if (visible && !document.hidden) timer = setTimeout(() => setKey(null), UNREAD_CLEAR_MS);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      check();
    });
    observer.observe(line);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [key, line]);
  return { key, lineRef: setLine };
}

/**
 * The keys of messages that arrived while the chat was on screen, so only
 * they animate in. The history the page opened on, and older pages loaded
 * above it, appear at once. A key that entered keeps its class: the
 * animation runs once, on mount.
 */
function useEnteringKeys(items: ConversationItem[], loaded: boolean): ReadonlySet<string> {
  const signature = loaded ? items.map((item) => item.key).join('\n') : null;
  const [state, setState] = useState<{
    signature: string | null;
    known: ReadonlySet<string> | null;
    entering: ReadonlySet<string>;
  }>({
    signature: null,
    known: null,
    entering: new Set(),
  });
  if (signature !== null && signature !== state.signature) {
    if (state.known === null) {
      setState({
        signature,
        known: new Set(items.map((item) => item.key)),
        entering: state.entering,
      });
    } else {
      const known = new Set(state.known);
      const entering = new Set(state.entering);
      let lastKnown = -1;
      items.forEach((item, index) => {
        if (known.has(item.key)) lastKnown = index;
      });
      items.forEach((item, index) => {
        if (known.has(item.key)) return;
        if (index > lastKnown) entering.add(item.key);
        known.add(item.key);
      });
      setState({ signature, known, entering });
    }
  }
  return state.entering;
}
