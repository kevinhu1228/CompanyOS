'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../core/http/api-client';
import {
  addBotChannel,
  addBotMember,
  archiveBot,
  createBot,
  getBot,
  listBotChannels,
  listBotInbox,
  listBotMembers,
  listBotRuns,
  listBots,
  openBotChat,
  removeBotChannel,
  removeBotMember,
  resolveBotInboxItem,
  unarchiveBot,
  updateBot,
  type Bot,
  type BotCreateInput,
  type BotInboxStatus,
  type BotMemberPrincipalType,
  type BotUpdateInput,
} from '../core/rest/projects-client';
import { addWorkspaceMemoryNote } from '../core/rest/projects-client/memory';
import { contract } from './query-contracts';
import { qk } from './query-keys';

// Every hook takes `null` ids while the project's `kortix_bot` flag is off: nothing loads.
type Id = string | null | undefined;
type ReadOptions = { enabled?: boolean };

const inventory = contract('inventory');
const on = (options: ReadOptions | undefined, ...ids: Id[]) => options?.enabled !== false && ids.every((id) => !!id);
/** A missing or forbidden Bot does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

// These writes send `showErrors: false`: the caller shows the refusal (`bot_forbidden`, `bot_invalid`).
// A hook-level `onError` keeps the QueryClient's default mutation `onError` from adding a generic toast.
const callerShowsError = () => {};

/** The Bots the caller can use (`GET /projects/:id/bots`). `archived: true` adds the archived ones the caller can configure. */
export function useBots(projectId: Id, options?: ReadOptions & { archived?: boolean }) {
  const archived = options?.archived === true;
  return useQuery({
    queryKey: qk.project.botList(projectId ?? '', archived),
    queryFn: () => listBots(projectId as string, { archived }),
    enabled: on(options, projectId),
    ...inventory,
  });
}

/** One Bot. The error is an `ApiError`: 404 `bot_not_found`, 403 `bot_forbidden`; neither is retried. */
export function useBot(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.bot(projectId ?? '', botId ?? ''),
    queryFn: () => getBot(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
  });
}

/**
 * The Bot's one chat, shared by everyone who uses it: `POST …/bots/:botId/chat`
 * on mount, which gets or creates it. Pass `data.session_id` to `useSession`. Each new
 * mount asks again, so a session the API replaced (`generation` + 1) is
 * picked up; a window refocus does not, so an open thread never switches
 * sessions under the reader.
 */
export function useBotChat(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChat(projectId ?? '', botId ?? ''),
    queryFn: () => openBotChat(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: retryUnlessRefused,
  });
}

/** One Bot's runs: the caller's own and channel runs, or all of them for a person who can configure it. */
export function useBotRuns(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botRuns(projectId ?? '', botId ?? ''),
    queryFn: () => listBotRuns(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    // While a task the Bot started runs (a run other than the chat), the list
    // re-reads every 5 s, so its status and time move on screen; otherwise the
    // inventory contract's error self-heal applies.
    refetchInterval: (query) =>
      (query.state.data ?? []).some((run) => run.trigger !== 'chat' && run.status === 'running')
        ? BOT_RUNS_LIVE_MS
        : (inventory.refetchInterval as (q: typeof query) => number | false)(query),
  });
}

/** How often a Bot's runs re-read while one of its tasks runs (`useBotRuns`). */
const BOT_RUNS_LIVE_MS = 5_000;

/** One Bot's inbox items the caller can see; `status` keeps only `open` or `resolved` ones. */
export function useBotInbox(projectId: Id, botId: Id, options?: ReadOptions & { status?: BotInboxStatus }) {
  const status = options?.status;
  return useQuery({
    queryKey: qk.project.botInbox(projectId ?? '', botId ?? '', status),
    queryFn: () => listBotInbox(projectId as string, botId as string, status ? { status } : undefined),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/** The Channels one Bot is a member of. */
export function useBotChannels(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChannels(projectId ?? '', botId ?? ''),
    queryFn: () => listBotChannels(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/**
 * After a Bot write: the Bot the server returned into its entry, then the
 * lists (and the Bot) read again. `refetchChat`: the chat too, for a write
 * that changes who is in it (`visibility` → `member_count`) or whether it
 * opens (archive, unarchive).
 */
function useBotWritten(projectId: string) {
  const queryClient = useQueryClient();
  return (bot: Bot, refetchBot: boolean, refetchChat = false) => {
    queryClient.setQueryData(qk.project.bot(projectId, bot.bot_id), bot);
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) }),
      ...(refetchBot ? [queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, bot.bot_id) })] : []),
      ...(refetchChat ? [queryClient.invalidateQueries({ queryKey: qk.project.botChat(projectId, bot.bot_id) })] : []),
    ]);
  };
}

