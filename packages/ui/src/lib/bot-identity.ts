import type { Bot } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';

/** My Kortix: the platform's own Bot. The API marks it `builtin`; older answers name it only by slug. */
export function isMyKortixBot(bot: Pick<Bot, 'bot_id'> & { builtin?: boolean }): boolean {
  return bot.builtin === true || isMyKortixAgentName(bot.bot_id);
}
