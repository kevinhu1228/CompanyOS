import { CONFIG_CHANGE_MAX_MESSAGE_BYTES } from '@kortix/api-contract';
import { getRequestContext } from '../../lib/request-context';

/** Attribute config writes to authentication, never the edited session or request body. */
export function configCommitMessage(message: string): string {
  const context = getRequestContext();
  return `${message}\n\nKortix-Actor: ${context?.userId ?? 'none'}\nKortix-Session: ${context?.authSessionId || 'none'}`;
}

/** The end of a message {@link boundConfigMessage} cut. */
export const SHORTENED_MARKER = ' … (shortened)';

/**
 * `message` within `maxBytes` UTF-8 bytes (the bound of one config change,
 * `CONFIG_CHANGE_MAX_MESSAGE_BYTES`) and `maxCodePoints` code points:
 * unchanged when it fits both, else cut on a character boundary and ended
 * with {@link SHORTENED_MARKER}. A writer builds messages from caller and
 * manifest text (a slug, a list of trigger names), so a writer is never
 * refused for a message it built itself. A config volume save passes the
 * code-point cut of its attribution (`ATTRIBUTION_LIMITS.message`), so the
 * marker is never cut off after this.
 */
export function boundConfigMessage(message: string, maxBytes: number = CONFIG_CHANGE_MAX_MESSAGE_BYTES, maxCodePoints: number = Number.POSITIVE_INFINITY): string {
  const markerPoints = [...SHORTENED_MARKER].length;
  if (Buffer.byteLength(message, 'utf8') <= maxBytes && [...message].length <= maxCodePoints) return message;
  const roomBytes = maxBytes - Buffer.byteLength(SHORTENED_MARKER, 'utf8');
  const roomPoints = maxCodePoints - markerPoints;
  let bytes = 0;
  let points = 0;
  let cut = '';
  // Code points, not UTF-16 units: a surrogate pair is never split.
  for (const char of message) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > roomBytes || points + 1 > roomPoints) break;
    bytes += size;
    points += 1;
    cut += char;
  }
  return `${cut}${SHORTENED_MARKER}`;
}
