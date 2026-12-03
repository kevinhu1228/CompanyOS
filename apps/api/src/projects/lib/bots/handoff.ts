/**
 * The handoff of a Bot chat (flag `kortix_bot`, D3/D8). When `ensureBotChat`
 * replaces the chat's session (generation + 1), the new session must go on
 * with the same conversation. Two steps:
 *
 * 1. `enqueueBotHandoffBrief`, awaited before the chat is handed out: one
 *    hidden brief into the new session, built from the previous summary page,
 *    the last messages, the open inbox items and the running work, inside
 *    `BOT_HANDOFF_OPEN` … `BOT_HANDOFF_CLOSE`. A durable queue row, queued
 *    before any prompt a person sends to the new session. No model call.
 * 2. `refreshBotConversationSummary`, in the background: one model call
 *    rewrites the running summary in the Bot's shared memory
 *    (`/Bots/<id>/Memory/conversation-summary.md`).
 * 3. `stopReplacedBotChatSession`, in the background: the replaced session's
 *    sandbox stops (the normal stop), unless it holds a live turn.
 *
 * The brief goes out `noReply`: it joins the transcript, the Bot does not
 * answer it, and the sender stamp skips it (`stampBotChatSender`).
 *
 * Cost bound: one model call per handoff, on a one-call gateway key of the
 * project's account minted for the Bot owner and deleted after it (the
 * precedent is `space-memory-update/service.ts`). A failed call leaves the
 * summary as it was. The previous session is read as one log page (200
 * messages, under the page byte budget): in a long first session, older
 * messages are never summarized; the summary input is capped at
 * `summaryInputChars` anyway.
 */
import { botMemoryLayerKey } from '@kortix/api-contract';
import type { SessionLogPage } from '@kortix/api-contract/session-log';
import { botInboxItems, botRuns, projectSessions, sessionLifecycleCommands, type bots } from '@kortix/db';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN, isBotHandoff, parseBotSender } from '@kortix/shared';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { findProjectDrive } from '../../../drives/service';
import { logger } from '../../../lib/logger';
import { createGatewayKey, deleteGatewayKey, INTERNAL_BOT_HANDOFF_KEY_NAME } from '../../../llm-gateway/gateway-keys';
import { splitFrontMatter } from '../../../memory/front-matter';
import { volumeOps, writeAgentPage } from '../../../memory/files';
import type { Layer } from '../../../memory/layers';
import { db } from '../../../shared/db';
import { errorMessage } from '../../../shared/error-message';
import { drainSessionLifecycleQueue, enqueueContinueSessionCommand, stopSession } from '../../session-lifecycle';
import { sessionHoldsLiveTurn } from '../../session-lifecycle/inbox-admission';
import { readSessionLogPage } from '../../session-log-read';
import { resolveInternalModel, standaloneGatewayUrl } from '../../session-title-generate';
import type { ProjectRow } from '../serializers';
import { BOT_SESSION_SOURCE, botMemoryFolder } from './keys';
import type { BotChatState } from './rotation';

type BotRow = typeof bots.$inferSelect;
export type HandoffLogMessage = SessionLogPage['messages'][number];

/** The idempotency key of the brief into `toSessionId`: one brief per chat session, however often it is queued. */
export function botHandoffKey(toSessionId: string): string {
  return `bot-handoff:${toSessionId}`;
}

/**
 * The key on the chat session's `metadata` that records its brief was queued
 * once. The queue row (`bot-handoff:<sid>`) does not prove it: a person can
 * remove a queued brief, and a stop cancels a forwarded one; both delete the row.
 */
export const BOT_HANDOFF_QUEUED_KEY = 'bot_handoff_queued_at';

