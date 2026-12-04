/**
 * KRTX-5394: a docked ask (a question, an approval, an access request) sits in
 * one muted tray around the composer card. With no border, that tray blended
 * into the transcript above it, in dark mode most of all, where the tray fill
 * is barely lighter than the page. Every layer of the tray now draws the global
 * border on its outer edges and none across its seams, so the tray reads as one
 * enclosed box.
 *
 * The strip and the notice are read from the REAL rendered markup. The card's
 * part of the tray and the inbox deck's tray are the class constants their
 * components mount (`ComposerCard`, `AskDeck`).
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComposerAboveCard } from './ComposerAboveCard';
import { COMPOSER_DOCK_TRAY_BOTTOM_CLASS, COMPOSER_DOCK_TRAY_CLASS } from './composer';

const labels = { count: '', expand: '', collapse: '', remove: '' };

function render(notice: string | null): string {
  return renderToStaticMarkup(
    <ComposerAboveCard
      dockId="dock"
      quotes={[]}
      quoteListLabels={labels}
      handleRemoveQuote={() => undefined}
      notice={notice}
      inputSlot={<div>question</div>}
      questionActive
      slashMenuPlacement="above"
      sessionId="ses_test"
      onSend={async () => undefined}
    />,
  );
}

/** The class list of the first element with `marker` in its attributes. */
function classOf(html: string, marker: string): string[] {
  const tag = html.slice(0, html.indexOf(marker)).lastIndexOf('<');
  return (/class="([^"]*)"/.exec(html.slice(tag))?.[1] ?? '').split(/\s+/);
}

/** The edges a class list draws a border on, from Tailwind's `border` and `border-<side>-0`. */
function borderedEdges(classes: string[]): string[] {
  if (!classes.includes('border') || classes.includes('border-0')) return [];
  const off = new Set<string>();
  for (const c of classes) {
    if (c === 'border-x-0') off.add('left').add('right');
    if (c === 'border-y-0') off.add('top').add('bottom');
    if (c === 'border-t-0') off.add('top');
    if (c === 'border-b-0') off.add('bottom');
  }
  return ['top', 'right', 'bottom', 'left'].filter((edge) => !off.has(edge));
}

describe('a docked ask is an enclosed tray (KRTX-5394)', () => {
  // `--sidebar` equals `--background` in most interface palettes, so a
  // `bg-sidebar` tray had no fill of its own. Every layer paints `bg-card`.
  test('every layer of the tray paints the card fill', () => {
    const layers = [
      classOf(render(null), 'data-composer-strip="true"'),
      classOf(render('waking'), 'role="status"'),
      COMPOSER_DOCK_TRAY_BOTTOM_CLASS.split(/\s+/),
      COMPOSER_DOCK_TRAY_CLASS.split(/\s+/),
    ];
    for (const layer of layers) {
      expect(layer).toContain('bg-card');
      expect(layer).not.toContain('bg-sidebar');
    }
  });

  test('the strip that holds the ask draws its top and sides, open toward the card', () => {
    const strip = classOf(render(null), 'data-composer-strip="true"');
    expect(borderedEdges(strip)).toEqual(['top', 'right', 'left']);
    expect(strip).toContain('rounded-t-xl');
  });

  test('a notice between the ask and the card continues the sides only', () => {
    const notice = classOf(render('waking'), 'role="status"');
    expect(borderedEdges(notice)).toEqual(['right', 'left']);
  });

  test('the tray around the card closes the sides and the bottom', () => {
    const bottom = COMPOSER_DOCK_TRAY_BOTTOM_CLASS.split(/\s+/);
    expect(borderedEdges(bottom)).toEqual(['right', 'bottom', 'left']);
    expect(bottom).toContain('rounded-b-xl');
  });

  test('the inbox deck tray, ask and card in one box, draws all four edges', () => {
    expect(borderedEdges(COMPOSER_DOCK_TRAY_CLASS.split(/\s+/))).toEqual([
      'top',
      'right',
      'bottom',
      'left',
    ]);
  });
});
