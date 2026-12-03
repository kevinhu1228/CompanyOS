/**
 * The sender line of a Bot chat prompt (D6). One Bot chat is shared by every
 * member of the Bot, so each person's prompt is stamped with
 * `<kortix_sender id=".." name=".."/>` before delivery
 * (`executeQueuedContinue`). The stamped text is what the session log stores,
 * so the model and every client read who wrote each message. The stamp
 * removes any sender line the text already starts with: a client cannot forge one.
 *
 * Kept apart from service.ts: the delivery path imports this file on every
 * prompt and must not load the Bot service.
 */
import { sql } from 'drizzle-orm';
import { stampBotSender } from '@kortix/shared';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import { memberDisplayName } from '../project-space-members';
import { resolveUserIdentities } from '../user-identity';
import type { PromptPartWire } from '../../session-lifecycle/prompt-payload';
import { recordedBotSession } from './recorded';

export type BotSender = { id: string; name: string };

/** The name on a sender line: the display name, else the email's local part, else `Someone`. Pure. */
export function botSenderName(identity: { displayName: string | null; email: string | null } | undefined): string {
  return (identity ? memberDisplayName(identity) : '') || 'Someone';
}

/**
 * The sender to stamp on a prompt to `sessionId`, or null. Non-null only when
 * the platform recorded the session as a Bot chat (`recordedBotSession`,
 * chat only: the Bot's `current_session_id` or a `chat` run) and
 * `actorUserId` is a person, not a service account. Session metadata never
 * counts: a client can write `bot_id` there. One statement; the
 * service-account check rides in it. The caller passes null for a row with
 * no person (a `noReply` notice, an agent session's message).
 */
export async function botSenderPrefix(sessionId: string, actorUserId: string | null): Promise<BotSender | null> {
  if (!actorUserId) return null;
  // A service account id is a uuid; the parameter is cast, not the column, so the key is used.
  const serviceAccount = isUuid(actorUserId)
    ? sql`EXISTS (SELECT 1 FROM kortix.service_accounts sa WHERE sa.service_account_id = ${actorUserId}::uuid)`
    : sql`false`;
  const rows = (await db.execute(sql`
    SELECT ${recordedBotSession(sql`${sessionId}::text`, { chatOnly: true })} AS bot_chat, ${serviceAccount} AS service_account
  `)) as unknown as { bot_chat: boolean; service_account: boolean }[];
  const row = rows[0];
  if (!row?.bot_chat || row.service_account) return null;
  const identity = (await resolveUserIdentities([actorUserId])).get(actorUserId);
  return { id: actorUserId, name: botSenderName(identity) };
}

/** pi runs a command, a skill or a template only when the text starts with `/` (kortixd `promptPathOnly`). */
function isSlashCommand(text: string | undefined): boolean {
  return (text ?? '').trimStart().startsWith('/');
}

/**
 * A prompt body with the sender line in front. `parts` wins over `text` at
 * delivery, so both carry the stamp: the first text part is stamped, and a
 * prompt with no text part (files only) gets one at the END. Never in front:
 * the attachment resolver checks each file handle against the stored
 * command's `parts[partIndex]`, so a part added before a file moves its index
 * and the file is refused as unavailable. Null for a `/` command: a
 * stamp in front would make pi send it to the model as plain text. Pure.
 */
export function stampBotPrompt(
  text: string,
  parts: PromptPartWire[] | undefined,
  sender: BotSender,
): { text: string; parts: PromptPartWire[] | undefined } | null {
  const first = parts?.findIndex((part) => part.type === 'text' && !part.synthetic) ?? -1;
  if (isSlashCommand(text) || (first >= 0 && isSlashCommand(parts![first]!.text))) return null;
  const stampedText = stampBotSender(text, sender);
  if (!parts?.length) return { text: stampedText, parts };
  if (first < 0) return { text: stampedText, parts: [...parts, { type: 'text', text: stampBotSender('', sender) }] };
  return {
    text: stampedText,
    parts: parts.map((part, index) => (index === first ? { ...part, text: stampBotSender(part.text ?? '', sender) } : part)),
  };
}
