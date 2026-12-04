/**
 * Artifact product events. Properties are our own kinds and counts: never a
 * title, a path, a file or a person's id (rule 1 of the product-analytics skill).
 *
 *   artifact_published  files became an artifact (agents publish most of them)
 *   artifact_shared     an artifact reached more people: a wider visibility, or
 *                       people added to a private one
 *   artifact_viewed     a person other than its creator opened it, once per
 *                       person, artifact and UTC day
 */
import type { Context } from 'hono';

import { captureActorEvent } from '../analytics/actor-event';
import { callerKortixSessionId } from '../middleware/caller-session';
import { resolveArtifactKind } from './formats';
import type { ArtifactRow } from './service';

const VISIBILITY_RANK: Record<string, number> = { private: 0, project: 1, public: 2 };

function artifactKinds(row: ArtifactRow) {
  return { type: row.type, kind: resolveArtifactKind(row), visibility: row.visibility };
}

export function captureArtifactPublished(
  c: Context,
  row: ArtifactRow,
  userId: string,
  via: 'new_files' | 'existing_path',
): void {
  captureActorEvent(c, {
    workspaceId: row.projectId,
    accountId: row.accountId,
    userId,
    event: 'artifact_published',
    properties: { ...artifactKinds(row), via },
    dedupeKey: row.artifactId,
  });
}

/** Reports a change of sharing that reaches more people; any other change sends nothing. */
export function captureArtifactShared(c: Context, before: ArtifactRow, after: ArtifactRow, userId: string): void {
  const had = new Set(before.sharedWithUserIds);
  const peopleAdded = after.sharedWithUserIds.filter((id) => !had.has(id)).length;
  const wider = (VISIBILITY_RANK[after.visibility] ?? 0) > (VISIBILITY_RANK[before.visibility] ?? 0);
  if (!wider && peopleAdded === 0) return;
  captureActorEvent(c, {
    workspaceId: after.projectId,
    accountId: after.accountId,
    userId,
    event: 'artifact_shared',
    properties: { ...artifactKinds(after), from: before.visibility, to: after.visibility, people_added: peopleAdded },
  });
}

const VIEWS_REMEMBERED = 50_000;
// replica-local: the views this process already reported today. Another replica
// may report the same view again; the event's fixed uuid makes PostHog keep one.
const reportedViews = new Set<string>();

/** A person (not an agent, not its creator) opened the artifact. */
export function captureArtifactViewed(c: Context, row: ArtifactRow, userId: string): void {
  if (callerKortixSessionId(c) || userId === row.createdByUserId) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `${row.artifactId}:${userId}:${day}`;
  if (reportedViews.has(key)) return;
  if (reportedViews.size >= VIEWS_REMEMBERED) reportedViews.clear();
  reportedViews.add(key);
  captureActorEvent(c, {
    workspaceId: row.projectId,
    accountId: row.accountId,
    userId,
    event: 'artifact_viewed',
    properties: { ...artifactKinds(row), by_agent: Boolean(row.createdBySessionId) },
    dedupeKey: key,
  });
}
