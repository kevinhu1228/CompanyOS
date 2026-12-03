import * as P from '../rest/projects-client';

import type { DropFirst } from './binding-types';
export function bindProjectOperationsReview(projectId: string) {
  return {
    sessions: {
      /** One page of sessions as a bare array. See `listPage` for `next_cursor`. */
      list: (options?: Parameters<typeof P.listWorkspaceSessions>[1]) =>
        P.listWorkspaceSessions(projectId, options),
      /** One keyset page plus its continuation token. The list is bounded —
       *  walk it with `next_cursor`, and use `get(sessionId)` to resolve one
       *  session rather than paging in search of it. */
      listPage: (options?: Parameters<typeof P.listWorkspaceSessionsPage>[1]) =>
        P.listWorkspaceSessionsPage(projectId, options),
      create: (input?: Parameters<typeof P.createWorkspaceSession>[1]) =>
        P.createWorkspaceSession(projectId, input),
      /** @deprecated Warm sessions were removed; always rejects with `ENDPOINT_RETIRED`. Use `create()`. Removed in the next major. */
      ensureWarm: () => P.ensureWarmProjectSession(projectId),
      /** @deprecated Warm sessions were removed; always rejects with `ENDPOINT_RETIRED`. Use `create()`. Removed in the next major. */
      claimWarm: (input: Parameters<typeof P.claimWarmProjectSession>[1]) =>
        P.claimWarmProjectSession(projectId, input),
    },

    /** The agents the caller can message (`channels` flag). An agent's chat is `spaces.dm(name)`. */
    agentDirectory: {
      list: () => P.listWorkspaceAgentDirectory(projectId),
      /** `setPaused(name, paused)`: a paused agent gets messages but no automatic run. */
      setPaused: (name: string, paused: boolean) => P.setWorkspaceAgentPaused(projectId, name, paused),
    },

    /** Channels and the caller's DMs (`chat` flag). A session joins one with `sessions.create({ space_id })`. */
    spaces: {
      list: () => P.listWorkspaceSpaces(projectId),
      create: (input: Parameters<typeof P.createWorkspaceSpace>[1]) => P.createWorkspaceSpace(projectId, input),
      update: (...a: DropFirst<Parameters<typeof P.updateWorkspaceSpace>>) => P.updateWorkspaceSpace(projectId, ...a),
      /** `setTabs(spaceId, tabs)`: replace the space's tabs after Chat, in order. */
      setTabs: (...a: DropFirst<Parameters<typeof P.setWorkspaceSpaceTabs>>) => P.setWorkspaceSpaceTabs(projectId, ...a),
      /** The caller's DM with an agent, created on the first call. */
      dm: (agentName: string) => P.getOrCreateWorkspaceDm(projectId, agentName),
      /** A space's watcher settings (`spaces_proactive`): `proactive.get(spaceId)`, `proactive.set(spaceId, input)`. */
      proactive: {
        get: (spaceId: string) => P.getWorkspaceSpaceProactive(projectId, spaceId),
        set: (...a: DropFirst<Parameters<typeof P.setWorkspaceSpaceProactive>>) => P.setWorkspaceSpaceProactive(projectId, ...a),
      },
      /** The channel's Apps: deployed from one of its threads, only those the caller may open. */
      apps: (spaceId: string) => P.listWorkspaceSpaceApps(projectId, spaceId),
      /** A channel's links: added ("Add link", pinned) or shared in its threads. Agents read the pinned ones. Only the creator or a project manager may remove one. */
      links: {
        list: (spaceId: string) => P.listWorkspaceSpaceLinks(projectId, spaceId),
        add: (...a: DropFirst<Parameters<typeof P.addWorkspaceSpaceLink>>) => P.addWorkspaceSpaceLink(projectId, ...a),
        /** `pin(spaceId, linkId, pinned)`: the link; unpinning never removes it (null only from an older server). */
        pin: (...a: DropFirst<Parameters<typeof P.pinWorkspaceSpaceLink>>) => P.pinWorkspaceSpaceLink(projectId, ...a),
        remove: (...a: DropFirst<Parameters<typeof P.removeWorkspaceSpaceLink>>) => P.removeWorkspaceSpaceLink(projectId, ...a),
      },
      /** A channel's people: the same list for every viewer. `#general` lists every project member. */
      members: {
        list: (spaceId: string) => P.listWorkspaceSpaceMembers(projectId, spaceId),
        /** `add(spaceId, userIds)`: in one request; only project members (else 400 `not_project_member`). */
        add: (...a: DropFirst<Parameters<typeof P.addWorkspaceSpaceMembers>>) => P.addWorkspaceSpaceMembers(projectId, ...a),
        remove: (...a: DropFirst<Parameters<typeof P.removeWorkspaceSpaceMember>>) => P.removeWorkspaceSpaceMember(projectId, ...a),
        join: (spaceId: string) => P.joinWorkspaceSpace(projectId, spaceId),
        leave: (spaceId: string) => P.leaveWorkspaceSpace(projectId, spaceId),
      },
      /** `#general`'s "turned on again" line, or null. */
      generalNotice: () => P.getWorkspaceSpaceGeneralNotice(projectId),
      /** Whether this deployment allows private channels. */
      privateChannelsAvailable: () => P.getPrivateChannelsAvailable(projectId),
      /** Project managers: the private channels they are not in (name, member count, creator; no content). */
      privateChannelsNotIn: () => P.listPrivateChannelsNotIn(projectId),
      /** The caller's Channels onboarding: the intro dialog and the `#general` "Get started" rows. */
      onboarding: {
        get: () => P.getChannelsOnboarding(projectId),
        /** Record one mark for the caller. Idempotent. */
        mark: (mark: P.ChannelsOnboardingMark) => P.markChannelsOnboarding(projectId, mark),
      },
    },

    /**
     * Bots (`kortix_bot` flag): the point of contact people chat with. `chat(botId)`
     * gets or creates the Bot's one shared chat; open its `session_id` as a session.
     */
    bots: {
      /** The Bots the caller can use; `{ archived: true }` adds archived ones the caller can configure. */
      list: (options?: Parameters<typeof P.listBots>[1]) => P.listBots(projectId, options),
      create: (input: P.BotCreateInput) => P.createBot(projectId, input),
      get: (botId: string) => P.getBot(projectId, botId),
      update: (botId: string, input: P.BotUpdateInput) => P.updateBot(projectId, botId, input),
      archive: (botId: string) => P.archiveBot(projectId, botId),
      unarchive: (botId: string) => P.unarchiveBot(projectId, botId),
      /** The Bot's one chat: `{ session_id, generation, previous_session_ids, member_count }`. */
      chat: (botId: string) => P.openBotChat(projectId, botId),
      runs: (botId: string) => P.listBotRuns(projectId, botId),
      /** What the Bot asks a person to do. */
      inbox: {
        list: (...a: DropFirst<Parameters<typeof P.listBotInbox>>) => P.listBotInbox(projectId, ...a),
        /** `resolve(botId, itemId, { answer })`: the answer goes to the session that raised it. */
        resolve: (...a: DropFirst<Parameters<typeof P.resolveBotInboxItem>>) => P.resolveBotInboxItem(projectId, ...a),
      },
      /** The Channels (spaces) the Bot is a member of. */
      channels: {
        list: (botId: string) => P.listBotChannels(projectId, botId),
        add: (botId: string, spaceId: string) => P.addBotChannel(projectId, botId, spaceId),
        remove: (botId: string, spaceId: string) => P.removeBotChannel(projectId, botId, spaceId),
      },
      /** The people and groups a private Bot is shared with (`share` adds and removes). */
      members: {
        list: (botId: string) => P.listBotMembers(projectId, botId),
        add: (botId: string, principalType: P.BotMemberPrincipalType, principalId: string) => P.addBotMember(projectId, botId, principalType, principalId),
        remove: (botId: string, principalType: P.BotMemberPrincipalType, principalId: string) =>
          P.removeBotMember(projectId, botId, principalType, principalId),
      },
    },

    /**
     * Session groups (`session_groups` flag): named folders of the project's
     * sessions, shared by every member, in one order. List a group's sessions
     * with `sessions.listPage({ group })` (`'none'`: the sessions in no group).
     */
    sessionGroups: {
      list: () => P.listWorkspaceSessionGroups(projectId),
      /** Last in the order. A taken name (any case) rejects with 409 `group_name_taken`. */
      create: (input: Parameters<typeof P.createWorkspaceSessionGroup>[1]) => P.createWorkspaceSessionGroup(projectId, input),
      rename: (groupId: string, name: string) => P.renameWorkspaceSessionGroup(projectId, groupId, name),
      /** Rename, change the description, or both; `description: null` clears it. */
      update: (groupId: string, input: Parameters<typeof P.updateWorkspaceSessionGroup>[2]) => P.updateWorkspaceSessionGroup(projectId, groupId, input),
      /** Who sees the group (and so its sessions): its creator only. */
      share: (groupId: string, input: Parameters<typeof P.setWorkspaceSessionGroupSharing>[2]) => P.setWorkspaceSessionGroupSharing(projectId, groupId, input),
      /** Update the group's memory now from its sessions' new messages; `{ updated_pages, sessions, memory_updated_at }`. */
      updateMemory: (groupId: string) => P.updateWorkspaceSessionGroupMemory(projectId, groupId),
      /** The whole ordered tab list after Sessions. */
      setTabs: (groupId: string, tabs: Parameters<typeof P.setWorkspaceSessionGroupTabs>[2]) => P.setWorkspaceSessionGroupTabs(projectId, groupId, tabs),
      /** Every group id, once, in the new order; an out-of-date list rejects with 409 `group_order_stale`. */
      reorder: (groupIds: readonly string[]) => P.reorderWorkspaceSessionGroups(projectId, groupIds),
      /** Its sessions stay, in no group. */
      delete: (groupId: string) => P.deleteWorkspaceSessionGroup(projectId, groupId),
      /** `file(sessionId, groupId)`: into that group; `null` takes it out. Keeps its `updated_at`. */
      file: (sessionId: string, groupId: string | null) => P.setWorkspaceSessionGroup(projectId, sessionId, groupId),
    },

    /** Memory: the Markdown files of the project's Drive (`drives` flag). A layer key is `company` or a channel's or DM's space id. */
    memory: {
      /** One layer: its Drive folder and page counts. */
      layer: (layerKey: string) => P.getWorkspaceMemoryLayer(projectId, layerKey),
      pages: {
        /** One page per Markdown file, newest first; `{ type }` filters. */
        list: (...a: DropFirst<Parameters<typeof P.listWorkspaceMemoryPages>>) => P.listWorkspaceMemoryPages(projectId, ...a),
        create: (...a: DropFirst<Parameters<typeof P.createWorkspaceMemoryPage>>) => P.createWorkspaceMemoryPage(projectId, ...a),
        get: (pageId: string) => P.getWorkspaceMemoryPage(projectId, pageId),
        update: (...a: DropFirst<Parameters<typeof P.updateWorkspaceMemoryPage>>) => P.updateWorkspaceMemoryPage(projectId, ...a),
        delete: (pageId: string) => P.deleteWorkspaceMemoryPage(projectId, pageId),
        history: (pageId: string) => P.listWorkspaceMemoryHistory(projectId, pageId),
      },
      /** Remember-box sentences, appended to the layer's `Notes.md`. */
      notes: {
        add: (...a: DropFirst<Parameters<typeof P.addWorkspaceMemoryNote>>) => P.addWorkspaceMemoryNote(projectId, ...a),
      },
      /** Search the pages the caller can read: `{ q, layer?, type?, limit? }`, `q` at least 2 characters. */
      search: (...a: DropFirst<Parameters<typeof P.searchWorkspaceMemory>>) => P.searchWorkspaceMemory(projectId, ...a),
      /** A thread's "Used memory": the files listed to its agent at the first turn. */
      usage: (sessionId: string) => P.getSessionMemoryUsage(projectId, sessionId),
    },

    /** Review Center — the per-project human-in-the-loop inbox (change requests, tool approvals, agent outputs/decisions). */
    review: {
      recoverChangeRequest: (...args: DropFirst<Parameters<typeof P.recoverChangeRequest>>) =>
        P.recoverChangeRequest(projectId, ...args),
      /** One page of the inbox. Walk the rest with `next_cursor` → `cursor`. */
      list: (params?: Parameters<typeof P.listReviewItems>[1]) =>
        P.listReviewItems(projectId, params),
      /** The needs-you counts, in total and by session. For a badge, not the list. */
      summary: () => P.getReviewSummary(projectId),
      get: (reviewItemId: string) => P.getReviewItem(projectId, reviewItemId),
      submit: (input: Parameters<typeof P.submitReviewItem>[1]) =>
        P.submitReviewItem(projectId, input),
      act: (...a: DropFirst<Parameters<typeof P.actReviewItem>>) =>
        P.actReviewItem(projectId, ...a),
      bulkAct: (input: Parameters<typeof P.bulkActReviewItems>[1]) =>
        P.bulkActReviewItems(projectId, input),
    },

    /** The manager inbox of connector-gated actions awaiting approve/deny (APPROVE / ASK / BLOCK). */
    approvals: {
      list: (options?: Parameters<typeof P.listPendingApprovals>[1]) =>
        P.listPendingApprovals(projectId, options),
      resolve: (...a: DropFirst<Parameters<typeof P.resolveApproval>>) =>
        P.resolveApproval(projectId, ...a),
      sessionsNeedingInput: (options?: Parameters<typeof P.listSessionsNeedingInput>[1]) =>
        P.listSessionsNeedingInput(projectId, options),
    },

    /** Gateway observability — LLM request logs, cost/latency rollups, budgets, gateway API keys. */
  };
}