/** Record that the brief into `sessionId` was queued (one atomic JSON merge, other metadata kept). */
export async function markBotHandoffQueued(sessionId: string): Promise<void> {
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${BOT_HANDOFF_QUEUED_KEY}::text, now())` })
    .where(eq(projectSessions.sessionId, sessionId));
}

/**
 * Whether a brief into `sessionId` was ever queued: its queue row exists in
 * any state, or the session records the queue (`BOT_HANDOFF_QUEUED_KEY`) after
 * the row was removed or cancelled.
 */
export async function botHandoffEverQueued(sessionId: string): Promise<boolean> {
  const [[row], [session]] = await Promise.all([
    db
      .select({ commandId: sessionLifecycleCommands.commandId })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.idempotencyKey, botHandoffKey(sessionId)))
      .limit(1),
    db
      .select({ queued: sql<boolean>`(${projectSessions.metadata} ? ${BOT_HANDOFF_QUEUED_KEY})` })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, sessionId))
      .limit(1),
  ]);
  return !!row || session?.queued === true;
}

export const HANDOFF_LIMITS = { tailMessages: 30, tailChars: 12_000, summaryInputChars: 48_000, summaryMaxTokens: 1_200, timeoutMs: 45_000 } as const;

/** Messages of the previous session read for one handoff: the newest page of the log. */
const LOG_PAGE_MESSAGES = 200;
/** The summary page in the Bot's shared memory folder. */
export const BOT_SUMMARY_PAGE = 'conversation-summary.md';
const SUMMARY_TITLE = 'Conversation summary';
/** The name in the page's `updated_by: <name> (agent)`. */
const AGENT_NAME = 'kortix';
/** An inbox item or run title in the brief, at most. */
const TITLE_CHARS = 200;
/** Items listed per brief section, at most. */
const LIST_MAX = 20;

const SUMMARY_SYSTEM_PROMPT = `You keep the running summary of one long chat between a team and their Bot.
Rewrite the summary so it holds: who the people are and what each wants,
decisions made, facts the Bot learned, open tasks and promises the Bot made.
Plain text, at most 300 words. Never invent facts. Never copy secrets.`;

function messageText(message: HandoffLogMessage): string {
  return message.blocks
    .filter((b): b is Extract<HandoffLogMessage['blocks'][number], { type: 'text' }> => b.type === 'text' && !b.synthetic && !!b.text)
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** One `show` input's files as `[shared file: title — path]` lines: a single file or a carousel's items. */
function showLines(input: unknown): string[] {
  const record = (input ?? {}) as Record<string, unknown>;
  const one = (item: Record<string, unknown>) => {
    const where = String(item.path || item.url || '').trim();
    if (!where) return null;
    const title = String(item.title || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS);
    return `[shared file: ${title ? `${title} — ` : ''}${where}]`;
  };
  let items: unknown = record.items;
  if (typeof items === 'string' && items.trim().startsWith('[')) {
    try {
      items = JSON.parse(items);
    } catch {
      items = null;
    }
  }
  const list = Array.isArray(items) && items.length > 0 ? (items as Record<string, unknown>[]) : [record];
  return list.map(one).filter((line): line is string => line !== null);
}

/**
 * The files an assistant message showed (`show` tool calls): the person saw them
 * as cards, and a title such as a brand name is often said nowhere else.
 */
function shownFiles(message: HandoffLogMessage): string[] {
  return message.blocks.flatMap((block) =>
    block.type === 'tool_call' && block.name === 'show' && block.status !== 'error' ? showLines(block.input) : [],
  );
}

/**
 * Every finished conversation line, oldest first, as `Name: text`: user and
 * assistant `turn` messages, none hidden, none from an automation, a
 * notification or a sub-agent, and no earlier handoff brief. A user line
 * carries its sender stamp's name (`Someone` without one); the assistant is `Bot`.
 */
function conversationLines(messages: readonly HandoffLogMessage[]): string[] {
  const lines: string[] = [];
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    if (message.status === 'streaming') continue;
    if (message.kind !== 'turn' || (message.role !== 'user' && message.role !== 'assistant')) continue;
    if (message.hidden_reason) continue;
    if (message.origin === 'automation' || message.origin === 'notification' || message.origin === 'subagent') continue;
    const text = messageText(message);
    if (message.role === 'assistant') {
      const said = [text, ...shownFiles(message)].filter(Boolean).join('\n');
      if (said) lines.push(`Bot: ${said}`);
      continue;
    }
    if (!text || isBotHandoff(text)) continue;
    const { sender, body } = parseBotSender(text);
    const trimmed = body.trim();
    if (trimmed) lines.push(`${sender?.name || 'Someone'}: ${trimmed}`);
  }
  return lines;
}

/**
 * The last messages of a chat: the newest `tailMessages` conversation lines,
 * whole oldest lines dropped until the text is at most `tailChars`. Pure.
 */
export function handoffTail(messages: HandoffLogMessage[]): string {
  // A session that began with a brief carries the chat before it in that brief's last
  // messages: they go first, so two moves in a row keep the earlier lines.
  const brief = [...messages].sort((a, b) => a.seq - b.seq).map(messageText).find((text) => isBotHandoff(text));
  const carried = brief ? (briefLastMessages(brief)?.split('\n\n') ?? []) : [];
  const lines = [...carried, ...conversationLines(messages)].slice(-HANDOFF_LIMITS.tailMessages);
  const separator = 2;
  let total = lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1) * separator;
  while (lines.length > 0 && total > HANDOFF_LIMITS.tailChars) {
    total -= lines.shift()!.length + (lines.length > 0 ? separator : 0);
  }
  return lines.join('\n\n');
}

const REASON_TEXT: Record<BotChatState, string> = {
  // A repaired handoff (`ensureBotChat` found the brief missing): the cause is not recorded.
  continues: 'This chat moved to a new session.',
  gone: 'The previous session of this chat is gone.',
  failed: 'The previous session of this chat failed.',
  stale_prompt: 'Your instructions changed, so this chat continues in a new session.',
  too_large: 'The previous session grew too long, so this chat continues in a new session.',
};

function titleList(items: ReadonlyArray<{ title: string }>): string {
  return items
    .slice(0, LIST_MAX)
    .map((item) => `- ${item.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS)}`)
    .join('\n');
}

/**
 * The hidden brief a new session of the chat starts from. Sections in this
 * order, each omitted when empty: `Summary so far`, `Last messages`,
 * `Waiting on people`, `Work in progress`. Pure.
 */
export function handoffBrief(input: {
  summary: string | null;
  tail: string;
  openInbox: { title: string }[];
  runningWork: { title: string }[];
  reason: BotChatState;
}): string {
  const sections = [
    `This chat with the team continues from an earlier session. ${REASON_TEXT[input.reason]} Read this, then answer the next message as the same Bot. Do not reply to this note.`,
  ];
  const summary = input.summary?.trim();
  if (summary) sections.push(`## Summary so far\n${summary}`);
  const tail = input.tail.trim();
  if (tail) sections.push(`## Last messages\n${tail}`);
  if (input.openInbox.length > 0) sections.push(`## Waiting on people\n${titleList(input.openInbox)}`);
  if (input.runningWork.length > 0) sections.push(`## Work in progress\n${titleList(input.runningWork)}`);
  return `${BOT_HANDOFF_OPEN}\n${sections.join('\n\n')}\n${BOT_HANDOFF_CLOSE}`;
}

