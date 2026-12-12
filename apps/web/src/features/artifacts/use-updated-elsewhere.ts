'use client';

import { dismissToast, undoToast } from '@kortix/ui/toast';
import { useEffect, useMemo, useRef } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { forget } from './doc-autosave';
import { createElsewhereNotice, type ElsewhereNotice } from './elsewhere-notice';

/** How long "Updated elsewhere" stays: long enough to read and reach Undo. */
const UPDATED_ELSEWHERE_MS = 8_000;

/**
 * The "Updated elsewhere" notice of one artifact editor (doc, sheet, deck); the rules are in
 * `elsewhere-notice.ts`. Only `refresh` results are announced, so the tab's own saves and the
 * first load never are. The editor calls `edited()` on every edit and gets a stable object.
 */
export function useUpdatedElsewhere(artifactId: string): ElsewhereNotice {
  const t = useTranslations('artifacts');
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  });
  // One notice per artifact: a new artifact in the same editor gets its own (and the old one closes).
  const notice = useMemo(() => {
    const id = `updated-elsewhere-${artifactId}`;
    return createElsewhereNotice({
      durationMs: UPDATED_ELSEWHERE_MS,
      show: (onUndo) => {
        const t = tRef.current;
        undoToast(t('updatedElsewhere'), {
          id,
          duration: UPDATED_ELSEWHERE_MS,
          undoLabel: t('undoUpdate'),
          onUndo,
        });
      },
      dismiss: () => dismissToast(id),
      forget: (texts) => forget(artifactId, texts),
    });
  }, [artifactId]);
  useEffect(() => () => notice.close(), [notice]);
  return notice;
}
