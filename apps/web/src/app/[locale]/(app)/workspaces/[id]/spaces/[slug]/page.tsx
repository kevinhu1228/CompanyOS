'use client';

import { notFound, useParams } from 'next/navigation';

import { useFeatureFlag } from '@kortix/sdk/react';
import { decodeSpaceSegment } from '@kortix/ui';
import { SPACES_FLAG } from '@kortix/ui/workspace';
import { SpacePage } from '@kortix/ui/workspace/space/space-page';

/**
 * /workspaces/[id]/spaces/[slug] — one space: its configured
 * tabs (`?tab=`). Spaces are Work in progress: the page exists only with the
 * project's `chat` flag on, like a channel page (`c/[slug]`).
 */
export default function ProjectSpacePage() {
  const { id, slug } = useParams<{ id: string; slug: string }>();
  const spaces = useFeatureFlag(id, SPACES_FLAG);

  if (!spaces.isLoading && !spaces.enabled) notFound();
  // A malformed `%` escape must 404, not throw into the error boundary.
  const decoded = decodeSpaceSegment(slug);
  if (decoded === null) notFound();
  if (!spaces.enabled) return null;
  return <SpacePage projectId={id} slug={decoded} />;
}