type ChatMessage = { role: 'system' | 'user'; content: string };

/** Injected in tests; shaped like `SpaceMemoryDeps`. */
export interface BotSummaryDeps {
  complete?: (model: string, authorization: string, messages: ChatMessage[]) => Promise<{ content: string | null; transient: boolean }>;
  resolveModel?: typeof resolveInternalModel;
  mintKey?: (accountId: string, projectId: string, userId: string) => Promise<{ secret: string; keyId: string }>;
  revokeKey?: (projectId: string, keyId: string) => Promise<void>;
}

async function completeViaGateway(model: string, authorization: string, messages: ChatMessage[]): Promise<{ content: string | null; transient: boolean }> {
  const url = standaloneGatewayUrl();
  if (!url) return { content: null, transient: false };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, max_tokens: HANDOFF_LIMITS.summaryMaxTokens, messages }),
      signal: AbortSignal.timeout(HANDOFF_LIMITS.timeoutMs),
    });
    if (!res.ok) {
      logger.warn('[bots] handoff summary: gateway returned non-200', { upstream_status: res.status, model });
      return { content: null, transient: res.status === 408 || res.status === 429 || res.status >= 500 };
    }
    const data = (await res.json().catch(() => null)) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
    const content = data?.choices?.[0]?.message?.content;
    return { content: typeof content === 'string' ? content : null, transient: false };
  } catch (error) {
    logger.warn('[bots] handoff summary: model call failed', { model, error: errorMessage(error) });
    return { content: null, transient: true };
  }
}

