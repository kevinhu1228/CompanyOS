'use client';

import { useParams } from 'next/navigation';

import { BotTemplatesPage } from '@kortix/ui/workspace/bots/bots-page';

/**
 * /workspaces/[id]/bot-templates — the Bot template library (flag
 * `kortix_bot`). Its own segment, so no template path reads as a Bot id under
 * /workspaces/[id]/bot/[botId]. The page renders the feature gate while the
 * flag is off.
 */
export default function BotTemplatesRoute() {
  const { id } = useParams<{ id: string }>();
  return <BotTemplatesPage projectId={id} />;
}
