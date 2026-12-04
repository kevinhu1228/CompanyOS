import type { ChangeRequest } from '@kortix/sdk';
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

// The card's data: the request, its diff and merge preview, set per test.
let cr: Partial<ChangeRequest> = {};
let canMerge = true;
let conflicts: string[] = [];

mock.module('../../files/project/hooks/use-change-requests', () => ({
  useChangeRequest: () => ({ data: { change_request: cr } }),
  useChangeRequestDiff: () => ({ data: { files_changed: 2, additions: 5, deletions: 1 } }),
  useChangeRequestMergePreview: () => ({ data: { is_up_to_date: false, can_merge: canMerge, conflicts } }),
  useMergeChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useCloseChangeRequest: () => ({ isPending: false, mutate: () => {} }),
}));
mock.module('../../files/project/hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({ startRecovery: () => {}, startingCrId: null }),
}));

const { ChangeRequestLinkCard } = await import('./change-request-link-card');

function render(status: ChangeRequest['status'], opts: { conflicts?: string[] } = {}) {
  cr = {
    cr_id: 'cr-synthetic-1',
    number: 7,
    title: 'Add notes file',
    status,
    base_ref: 'main',
    created_at: new Date().toISOString(),
  };
  conflicts = opts.conflicts ?? [];
  canMerge = conflicts.length === 0;
  return renderToStaticMarkup(<ChangeRequestLinkCard projectId="synthetic-project" crId="cr-synthetic-1" />);
}

/** The state chip: the first rounded-full span, its classes and its text. */
function chip(markup: string): { className: string; text: string } {
  const match = markup.match(/<span class="([^"]*rounded-full[^"]*)">(.*?)<\/span>/);
  if (!match) throw new Error('state chip not rendered');
  return { className: match[1], text: match[2].replace(/<[^>]+>/g, '') };
}

// KRTX-5400: a merged request read as an error because its chip was purple.
describe('ChangeRequestLinkCard state chip', () => {
  test('merged reads as success: the green tint, the word Merged, and the title still opens the request', () => {
    const markup = render('merged');
    const { className, text } = chip(markup);
    expect(className).toContain('bg-kortix-green/15');
    expect(className).toContain('text-kortix-green/85');
    expect(className).not.toMatch(/kortix-(purple|red)/);
    expect(text).toBe('Merged');
    expect(markup).toContain('href="/workspaces/synthetic-project/review?id=cr:cr-synthetic-1"');
  });

  test('the other states keep their own tones and words', () => {
    expect(chip(render('open'))).toEqual({ className: expect.stringContaining('bg-kortix-green/15'), text: 'Open' });
    expect(chip(render('open', { conflicts: ['a.md'] })).className).toContain('bg-kortix-orange/15');
    expect(chip(render('closed'))).toEqual({ className: expect.stringContaining('bg-muted'), text: 'Closed' });
  });
});