/** The text sent to the model: the previous summary, then the conversation cut from the front to `summaryInputChars`. Pure. */
export function summaryInput(previousSummary: string | null, conversation: string): ChatMessage[] {
  const max = HANDOFF_LIMITS.summaryInputChars;
  const text = conversation.length > max ? `…${conversation.slice(conversation.length - (max - 1))}` : conversation;
  return [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `Current summary:\n${previousSummary?.trim() || '(none yet)'}\n\nConversation since then:\n${text || '(nothing new)'}`,
    },
  ];
}

/**
 * The new running summary, or null on any failure (no model, a gateway
 * error, an empty reply). Exactly one gateway call, on a one-call key of the
 * project's account for `userId`, deleted after it.
 */
export async function summarizeBotConversation(
  input: { projectId: string; accountId: string; userId: string; previousSummary: string | null; conversation: string },
  deps: BotSummaryDeps = {},
): Promise<string | null> {
  try {
    const model = await (deps.resolveModel ?? resolveInternalModel)({ userId: input.userId, accountId: input.accountId, projectId: input.projectId });
    if (!model) return null;
    const mint =
      deps.mintKey ??
      (async (accountId: string, projectId: string, userId: string) => {
        const key = await createGatewayKey({ accountId, projectId, name: INTERNAL_BOT_HANDOFF_KEY_NAME, createdBy: userId });
        return { secret: key.secret_key, keyId: key.key_id };
      });
    const revoke = deps.revokeKey ?? ((projectId: string, keyId: string) => deleteGatewayKey(projectId, keyId).then(() => {}));
    const key = await mint(input.accountId, input.projectId, input.userId);
    try {
      const reply = await (deps.complete ?? completeViaGateway)(model, `Bearer ${key.secret}`, summaryInput(input.previousSummary, input.conversation));
      return reply.content?.trim() || null;
    } finally {
      await revoke(input.projectId, key.keyId).catch(() => {});
    }
  } catch (error) {
    logger.warn('[bots] handoff summary failed', { project_id: input.projectId, error: errorMessage(error) });
    return null;
  }
}

export interface BotHandoffInput {
  project: ProjectRow;
  bot: BotRow;
  fromSessionId: string;
  toSessionId: string;
  reason: BotChatState;
}

/** The summary page as read: its body (no front matter, no heading) and its mtime, the write's snapshot. */
export interface BotSummaryPage {
  body: string;
  mtime: number;
}

/** Injected in tests: every read and write of one handoff. */
export interface BotHandoffDeps extends BotSummaryDeps {
  readLog?: (sessionId: string) => Promise<HandoffLogMessage[]>;
  readSummary?: (input: BotHandoffInput) => Promise<BotSummaryPage | null>;
  writeSummary?: (input: BotHandoffInput, body: string, previous: BotSummaryPage | null) => Promise<void>;
  openInbox?: (input: BotHandoffInput) => Promise<{ title: string }[]>;
  runningWork?: (input: BotHandoffInput) => Promise<{ title: string }[]>;
  enqueue?: (input: { sessionId: string; text: string; noReply: true; idempotencyKey: string }) => Promise<void>;
  /** The replaced session holds a live turn (`sessionHoldsLiveTurn`). */
  holdsLiveTurn?: (sessionId: string) => Promise<boolean>;
  /** The normal session stop (`stopSession`, the `POST /sessions/:id/stop` path). */
  stopSession?: (input: { projectId: string; accountId: string; sessionId: string; userId: string; stoppedBy: null }) => Promise<{ status: number }>;
}

