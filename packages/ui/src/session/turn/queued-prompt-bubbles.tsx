'use client';

import { newSessionHref } from '../../lib/routes';
import { UiLink } from '../../providers/ui-provider';
import { Button } from '../../primitives/button';
import { InlineMeta } from '../../primitives/inline-meta';
import { useTranslations } from '../../i18n';

/** Pending text stays legible while the active turn continues above it. */
export const QUEUED_BUBBLE_OPACITY_CLASS =
  '[&_.text-foreground]:text-muted-foreground [&_p]:text-muted-foreground';

/** `interrupted`: the runtime holds the message but a Stop ended the turn
 *  before a step opened under it — it runs with the next send. */
export type QueuedPromptState = 'queued' | 'interrupted';

/** `unsent`: sent while offline; the POST waits for the network (finding 07). */
export type QueuedPromptStatusState = QueuedPromptState | 'failed' | 'sending' | 'held' | 'unsent';

/** Ring tone for a queued bubble. `pending` covers waiting and sending, so a
 *  delivery retry that flips a row between them never changes the ring. */
type QueuedBubbleTone = 'pending' | 'held' | 'failed';

export function queuedBubbleTone(
  state: QueuedPromptStatusState | null | undefined,
): QueuedBubbleTone | undefined {
  if (!state) return undefined;
  if (state === 'failed' || state === 'held') return state;
  return 'pending';
}

/** Show delivery progress on the message itself, not only on the send button. */
export function QueuedPromptProgress({ state }: { state: 'queued' | 'sending' | 'interrupted' | 'unsent' }) {
  const t = useTranslations('threads');
  return (
    <InlineMeta>
      <span role="status" data-queued-status={state} className="text-muted-foreground text-xs">
        {state === 'unsent' ? t('notSentYet') : state === 'sending' ? t('sending') : t('queued')}
      </span>
    </InlineMeta>
  );
}

/**
 * A delivery failure retains its cause and recovery actions.
 */
export function QueuedPromptFailure({
  lastError,
  onRetry,
  onRemove,
}: {
  lastError?: string | null;
  onRetry?: () => void;
  onRemove?: () => void;
}) {
  const copy = useTranslations('hardcodedUi.i18nComplete');
  const common = useTranslations('common');
  return (
    <InlineMeta>
      <span data-queued-status="failed" className="flex items-center gap-1">
        <span className="text-kortix-red" role="status" title={lastError ?? undefined}>
          {copy.raw('textcd5f943d5863')}
          {lastError ? ` — ${lastError}` : ''}
        </span>
        {onRetry && (
          <Button type="button" variant="ghost" size="xs" onClick={onRetry}>
            {copy.raw('text942087cc2d41')}
          </Button>
        )}
        {onRemove && (
          <Button type="button" variant="ghost" size="xs" onClick={onRemove}>
            {common('remove')}
          </Button>
        )}
      </span>
    </InlineMeta>
  );
}

/** A failed callback path requires a new computer, not a retry on the old one. */
export function QueuedPromptRecovery({ projectId, onRemove }: {
  projectId?: string;
  onRemove?: () => void;
}) {
  const sidebar = useTranslations('sidebar');
  const turn = useTranslations('sessionUi.turn');
  const common = useTranslations('common');
  // One line, the same shape as `QueuedPromptFailure`: a stacked block made the
  // message's meta row two lines tall and floated the timestamp beside it.
  return (
    <InlineMeta>
      <span data-queued-status="failed" className="flex items-center gap-1">
        <span role="status" className="text-kortix-red">
          {turn('computerDisconnected')}
        </span>
        {projectId && (
          <Button variant="ghost" size="xs" asChild>
            <UiLink href={newSessionHref(projectId)}>{sidebar('newSession')}</UiLink>
          </Button>
        )}
        {onRemove && (
          <Button type="button" variant="ghost" size="xs" onClick={onRemove}>
            {common('remove')}
          </Button>
        )}
      </span>
    </InlineMeta>
  );
}
