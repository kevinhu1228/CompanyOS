'use client';

/**
 * An event of the workspace event log (`type: log`, kortix.yaml
 * `on: { event, subject?, source? }`), once the When field picked its type:
 * the subject and source narrow it, and the last matching events show what
 * the trigger would have reacted to.
 */

import type { WorkspaceEvent } from '@kortix/sdk';
import { useWorkspaceEvents } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { useDebounce } from '../../../hooks/use-debounce';
import { useLocale, useTranslations } from '../../../i18n';
import { relativeTime } from '../../../internal/lib/relative-time';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import { Skeleton } from '../../../primitives/skeleton';
import type { PatchDraft } from './composer-parts';
import { type ComposerDraft, globMatches, logProblem, logTypeGlobs } from './trigger-composer-logic';

/** Matching events the preview shows. */
const PREVIEW_LIMIT = 5;
/** Events read to find matches for a subject glob, which the list API cannot filter. */
const GLOB_PAGE = 100;

/**
 * The last matching events for the draft's globs, read once the person stops
 * typing. Idle while the globs are empty or invalid. The composer reads it
 * for the preview and for the instruction's variables (same cache entry).
 */
export function useLogPreview(projectId: string, draft: ComposerDraft) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const fields = useMemo(
    () => ({ logTypes: draft.logTypes, logSubject: draft.logSubject, logSource: draft.logSource }),
    [draft.logTypes, draft.logSubject, draft.logSource],
  );
  const { debouncedValue } = useDebounce(fields, 300);
  const valid = draft.kind === 'log' && logProblem(debouncedValue, tI18nComplete) === null;
  // The list API reads one exact subject; a trigger's subject is a glob. A glob is matched
  // here, over a wider page, the way the trigger matches it.
  const subject = debouncedValue.logSubject.trim();
  const subjectGlob = subject.includes('*');
  const query = useWorkspaceEvents(
    projectId,
    {
      types: logTypeGlobs(debouncedValue),
      subject: subject && !subjectGlob ? subject : null,
      sources: debouncedValue.logSource.trim() ? [debouncedValue.logSource.trim()] : undefined,
    },
    { limit: subjectGlob ? GLOB_PAGE : PREVIEW_LIMIT, enabled: valid },
  );
  const events: WorkspaceEvent[] = (query.data?.pages[0]?.events ?? [])
    .filter((event) => !subjectGlob || (event.subject !== null && globMatches(subject, event.subject)))
    .slice(0, PREVIEW_LIMIT);
  return { events, valid, isLoading: valid && query.isLoading, isError: query.isError };
}

export type LogPreview = ReturnType<typeof useLogPreview>;

/**
 * Under an event picked in the When field: the "Only" filters (a subject
 * glob, a source glob) and the last matching events, so the choice is
 * checked against real data before Create.
 */
export function WhenLogFilters({
  draft,
  patch,
  preview,
}: {
  draft: ComposerDraft;
  patch: PatchDraft;
  preview: LogPreview;
}) {
  const t = useTranslations('triggerComposer');
  const locale = useLocale();

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-foreground text-xs font-medium">{t('onlyTitle')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="trigger-log-subject" className="text-xs">
              {t('logSubjectLabel')}
            </Label>
            <Input
              id="trigger-log-subject"
              value={draft.logSubject}
              onChange={(e) => patch({ logSubject: e.target.value })}
              placeholder={t('logSubjectPlaceholder')}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="trigger-log-source" className="text-xs">
              {t('logSourceLabel')}
            </Label>
            <Input
              id="trigger-log-source"
              value={draft.logSource}
              onChange={(e) => patch({ logSource: e.target.value })}
              placeholder={t('logSourcePlaceholder')}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-sm"
            />
          </div>
        </div>
      </div>

      {preview.valid ? (
        <section aria-live="polite" className="space-y-1.5">
          <h4 className="text-muted-foreground text-xs">{t('logPreviewTitle')}</h4>
          {preview.isLoading ? (
            <div className="space-y-1">
              {Array.from({ length: 2 }).map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
                <Skeleton key={i} className="h-6 rounded-sm" />
              ))}
            </div>
          ) : preview.isError ? (
            <p className="text-muted-foreground text-xs">{t('logPreviewError')}</p>
          ) : preview.events.length === 0 ? (
            <p className="text-muted-foreground text-xs">{t('logPreviewEmpty')}</p>
          ) : (
            <ul className="divide-border divide-y">
              {preview.events.map((event) => (
                <li key={event.id} className="flex h-7 items-center gap-3 text-xs">
                  <span className="text-foreground shrink-0 font-mono">{event.type}</span>
                  <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono">{event.subject ?? ''}</span>
                  <time dateTime={event.time} className="text-muted-foreground shrink-0 tabular-nums">
                    {relativeTime(event.time, locale)}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
