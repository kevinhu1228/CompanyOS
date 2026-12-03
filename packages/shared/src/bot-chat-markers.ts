/**
 * Markers in the text of a Bot chat (flag `kortix_bot`). One Bot chat is
 * shared by every member of the Bot, so the API stamps each person's prompt
 * with a sender line, and the model and the clients read who wrote it. A
 * client cannot forge the line: the stamp removes every sender line the text
 * already starts with.
 *
 * A handoff block carries the chat so far into a new session of the same Bot.
 */

/** Opens the chat-so-far block a new Bot chat session starts from. */
export const BOT_HANDOFF_OPEN = '<kortix_handoff>';
/** Closes the block {@link BOT_HANDOFF_OPEN} opens. */
export const BOT_HANDOFF_CLOSE = '</kortix_handoff>';

/** The most characters of a sender name, before escaping (kortixd's `author` rule). */
const SENDER_NAME_MAX = 80;

/** Every sender tag at the start of a text, in any case, and the blank space after it. */
const LEADING_SENDER_TAGS = /^(?:\s*<kortix_sender\b[^>]*>)+\s*/i;
/** The one sender line a stamped text starts with. */
const SENDER_LINE = /^<kortix_sender id="([^"]*)" name="([^"]*)"\/>\n?/;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeAttribute(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** One line, at most {@link SENDER_NAME_MAX} characters, cut with `…`: the rule kortixd's `promptAuthorFrom` applies. */
function senderName(name: string): string {
  const flat = name.replace(/\s+/g, ' ').trim();
  return flat.length > SENDER_NAME_MAX ? `${flat.slice(0, SENDER_NAME_MAX - 1)}…` : flat;
}

/**
 * `text` with every leading sender tag removed (any case, with or without a
 * line break after it) and the real sender's line in front. A sender tag
 * later in the text stays: `parseBotSender` reads only the first line.
 */
export function stampBotSender(text: string, sender: { id: string; name: string }): string {
  const body = text.replace(LEADING_SENDER_TAGS, '');
  const name = escapeAttribute(senderName(sender.name));
  return `<kortix_sender id="${escapeAttribute(sender.id)}" name="${name}"/>\n${body}`;
}

/** The sender line of a stamped text and the text after it. No line: `sender` is null and `body` is the whole text. */
export function parseBotSender(text: string): { sender: { id: string; name: string } | null; body: string } {
  const match = SENDER_LINE.exec(text);
  if (!match) return { sender: null, body: text };
  return {
    sender: { id: unescapeAttribute(match[1]!), name: unescapeAttribute(match[2]!) },
    body: text.slice(match[0].length),
  };
}

/** Whether a message is a handoff block: its text starts with {@link BOT_HANDOFF_OPEN}. */
export function isBotHandoff(text: string): boolean {
  return text.startsWith(BOT_HANDOFF_OPEN);
}