/** Create a Bot; the caller owns it. Resolves the new Bot. */
export function useCreateBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (input: BotCreateInput) => createBot(projectId, input),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, false),
  });
}

/** Change a Bot: `{ botId, input }`. `visibility` needs `access.share`; a change to it also refreshes the chat (`member_count`). */
export function useUpdateBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (args: { botId: string; input: BotUpdateInput }) => updateBot(projectId, args.botId, args.input),
    onError: callerShowsError,
    onSuccess: (bot: Bot, args: { botId: string; input: BotUpdateInput }) => written(bot, true, args.input.visibility !== undefined),
  });
}

/** Archive a Bot by id. */
export function useArchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => archiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true, true),
  });
}

/** Unarchive a Bot by id. */
export function useUnarchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => unarchiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true, true),
  });
}

/**
 * Answer one inbox item: `{ itemId, answer? }`. The answer goes to the session
 * that raised it. Refreshes the inbox, the Bot (status, open count) and the lists.
 */
export function useResolveBotInboxItem(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { itemId: string; answer?: string }) =>
      resolveBotInboxItem(projectId, botId, args.itemId, args.answer === undefined ? {} : { answer: args.answer }),
    onError: callerShowsError,
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.project.botInbox(projectId, botId) }),
        queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, botId) }),
        queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) }),
      ]),
  });
}

/**
 * "Remember this" for a Bot: append one sentence to the Bot's memory.
 * `scope: 'bot'` writes the Bot-wide memory (needs `access.configure`, else
 * an `ApiError` 403 `forbidden`); `scope: 'mine'` writes the caller's private
 * memory with the Bot. Pass the `Bot` (its `memory_layer_keys`); with none,
 * the mutation rejects and sends nothing. Refreshes every memory read.
 */
export function useAddBotMemoryNote(projectId: string, bot: Pick<Bot, 'memory_layer_keys'> | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { scope: 'bot' | 'mine'; text: string; source_session_id?: string }) => {
      const key = bot?.memory_layer_keys?.[input.scope];
      if (!key) return Promise.reject(new Error('This Bot has no memory to write.'));
      const { scope: _scope, ...note } = input;
      return addWorkspaceMemoryNote(projectId, key, note);
    },
    onError: callerShowsError,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.memory(projectId) }),
  });
}

/** Add the Bot to a Channel by space id. The caller must be a member of the Channel. */
export function useAddBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => addBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.botChannels(projectId, botId) }),
  });
}

/** Remove the Bot from a Channel by space id. */
export function useRemoveBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => removeBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.botChannels(projectId, botId) }),
  });
}

/** The people and groups one Bot is shared with (`access.use` or `access.share`). */
export function useBotMembers(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botMembers(projectId ?? '', botId ?? ''),
    queryFn: () => listBotMembers(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
  });
}

/** After a member write: the Bot (its `access`), its members and its chat (`member_count`) read again. */
function useBotMembersWritten(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, botId) }),
      queryClient.invalidateQueries({ queryKey: qk.project.botMembers(projectId, botId) }),
      queryClient.invalidateQueries({ queryKey: qk.project.botChat(projectId, botId) }),
    ]);
}

/**
 * Share the Bot with a person or a group: `{ principalType, principalId }`.
 * Needs `access.share`. The caller shows the refusal (400 `bot_invalid`, 403 `bot_forbidden`).
 */
export function useAddBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      addBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}

/** Stop sharing the Bot with a person or a group: `{ principalType, principalId }`. A person may remove themselves. */
export function useRemoveBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      removeBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}
