'use client';

import { useParams } from 'next/navigation';

import { BotsPage } from '@kortix/ui/workspace/bots/bots-page';

/**
 * /workspaces/[id]/bot — Kortix Bot (flag `kortix_bot`): the workspace's Bots.
 * The page renders the feature gate while the flag is off. One Bot is
 * /workspaces/[id]/bot/[botId].
 */
export default function BotPage() {
  const { id } = useParams<{ id: string }>();
  return <BotsPage projectId={id} />;
}
