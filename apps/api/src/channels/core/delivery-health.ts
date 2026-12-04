// Channel delivery health: every message a channel (a Slack team, an email
// inbox, a Telegram bot…) tries to turn into a session turn ends in one
// outcome, and a failure reaches the people who own the channel.
//
// Before this, a failure was a log line: an email channel answered Resend 200,
// its create dead-lettered, and nobody saw it for hours. The lifecycle
// command is the one place every platform's outcome passes through
// (session-lifecycle/command-transitions.ts), so it records here.
//
// `chat_delivery_health.failing_since` is the edge of a failure streak. The
// first failure sets it in one upsert, so failures on several replicas raise
// exactly one `channel_failed` alert. The next success clears it and sends one
// `channel_recovered`. The edge write is awaited; the fan-out runs in the
// background. Nothing here throws.
import { chatDeliveryHealth, chatThreads } from '@kortix/db';
import { CHANNELS, isChannelPlatform } from '@kortix/shared/channel-descriptors';
import { and, eq, sql } from 'drizzle-orm';
import { projectManagerUserIds } from '../../iam/project-managers';
import { logger } from '../../lib/logger';
import { clip, INBOX_BODY_MAX_CHARS } from '../../notifications/inbox-store';
import { mayReadProjects } from '../../notifications/access';
import { deliver, liveNotifierDeps, type NotifierDeps } from '../../notifications/notifier';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { listEmailInboxAccounts, loadEmailInboxAccountForInbox } from '../email/installs';

/** One channel install of a project: the platform and the platform's id for it. */
export interface ChannelDeliveryKey {
  projectId: string;
  platform: string;
  /** A Slack team, an email inbox id, a bot id (`chat_threads.workspace_id`). */
  workspaceId: string;
}

export interface ChannelDeliveryFailure extends ChannelDeliveryKey {
  /** Read from the project when absent. */
  accountId?: string | null;
  /** The refusal's code, when it had one (`CONNECTOR_NOT_ASSIGNED`). */
  code?: string | null;
  message: string;
}

/** What the API shows for one channel install. */
export interface ChannelDeliveryHealth {
  /** Start of the open failure streak; null while delivery works. */
  failing_since: string | null;
  failure_count: number;
  last_failure_at: string | null;
  last_failure_code: string | null;
  last_failure_message: string | null;
  last_success_at: string | null;
}

const FAILURE_MESSAGE_MAX_CHARS = 1000;

// replica-local: the alert deliveries this process started and has not finished.
const inFlight = new Set<Promise<void>>();
let notifierOverrides: Partial<NotifierDeps> | null = null;

/** Capture the alert senders in a test; `null` restores the live senders. */
export function setChannelHealthNotifierForTest(overrides: Partial<NotifierDeps> | null): void {
  notifierOverrides = overrides;
}