async function readLogMessages(sessionId: string): Promise<HandoffLogMessage[]> {
  const page = await readSessionLogPage({ sessionId, threadId: null, beforeSeq: null, limit: LOG_PAGE_MESSAGES });
  return page && page !== 'unknown_thread' ? page.messages : [];
}

/** The Bot's shared memory folder as a writable layer (the shape `spaceLayer` builds for a Space), or null without a Drive. */
async function botSharedLayer(project: ProjectRow, bot: BotRow): Promise<Layer | null> {
  if (!volumeOps().available()) return null;
  const drive = await findProjectDrive(project.projectId);
  if (!drive) return null;
  return {
    key: botMemoryLayerKey(bot.botId, 'bot'),
    scope: 'channel',
    spaceId: null,
    name: bot.name,
    projectId: project.projectId,
    drive,
    root: botMemoryFolder(bot.botId),
    agentFolder: null,
    skip: [],
    readOnly: false,
    canWrite: true,
    isDefault: false,
  };
}

async function readSummaryPage(input: BotHandoffInput): Promise<BotSummaryPage | null> {
  const layer = await botSharedLayer(input.project, input.bot);
  if (!layer) return null;
  const path = `${layer.root}/${BOT_SUMMARY_PAGE}`;
  const [read, stat] = await Promise.all([volumeOps().read(layer.drive, path), volumeOps().stat(layer.drive, path)]);
  if (!read || !stat) return null;
  const body = splitFrontMatter(read.text).content.replace(/^\s*#[^\n]*\n/, '').trim();
  return { body, mtime: Number(stat.mtime) };
}

async function writeSummaryPage(input: BotHandoffInput, body: string, previous: BotSummaryPage | null): Promise<void> {
  const layer = await botSharedLayer(input.project, input.bot);
  if (!layer) return;
  const result = await writeAgentPage(
    layer,
    BOT_SUMMARY_PAGE,
    { title: SUMMARY_TITLE, body, agent: AGENT_NAME, sessions: [{ sessionId: input.fromSessionId, label: `Chat with ${input.bot.name}` }] },
    previous ? { mtime: previous.mtime } : null,
  );
  // A person's edit since the read wins; the next handoff reads it.
  if (result === 'conflict') logger.info('[bots] handoff summary page changed since it was read; kept as it is', { bot_id: input.bot.botId });
}

/** Open inbox items every chat member sees (`for_user_id` null): a person's own item never reaches the shared chat. */
async function loadOpenInbox(input: BotHandoffInput): Promise<{ title: string }[]> {
  return db
    .select({ title: botInboxItems.title })
    .from(botInboxItems)
    .where(and(eq(botInboxItems.botId, input.bot.botId), eq(botInboxItems.status, 'open'), isNull(botInboxItems.forUserId)))
    .orderBy(asc(botInboxItems.createdAt))
    .limit(LIST_MAX);
}

/** Running non-chat runs of the Bot (children, channel and schedule runs). */
async function loadRunningWork(input: BotHandoffInput): Promise<{ title: string }[]> {
  const rows = await db
    .select({ title: botRuns.title })
    .from(botRuns)
    .where(and(eq(botRuns.botId, input.bot.botId), eq(botRuns.status, 'running'), ne(botRuns.trigger, 'chat')))
    .orderBy(asc(botRuns.createdAt))
    .limit(LIST_MAX);
  return rows.map((row) => ({ title: row.title || 'Untitled run' }));
}

/** The `Last messages` section of an earlier brief, or null. Pure. */
function briefLastMessages(text: string): string | null {
  const start = text.indexOf('## Last messages\n');
  if (start < 0) return null;
  const rest = text.slice(start + '## Last messages\n'.length);
  const end = rest.search(/\n## |\n<\/kortix_handoff>/);
  return (end < 0 ? rest : rest.slice(0, end)).trim() || null;
}

/**
 * The text the summary reads: the whole conversation of the previous session,
 * its last messages included, so the page holds the chat up to now. With no
 * summary page yet, an earlier brief's `Last messages` go first: a summary
 * that failed on the rotation before would otherwise lose them. Pure.
 */
export function summaryConversation(messages: readonly HandoffLogMessage[], hasPreviousSummary: boolean): string {
  const lines = conversationLines(messages);
  if (!hasPreviousSummary) {
    const brief = [...messages]
      .sort((a, b) => a.seq - b.seq)
      .map(messageText)
      .find((text) => isBotHandoff(text));
    const carried = brief ? briefLastMessages(brief) : null;
    if (carried && lines.length > 0) lines.unshift(carried);
  }
  return lines.join('\n\n');
}

/** What the brief was built from: the summary rewrite reads the same log and page. */
export interface BotHandoffRead {
  messages: HandoffLogMessage[];
  previous: BotSummaryPage | null;
}

function warn(input: BotHandoffInput, what: string) {
  return (error: unknown) => {
    logger.warn(`[bots] handoff: ${what}`, { bot_id: input.bot.botId, to: input.toSessionId, error: errorMessage(error) });
  };
}

/**
 * Step one, on the request path (`ensureBotChat` awaits it): read the previous
 * log, the summary page, the open inbox and the running work, and enqueue the
 * brief into `toSessionId` (`noReply`, key `bot-handoff:<toSessionId>`) before
 * the chat is handed out. The row is durable: a person's first prompt is
 * queued after it, and a restart still delivers it. No model call. Never
 * throws: a failure is logged `[bots] handoff …`.
 */
export async function enqueueBotHandoffBrief(input: BotHandoffInput, deps: BotHandoffDeps = {}): Promise<BotHandoffRead> {
  const read: BotHandoffRead = { messages: [], previous: null };
  try {
    const [messages, previous, openInbox, runningWork] = await Promise.all([
      (deps.readLog ?? readLogMessages)(input.fromSessionId).catch((error: unknown) => {
        warn(input, 'log not read')(error);
        return [] as HandoffLogMessage[];
      }),
      (deps.readSummary ?? readSummaryPage)(input).catch((error: unknown) => {
        warn(input, 'summary page not read')(error);
        return null;
      }),
      (deps.openInbox ?? loadOpenInbox)(input).catch((error: unknown) => {
        warn(input, 'inbox not read')(error);
        return [];
      }),
      (deps.runningWork ?? loadRunningWork)(input).catch((error: unknown) => {
        warn(input, 'running work not read')(error);
        return [];
      }),
    ]);
    read.messages = messages;
    read.previous = previous;
    const tail = handoffTail(messages);
    const text = handoffBrief({ summary: previous?.body || null, tail, openInbox, runningWork, reason: input.reason });
    const key = botHandoffKey(input.toSessionId);
    const enqueue =
      deps.enqueue ??
      (async (row: { sessionId: string; text: string; noReply: true; idempotencyKey: string }) => {
        await enqueueContinueSessionCommand({
          source: BOT_SESSION_SOURCE,
          projectId: input.project.projectId,
          accountId: input.project.accountId,
          actorUserId: input.bot.ownerUserId,
          ...row,
        });
        // After the row exists: a brief removed later is never queued again (`botHandoffEverQueued`).
        await markBotHandoffQueued(row.sessionId);
        drainSessionLifecycleQueue({ idempotencyKey: row.idempotencyKey, burst: false }).catch(() => {});
      });
    await enqueue({ sessionId: input.toSessionId, text, noReply: true, idempotencyKey: key });
    logger.info('[bots] handoff queued', { bot_id: input.bot.botId, from: input.fromSessionId, to: input.toSessionId, reason: input.reason, summary: !!previous?.body, tail_chars: tail.length });
  } catch (error) {
    warn(input, 'brief not queued')(error);
  }
  return read;
}

/**
 * Step two, in the background: one model call rewrites
 * `conversation-summary.md` from the previous page and the previous
 * session's conversation. The new session reads the page from the Bot's
 * shared memory folder; the brief is already queued. Never throws.
 */
export async function refreshBotConversationSummary(input: BotHandoffInput, read: BotHandoffRead, deps: BotSummaryDeps & Pick<BotHandoffDeps, 'writeSummary'> = {}): Promise<void> {
  try {
    const conversation = summaryConversation(read.messages, !!read.previous);
    if (!conversation) return;
    const fresh = await summarizeBotConversation(
      { projectId: input.project.projectId, accountId: input.project.accountId, userId: input.bot.ownerUserId, previousSummary: read.previous?.body ?? null, conversation },
      deps,
    );
    if (!fresh) return;
    await (deps.writeSummary ?? writeSummaryPage)(input, fresh, read.previous);
    logger.info('[bots] handoff summary written', { bot_id: input.bot.botId, from: input.fromSessionId });
  } catch (error) {
    warn(input, 'summary page not written')(error);
  }
}

/** What became of the replaced session's sandbox. */
export type ReplacedChatStop = 'stopped' | 'busy' | 'skipped' | 'failed';

/**
 * Step three, in the background: stop the replaced session's sandbox, so a
 * rotation does not leave a box running at cost. The normal stop
 * (`stopSession`): disk kept, the session not deleted, its log still
 * readable. Members cannot prompt or start it again (only the current
 * session takes their messages, chat-agent.ts). The brief no longer
 * needs the box: it read the log before this step. Skipped for a session
 * that is `gone`. A session that holds a live turn keeps running (its reply
 * finishes), as does one whose turn state
 * cannot be read; the idle reaper stops it later. The stop runs as the Bot
 * owner, who created every chat session. Never throws.
 */
export async function stopReplacedBotChatSession(input: BotHandoffInput, deps: BotHandoffDeps = {}): Promise<ReplacedChatStop> {
  if (input.reason === 'gone') return 'skipped';
  const busy = await (deps.holdsLiveTurn ?? sessionHoldsLiveTurn)(input.fromSessionId).catch((error: unknown) => {
    warn(input, 'replaced session turn state not read')(error);
    return true;
  });
  if (busy) return 'busy';
  try {
    const result = await (deps.stopSession ?? stopSession)({
      projectId: input.project.projectId,
      accountId: input.project.accountId,
      sessionId: input.fromSessionId,
      userId: input.bot.ownerUserId,
      stoppedBy: null,
    });
    logger.info('[bots] replaced chat session stopped', { bot_id: input.bot.botId, from: input.fromSessionId, status: result.status });
    return result.status < 300 ? 'stopped' : 'failed';
  } catch (error) {
    warn(input, 'replaced session not stopped')(error);
    return 'failed';
  }
}

/**
 * Carry the chat into its new session: the brief is queued when the returned
 * promise settles; `summary` settles when the summary page is rewritten (or
 * the rewrite failed); `stop` settles when the replaced session's sandbox is
 * stopped or kept (`stopReplacedBotChatSession`). Never throws.
 */
export async function startBotHandoff(
  input: BotHandoffInput,
  deps: BotHandoffDeps = {},
): Promise<{ summary: Promise<void>; stop: Promise<ReplacedChatStop> }> {
  const read = await enqueueBotHandoffBrief(input, deps);
  return { summary: refreshBotConversationSummary(input, read, deps), stop: stopReplacedBotChatSession(input, deps) };
}
