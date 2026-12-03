'use client';

/**
 * Events — the page at `/workspaces/<id>/admin/events`: the workspace event
 * log, what happened in the workspace and what reacted to it. It sits beside
 * Triggers in Workspace settings; a trigger is what reacts, so the header
 * links there ("Set up a trigger").
 *
 * The filters (state, type globs, subject) and the open event live in the
 * URL (`?state=failed&types=lead.*&subject=…&event=<id>`), so a filtered
 * view is a link. The open event takes a column beside the list, as an open
 * trigger does on the Triggers page.
 */

import { useEffect, useState } from 'react';

import { useDebounce } from '../../../hooks/use-debounce';
import { useTranslations } from '../../../i18n';
import { uiRoutes } from '../../../lib/routes';
import { Button } from '../../../primitives/button';
import { SplitSheet, SplitSheetMain } from '../../../primitives/split-sheet';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams } from '../../../providers/ui-provider';
import { CapabilityPageShell } from '../../shared/capability-page-shell';
import { EventDetailSplitContent } from './event-detail';
import { type EventsSearch, readEventsSearch, writeEventsSearch } from './events-logic';
import { EventsFilters, EventsList } from './events-view';

export function EventsPage({ projectId }: { projectId: string }) {
  const t = useTranslations('workspaceEvents');
  const router = useUiRouter();
  const pathname = useUiPathname() ?? '';
  const searchParams = useUiSearchParams();
  const search = readEventsSearch(searchParams);
  const setSearch = (next: Partial<EventsSearch>, mode: 'push' | 'replace' = 'replace') => {
    const qs = writeEventsSearch(searchParams?.toString() ?? '', next);
    const href = qs ? `${pathname}?${qs}` : pathname;
    if (mode === 'push') router.push(href, { scroll: false });
    else router.replace(href, { scroll: false });
  };
  // The type and subject fields show every keystroke; the URL and the list follow 300 ms after the last one.
  const [typed, setTyped] = useState({ type: search.type, subject: search.subject });
  const { debouncedValue: settled } = useDebounce(typed, 300);
  useEffect(() => {
    if (settled.type === search.type && settled.subject === search.subject) return;
    setSearch(settled);
    // Only a settled edit writes the URL; the URL's own changes never write back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  const openEventId = search.event;
  const triggersHref = uiRoutes().admin(projectId, 'triggers');

  return (
    <SplitSheet
      open={!!openEventId}
      onOpenChange={(next) => {
        if (!next) setSearch({ event: null }, 'push');
      }}
      size="lg"
      className="flex-1 [--split-sheet-max:60%] [--split-sheet-width:60%]"
    >
      <SplitSheetMain className="relative flex flex-col">
        <CapabilityPageShell
          title={t('pageTitle')}
          description={t('pageDescription')}
          stacked={!!openEventId}
          action={
            triggersHref ? (
              <Button asChild variant="secondary" size="sm">
                <Link href={triggersHref}>{t('setUpTrigger')}</Link>
              </Button>
            ) : undefined
          }
          filters={
            <EventsFilters
              search={{ ...search, ...typed }}
              onChange={(next) => {
                if (next.state !== undefined) setSearch({ state: next.state });
                if (next.type !== undefined || next.subject !== undefined) {
                  setTyped((current) => ({
                    type: next.type ?? current.type,
                    subject: next.subject ?? current.subject,
                  }));
                }
              }}
            />
          }
        >
          <EventsList
            projectId={projectId}
            search={search}
            openEventId={openEventId}
            onOpen={(eventId) => setSearch({ event: eventId }, openEventId ? 'replace' : 'push')}
          />
        </CapabilityPageShell>
      </SplitSheetMain>
      <EventDetailSplitContent projectId={projectId} eventId={openEventId} />
    </SplitSheet>
  );
}
