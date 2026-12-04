'use client';

import { notFound, useParams } from 'next/navigation';

import { decodeSpaceSegment } from '@kortix/ui';
import { BotsPage } from '@kortix/ui/workspace/bots/bots-page';

/**
 * /workspaces/[id]/bot/[botId] — one Bot (flag `kortix_bot`): the viewer's
 * private chat with it, beside the Bots column and its details panel.
 */
export default function BotDetailPage() {
  const { id, botId } = useParams<{ id: string; botId: string }>();
  // A malformed escape in a hand-typed URL names no Bot.
  const decoded = decodeSpaceSegment(botId);
  if (decoded === null) notFound();
  return <BotsPage projectId={id} botId={decoded} />;
}
