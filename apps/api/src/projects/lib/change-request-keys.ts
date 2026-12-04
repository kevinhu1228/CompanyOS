/**
 * The pure pieces of one merge's reactions (KRTX-5211): which trigger hears it,
 * its runs' fire key and the origin session's notice key. No imports beyond
 * types: the event router loads this without the runtime-trigger graph.
 */
import type { GitTriggerSpec } from '../trigger-types';

/** The fire key of a change-request run: one merge reaches one trigger once, however often the hook is retried. */
export function changeRequestFireKey(projectId: string, slug: string, crId: string): string {
  return `trigger:change_request:${projectId}:${slug}:${crId}`;
}

/** The notice key of one merge: a run that queued it into a session is that session's one notice. */
export function mergeNoticeKey(crId: string): string {
  return `cr-merged:${crId}`;
}

export interface MergedChangeRequest {
  cr_id: string;
  number?: number | null;
  title?: string | null;
  base_ref: string;
  head_ref?: string | null;
  merge_commit_sha?: string | null;
}

export function changeRequestMatches(spec: GitTriggerSpec, cr: Pick<MergedChangeRequest, 'cr_id' | 'base_ref'>): boolean {
  if (spec.type !== 'change_request') return false;
  const filter = spec.changeRequest;
  if (filter?.crId && filter.crId !== cr.cr_id) return false;
  if (filter?.base && filter.base !== cr.base_ref) return false;
  return true;
}
