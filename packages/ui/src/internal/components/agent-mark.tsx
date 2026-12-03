'use client';

import type { CSSProperties } from 'react';

import { cn } from '../lib/utils';
import { Hint } from '../../primitives/hint';
import { agentDisplayName } from '@kortix/shared';
import { pixelMark } from '../lib/pixel-mark';

/** Mark size → tile size. The mark is a multiple of 7, so each pixel lands on
 *  whole device pixels; any other size blurs the edges. Literal px because
 *  this repo's spacing scale is 0.23rem (`size-14` is 51.5px, not 56px). */
const TILE = { 14: 20, 21: 28, 28: 40, 42: 56, 56: 80 } as const;
export type AgentMarkSize = keyof typeof TILE;

/**
 * The tile colours as CSS variables. `light-dark()` follows the
 * `color-scheme` each theme sets in tokens.css, so one pair covers both themes.
 * Set on the element that paints the tile; `AgentMarkGlyph` reads `--mark-ink`.
 */
export function agentMarkVars(slug: string): CSSProperties {
  const { tone } = pixelMark(slug);
  // The Kortix tile (My Kortix, the starter `kortix` agent) follows the Kortix
  // tile rule: the page surface, never an inverted black tile (decisions.md
  // #8421). No hairline around it.
  if (tone.name === 'brand') {
    // No tile: the Kortix and My Kortix marks sit on the surface, with no box or edge.
    return { '--mark-tile': 'transparent', '--mark-ink': 'var(--foreground)' } as CSSProperties;
  }
  return {
    '--mark-tile': `light-dark(${tone.tile}, ${tone.tileDark})`,
    '--mark-ink': `light-dark(${tone.ink}, ${tone.inkDark})`,
  } as CSSProperties;
}

/**
 * The tile's boundary. None on any tile: the Kortix and My Kortix tiles drew
 * a hairline ring, and the mark reads on its own without one.
 */
export function agentMarkTileClass(_slug: string): string | undefined {
  return undefined;
}

/** The first row that holds a pixel and how many rows down to the last one. Paths are `Mx yhNv1h-Nz` runs. */
function inkedRows(path: string, dither: string | null | undefined, height: number): [number, number] {
  const ys = [...`${path}${dither ?? ''}`.matchAll(/M\d+ (\d+)/g)].map((match) => Number(match[1]));
  if (ys.length === 0) return [0, height];
  const top = Math.min(...ys);
  return [top, Math.max(...ys) + 1 - top];
}

/** The bare pixel figure, painted with `--mark-ink` from an ancestor. A 7 × 7
 *  mark fills `size`; a wider reserved grid (My Kortix's 12 × 10 symbol) keeps
 *  whole-pixel cells, `floor(size / 12)` px each. */
export function AgentMarkGlyph({ slug, size, trim = false }: { slug: string; size: AgentMarkSize; trim?: boolean }) {
  const mark = pixelMark(slug);
  const cell = mark.width === 7 ? size / 7 : Math.max(1, Math.floor(size / 12));
  // `trim`: only the rows that hold pixels, so a mark with an empty bottom row
  // centres on what is drawn, not on its reserved grid.
  const [top, rows] = trim ? inkedRows(mark.path, mark.ditherPath, mark.height) : [0, mark.height];
  return (
    <svg
      aria-hidden
      width={mark.width * cell}
      height={rows * cell}
      viewBox={`0 ${top} ${mark.width} ${rows}`}
      // Inline, so a host's `[&_svg]:size-4` default (menu rows) cannot rescale
      // the pixel grid off whole device pixels.
      style={{ width: mark.width * cell, height: rows * cell }}
      shapeRendering="crispEdges"
      className="shrink-0"
    >
      <path d={mark.path} className="fill-(--mark-ink)" />
      {mark.ditherPath ? (
        <path d={mark.ditherPath} className="fill-(--mark-ink)" opacity={0.5} />
      ) : null}
    </svg>
  );
}

/**
 * An agent's pixel mark on its tile — the agent's face wherever it appears:
 * pickers, rows, chips. Same slug, same mark (see `pixel-mark.ts`).
 */
export function AgentMark({
  slug,
  size = 14,
  tile = TILE[size],
  label,
  className,
  hint = true,
}: {
  slug: string;
  size?: AgentMarkSize;
  /** Tile edge in px, when the tile must match a neighbour's height. */
  tile?: number;
  /** The hover hint. Defaults to the agent's display name. */
  label?: string;
  className?: string;
  /** False: the control around the mark names the agent itself (the agent rail), so the mark has no hint of its own. */
  hint?: boolean;
}) {
  // A mark is a face, not a name: the hover hint says whose face it is.
  const mark = (
    <span
      aria-hidden
      data-slot="agent-mark"
      style={{ ...agentMarkVars(slug), width: tile, height: tile }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-(--mark-tile)',
        size >= 28 ? 'rounded-md' : 'rounded-sm',
        agentMarkTileClass(slug),
        className,
      )}
    >
      <AgentMarkGlyph slug={slug} size={size} />
    </span>
  );
  if (!hint) return mark;
  return (
    <Hint side="top" sideOffset={6} alignOffset={0} label={label ?? agentDisplayName(slug)}>
      {mark}
    </Hint>
  );
}

export { agentDisplayName } from '@kortix/shared';