/** Wait until every alert this process started is delivered. */
export async function settleChannelHealthAlerts(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

function keyOf(key: ChannelDeliveryKey) {
  return and(
    eq(chatDeliveryHealth.projectId, key.projectId),
    eq(chatDeliveryHealth.platform, key.platform),
    eq(chatDeliveryHealth.platformTeamId, key.workspaceId),
  );
}

/**
 * One message of the channel failed for good. Opens the streak and alerts the
 * channel's owners when none is open. True when this call opened it.
 */
export async function recordChannelFailure(input: ChannelDeliveryFailure): Promise<boolean> {
  if (!isChannelPlatform(input.platform) || !input.workspaceId) return false;
  const message = input.message.slice(0, FAILURE_MESSAGE_MAX_CHARS);
  const code = input.code ? input.code.slice(0, 128) : null;
  try {
    // `now()` is the transaction's time, so `failing_since = last_failure_at`
    // exactly when this statement opened the streak.
    const [row] = await db
      .insert(chatDeliveryHealth)
      .values({
        projectId: input.projectId,
        platform: input.platform,
        platformTeamId: input.workspaceId,
        failingSince: sql`now()`,
        failureCount: 1,
        lastFailureAt: sql`now()`,
        lastFailureCode: code,
        lastFailureMessage: message,
        updatedAt: sql`now()`,
      })
      .onConflictDoUpdate({
        target: [chatDeliveryHealth.projectId, chatDeliveryHealth.platform, chatDeliveryHealth.platformTeamId],
        set: {
          failingSince: sql`coalesce(${chatDeliveryHealth.failingSince}, now())`,
          failureCount: sql`case when ${chatDeliveryHealth.failingSince} is null then 1 else ${chatDeliveryHealth.failureCount} + 1 end`,
          lastFailureAt: sql`now()`,
          lastFailureCode: code,
          lastFailureMessage: message,
          updatedAt: sql`now()`,
        },
      })
      .returning({ since: chatDeliveryHealth.failingSince, at: chatDeliveryHealth.lastFailureAt });
    const opened = Boolean(row?.since && row.at && row.since.getTime() === row.at.getTime());
    if (opened) {
      announce('channel_failed', input, `channel_failed:${input.projectId}:${input.platform}:${input.workspaceId}:${row!.since!.getTime()}`, message);
    }
    return opened;
  } catch (err) {
    logger.warn('[channel-health] failure not recorded', { ...keyLog(input), error: errorMessage(err) });
    return false;
  }
}

/**
 * One message of the channel reached its session. Closes an open streak and
 * tells the channel's owners it works again. True when this call closed it.
 */
export async function recordChannelSuccess(input: ChannelDeliveryKey & { accountId?: string | null }): Promise<boolean> {
  if (!isChannelPlatform(input.platform) || !input.workspaceId) return false;
  try {
    // The CTE reads the streak start the upsert erases: it keys the recovered
    // alert, so a repeat of this recovery sends nothing.
    const rows = await db.execute<{ since: Date | string | null }>(sql`
      with previous as (
        select failing_since from ${chatDeliveryHealth} where ${keyOf(input)}
      )
      insert into ${chatDeliveryHealth} (project_id, platform, workspace_id, last_success_at, updated_at)
      values (${input.projectId}, ${input.platform}, ${input.workspaceId}, now(), now())
      on conflict (project_id, platform, workspace_id) do update
        set failing_since = null, failure_count = 0, last_success_at = now(), updated_at = now()
      returning (select failing_since from previous) as since`);
    const since = rows[0]?.since ?? null;
    if (!since) return false;
    const sinceMs = new Date(since).getTime();
    announce('channel_recovered', input, `channel_recovered:${input.projectId}:${input.platform}:${input.workspaceId}:${sinceMs}`, '');
    return true;
  } catch (err) {
    logger.warn('[channel-health] success not recorded', { ...keyLog(input), error: errorMessage(err) });
    return false;
  }
}

/** The health of every channel install of a project that has had an outcome, keyed `<platform>:<workspace_id>`. */
export async function readChannelDeliveryHealth(projectId: string): Promise<Map<string, ChannelDeliveryHealth>> {
  const rows = await db.select().from(chatDeliveryHealth).where(eq(chatDeliveryHealth.projectId, projectId));
  return new Map(rows.map((row) => [`${row.platform}:${row.platformTeamId}`, {
    failing_since: row.failingSince?.toISOString() ?? null,
    failure_count: row.failureCount,
    last_failure_at: row.lastFailureAt?.toISOString() ?? null,
    last_failure_code: row.lastFailureCode,
    last_failure_message: row.lastFailureMessage,
    last_success_at: row.lastSuccessAt?.toISOString() ?? null,
  }]));
}

/** One channel install's health, as `GET /workspaces/:id/channels/health` lists it. */
export interface ChannelDeliveryHealthEntry extends ChannelDeliveryHealth {
  platform: string;
  workspace_id: string;
}

/**
 * A channel whose installs are accounts a member may own privately ("only
 * me"), like phone numbers: its adapter says which installs a reader may see
 * and whose private install one is. An entry of another member's private
 * install is hidden, and only its owner hears of a failure.
 */
export interface ChannelAccountScope {
  /** The workspace ids (`chat_threads.workspace_id`) `userId` may see. */
  visible(projectId: string, userId: string): Promise<Set<string>>;
  /** The owner of a private install, or null for a shared one. */
  privateOwner(projectId: string, workspaceId: string): Promise<string | null>;
}

// replica-local: adapters register at import; every process imports the same adapters.
const accountScopes = new Map<string, ChannelAccountScope>();

export function registerChannelAccountScope(platform: string, scope: ChannelAccountScope): void {
  accountScopes.set(platform, scope);
}

/**
 * The health entries `userId` may see: every channel of the project, except
 * another member's private ("only me") inbox, hidden as on the inbox list.
 */
export async function listChannelDeliveryHealthFor(projectId: string, userId: string): Promise<ChannelDeliveryHealthEntry[]> {
  const [health, inboxes] = await Promise.all([readChannelDeliveryHealth(projectId), listEmailInboxAccounts(projectId)]);
  // An email entry is listed only for an inbox the reader may see now: a
  // shared one, or their own private one. A removed inbox is not listed, so
  // its last failure stays hidden too.
  const visibleInboxes = new Set(
    inboxes.filter((a) => a.ownerType === 'project' || a.ownerId === userId).map((a) => `email:${a.inboxId}`),
  );
  const scoped = await Promise.all(
    [...accountScopes].map(async ([platform, scope]) => [platform, await scope.visible(projectId, userId)] as const),
  );
  return [...health]
    .filter(([key]) => !key.startsWith('email:') || visibleInboxes.has(key))
    .filter(([key]) => scoped.every(([platform, visible]) => !key.startsWith(`${platform}:`) || visible.has(key.slice(platform.length + 1))))
    .map(([key, value]) => {
      const at = key.indexOf(':');
      return { platform: key.slice(0, at), workspace_id: key.slice(at + 1), ...value };
    });
}

/** The `platform` install a session belongs to, from its thread; null for a session that platform did not start. */
export async function channelOfSession(projectId: string, sessionId: string, platform: string): Promise<ChannelDeliveryKey | null> {
  const [row] = await db
    .select({ platform: chatThreads.platform, workspaceId: chatThreads.platformTeamId })
    .from(chatThreads)
    .where(and(eq(chatThreads.projectId, projectId), eq(chatThreads.sessionId, sessionId), eq(chatThreads.platform, platform)))
    .limit(1);
  return row ? { projectId, platform: row.platform, workspaceId: row.workspaceId } : null;
}

/**
 * The channel install a create command answers, from its `bind_chat_thread`
 * post-create action; null for a create no channel asked for.
 */
export function channelOfCreatePayload(projectId: string, payload: unknown): ChannelDeliveryKey | null {
  const actions = (payload as { postCreate?: unknown } | null)?.postCreate;
  if (!Array.isArray(actions)) return null;
  for (const action of actions) {
    const a = action as { type?: unknown; platform?: unknown; workspaceId?: unknown };
    if (a?.type === 'bind_chat_thread' && typeof a.platform === 'string' && typeof a.workspaceId === 'string') {
      return { projectId, platform: a.platform, workspaceId: a.workspaceId };
    }
  }
  return null;
}

/** "Email (ops@example.com)", "Slack": the alert's subject. */
async function channelTitle(key: ChannelDeliveryKey): Promise<string> {
  const label = isChannelPlatform(key.platform) ? CHANNELS[key.platform].label : key.platform;
  if (accountScopes.has(key.platform)) return `${label} (${key.workspaceId})`;
  if (key.platform !== 'email') return label;
  const inbox = await loadEmailInboxAccountForInbox(key.projectId, key.workspaceId).catch(() => null);
  return inbox ? `${label} (${inbox.email})` : label;
}

/**
 * Who hears about a channel: the project's managers. A private ("only me")
 * inbox is its owner's alone, as on the inbox list: only its owner hears, and
 * only while they may still read the project.
 */
async function channelOwners(accountId: string, key: ChannelDeliveryKey): Promise<string[]> {
  const scope = accountScopes.get(key.platform);
  if (scope) {
    const ownerId = await scope.privateOwner(key.projectId, key.workspaceId).catch(() => null);
    if (!ownerId) return projectManagerUserIds(accountId, key.projectId);
    return (await mayReadProjects(ownerId, accountId, [key.projectId])).has(key.projectId) ? [ownerId] : [];
  }
  if (key.platform !== 'email') return projectManagerUserIds(accountId, key.projectId);
  const inbox = await loadEmailInboxAccountForInbox(key.projectId, key.workspaceId).catch(() => null);
  // An inbox with no account (its failure is that it has none) is the workspace's to fix; its title names no address.
  if (!inbox || inbox.ownerType === 'project') return projectManagerUserIds(accountId, key.projectId);
  if (!inbox.ownerId) return [];
  return (await mayReadProjects(inbox.ownerId, accountId, [key.projectId])).has(key.projectId) ? [inbox.ownerId] : [];
}

function announce(
  kind: 'channel_failed' | 'channel_recovered',
  input: ChannelDeliveryKey & { accountId?: string | null },
  dedupeKey: string,
  body: string,
): void {
  const run = (async () => {
    const accountId = input.accountId ?? (await accountKeyOfWorkspace(input.projectId));
    if (!accountId) return;
    const [title, recipients] = await Promise.all([channelTitle(input), channelOwners(accountId, input)]);
    await deliver(
      {
        kind,
        accountId,
        projectId: input.projectId,
        title,
        body: clip(body, INBOX_BODY_MAX_CHARS),
        dedupeKey,
        recipients,
      },
      liveNotifierDeps(notifierOverrides ?? {}),
    );
  })().catch((err) => {
    logger.warn('[channel-health] alert delivery failed', { kind, ...keyLog(input), error: errorMessage(err) });
  });
  inFlight.add(run);
  void run.finally(() => inFlight.delete(run));
}

function keyLog(key: ChannelDeliveryKey) {
  return { projectId: key.projectId, platform: key.platform, workspaceId: key.workspaceId };
}

/** The fields of a lifecycle command the health record reads. */
export interface ChannelCommandRow {
  commandType: string;
  source: string;
  projectId: string;
  accountId?: string | null;
  sessionId?: string | null;
  payload: unknown;
}

/**
 * Record the outcome of a lifecycle command a channel sent: a create carries
 * its channel in `bind_chat_thread`, a follow-up in its session's thread. A
 * command no channel sent records nothing. Never throws.
 */
export async function recordChannelCommandOutcome(
  row: ChannelCommandRow,
  outcome: { ok: true } | { ok: false; error: string; code?: string | null },
): Promise<void> {
  if (!isChannelPlatform(row.source)) return;
  try {
    const key = row.commandType === 'create_session'
      ? channelOfCreatePayload(row.projectId, row.payload)
      : row.sessionId ? await channelOfSession(row.projectId, row.sessionId, row.source) : null;
    if (!key) return;
    if (outcome.ok) await recordChannelSuccess({ ...key, accountId: row.accountId });
    else await recordChannelFailure({ ...key, accountId: row.accountId, code: outcome.code ?? null, message: outcome.error });
  } catch (err) {
    logger.warn('[channel-health] command outcome not recorded', { projectId: row.projectId, source: row.source, error: errorMessage(err) });
  }
}
