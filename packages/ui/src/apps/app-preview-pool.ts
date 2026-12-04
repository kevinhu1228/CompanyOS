'use client';

/**
 * One live frame per App preview (and per artifact page), kept for as long as
 * the project is open.
 *
 * A card thumbnail and the big view used to each own an `<iframe>`, so every
 * page switch and every open loaded the App again. Here a frame is created
 * once (in the background, by `AppPreviewPool` in the project shell) and
 * parked off screen. A card or the big view CLAIMS it: the frame moves into
 * that slot with `Element.moveBefore`, which keeps the document alive. The
 * newest claim wins; releasing hands it back to the previous claim, else to
 * the parking lot. Release moves synchronously before React removes a route slot: deferring
 * until a microtask disconnects the iframe and destroys its document. Without `moveBefore`, artifacts use a stationary body portal; Apps retain
 * their legacy moving behavior.
 *
 * The frame's `src` is set once. A refetched access session mints a new URL
 * every few minutes; following it would reload the App each time. Only
 * `reloadFrame` (the Refresh button) sets it again.
 */

import { useSyncExternalStore } from 'react';

export type FrameStatus = 'loading' | 'loaded' | 'failed';

/** How a slot shows the frame: its class, inline style and whether it takes input. */
export interface FramePlacement {
  className: string;
  style: Partial<CSSStyleDeclaration>;
  interactive: boolean;
}

interface Entry {
  frame: HTMLIFrameElement;
  status: FrameStatus;
  claims: Array<{ slot: HTMLElement; placement: FramePlacement }>;
  portal?: { host: HTMLDivElement; sync: () => void; stop: () => void };
  obsolete?: boolean;
  replacement?: HTMLIFrameElement;
}

// Module scope on purpose: the frames outlive every component that shows them.
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let parking: HTMLDivElement | null = null;

/** True when a frame can move between slots without reloading. */
export function framesKeepAlive(): boolean {
  return typeof Element !== 'undefined' && 'moveBefore' in Element.prototype;
}

function notify() {
  for (const listener of listeners) listener();
}

/** The off-screen lot: the card viewport (PREVIEW_VIEWPORT_WIDTH x HEIGHT), so a parked App lays out as its card shows it. */
function parkingLot(): HTMLDivElement {
  if (parking?.isConnected) return parking;
  parking = document.createElement('div');
  parking.setAttribute('aria-hidden', 'true');
  parking.dataset.testid = 'app-preview-parking';
  parking.style.cssText = 'position:fixed;left:-20000px;top:0;width:1280px;height:720px;visibility:hidden;pointer-events:none;overflow:hidden;';
  document.body.appendChild(parking);
  return parking;
}

function move(target: HTMLElement, frame: HTMLIFrameElement) {
  if (frame.parentElement === target) return;
  const mover = target as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
  if (mover.moveBefore && frame.isConnected) {
    try {
      mover.moveBefore(frame, null);
      return;
    } catch {
      // Different documents or a detached slot: fall back to a plain move.
    }
  }
  const entry = entries.get(frame.dataset.frameKey ?? '');
  if (entry && frame.parentElement) { entry.status = 'loading'; notify(); }
  target.appendChild(frame);
}

/** Old engines must never disconnect an artifact document, even for one turn. */
function stationaryPortal(entry: Entry) {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;overflow:hidden;pointer-events:none;visibility:hidden;';
  document.body.appendChild(host);
  host.appendChild(entry.frame);
  let raf = 0;
  let observed: HTMLElement | undefined;
  const observer = new ResizeObserver(() => sync());
  const sync = () => {
    const claim = entry.claims.at(-1);
    const slot = claim?.slot;
    if (observed !== slot) {
      observer.disconnect();
      if (slot) observer.observe(slot);
      observed = slot;
    }
    let visible = !!slot?.isConnected;
    let opacity = 1;
    let zIndex = 'auto';
    let pointer = true;
    let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight;
    if (slot) {
      const rect = slot.getBoundingClientRect();
      Object.assign(host.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      visible &&= rect.width > 0 && rect.height > 0;
      for (let node: HTMLElement | null = slot; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        visible &&= !node.inert && !node.hidden && style.display !== 'none' && style.visibility === 'visible' && style.contentVisibility !== 'hidden';
        opacity *= Number(style.opacity);
        pointer &&= style.pointerEvents !== 'none';
        if (zIndex === 'auto' && style.zIndex !== 'auto') zIndex = style.zIndex;
        if (node !== slot) {
          const bounds = node.getBoundingClientRect();
          if (/(hidden|clip|auto|scroll)/.test(style.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
          if (/(hidden|clip|auto|scroll)/.test(style.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
        }
      }
      host.style.clipPath = `inset(${Math.max(0, top - rect.top)}px ${Math.max(0, rect.right - right)}px ${Math.max(0, rect.bottom - bottom)}px ${Math.max(0, left - rect.left)}px)`;
    }
    visible &&= opacity > 0;
    Object.assign(host.style, { visibility: visible ? 'visible' : 'hidden', opacity: String(opacity), zIndex });
    entry.frame.style.pointerEvents = visible && pointer && claim?.placement.interactive ? 'auto' : 'none';
    entry.frame.tabIndex = visible && claim?.placement.interactive ? 0 : -1;
  };
  // Track ancestor animations/visibility too: ResizeObserver alone sees neither.
  const tick = () => { sync(); raf = requestAnimationFrame(tick); };
  window.addEventListener('scroll', sync, true);
  window.addEventListener('resize', sync);
  raf = requestAnimationFrame(tick);
  return { host, sync, stop: () => {
    observer.disconnect();
    cancelAnimationFrame(raf);
    window.removeEventListener('scroll', sync, true);
    window.removeEventListener('resize', sync);
    host.remove();
  } };
}

function place(entry: Entry) {
  entry.claims = entry.claims.filter((claim) => claim.slot.isConnected);
  const top = entry.claims.at(-1);
  const { frame } = entry;
  if (!entry.portal && frame.dataset.frameKey?.startsWith('artifact:') && !framesKeepAlive()
    && typeof ResizeObserver !== 'undefined' && typeof requestAnimationFrame !== 'undefined') {
    entry.portal = stationaryPortal(entry);
  }
  if (!entry.portal) move(top?.slot ?? parkingLot(), frame);
  frame.className = top?.placement.className ?? '';
  frame.style.cssText = '';
  Object.assign(frame.style, top ? { border: '0', ...top.placement.style } : { width: '100%', height: '100%', border: '0' });
  const interactive = top?.placement.interactive ?? false;
  frame.tabIndex = interactive ? 0 : -1;
  if (interactive) frame.removeAttribute('aria-hidden');
  else frame.setAttribute('aria-hidden', 'true');
  entry.portal?.sync();
}

/** The frame for `key`, created (and parked) on first use with `url`. A later `url` is ignored. */
export function ensureFrame(
  key: string,
  url: string,
  attributes: { title: string; sandbox: string; allow: string; testid?: string; referrerPolicy?: ReferrerPolicy },
): void {
  if (entries.has(key)) return;
  const frame = document.createElement('iframe');
  frame.title = attributes.title;
  frame.setAttribute('sandbox', attributes.sandbox);
  frame.allow = attributes.allow;
  frame.dataset.testid = attributes.testid ?? 'app-live-preview';
  if (attributes.referrerPolicy) frame.referrerPolicy = attributes.referrerPolicy;
  frame.dataset.frameKey = key;
  const entry: Entry = { frame, status: 'loading', claims: [] };
  frame.addEventListener('load', () => {
    entry.status = 'loaded';
    notify();
  });
  frame.addEventListener('error', () => {
    entry.status = 'failed';
    notify();
  });
  entries.set(key, entry);
  // `src` before the first insert: a frame inserted without one loads
  // about:blank and fires `load`, which would mark the App loaded before it is.
  frame.src = url;
  place(entry);
  notify();
}

/** Show the frame in `slot`. Returns the release: the frame goes back to the previous claim. */
export function claimFrame(key: string, slot: HTMLElement, placement: FramePlacement): () => void {
  const entry = entries.get(key);
  if (!entry) return () => {};
  const claim = { slot, placement };
  entry.claims.push(claim);
  place(entry);
  return () => {
    entry.claims = entry.claims.filter((item) => item !== claim);
    if (entries.get(key) !== entry) return;
    if (entry.obsolete && entry.claims.length === 0) {
      entry.portal?.stop();
      entry.replacement?.remove();
      entry.frame.remove();
      entries.delete(key);
      notify();
    } else place(entry);
  };
}

/** Fullscreen the document a slot currently shows, including a buffered old revision or body portal. */
export function requestFrameFullscreen(slot: HTMLElement): Promise<void> | undefined {
  for (const entry of entries.values()) {
    if (entry.claims.at(-1)?.slot === slot) return entry.frame.requestFullscreen?.();
  }
}

/** Restyle the current claim of `slot` (a card's scale changes as it is measured). */
export function restyleFrame(key: string, slot: HTMLElement, placement: FramePlacement): void {
  const entry = entries.get(key);
  const claim = entry?.claims.find((item) => item.slot === slot);
  if (!entry || !claim) return;
  claim.placement = placement;
  if (entry.claims.at(-1) === claim) place(entry);
}

/** Load again; background refresh prepares a replacement before swapping a loaded document. */
export function reloadFrame(key: string, url: string, background = false): void {
  const entry = entries.get(key);
  if (!entry) return;
  if (background && entry.status === 'loaded' && (framesKeepAlive() || entry.portal)) {
    entry.replacement?.remove();
    const next = entry.frame.cloneNode(false);
    if (!(next instanceof HTMLIFrameElement)) return;
    entry.replacement = next;
    next.addEventListener('load', () => {
      if (entries.get(key) !== entry) return;
      if (entry.frame === next) { entry.status = 'loaded'; notify(); return; }
      if (entry.replacement !== next) return;
      const previous = entry.frame;
      const focused = previous.ownerDocument?.activeElement === previous;
      entry.frame = next;
      entry.replacement = undefined;
      place(entry);
      previous.remove();
      if (focused) next.focus({ preventScroll: true });
      notify();
    });
    next.addEventListener('error', () => {
      if (entry.frame === next) { entry.status = 'failed'; notify(); return; }
      next.remove();
      if (entry.replacement === next) entry.replacement = undefined;
    });
    next.src = url;
    // Stay connected in the stationary host, but never cover the old document
    // while loading. place() restores the claim's styles at the loaded swap.
    if (entry.portal) {
      next.style.visibility = 'hidden';
      next.style.position = 'absolute';
      next.style.pointerEvents = 'none';
      entry.portal.host.appendChild(next);
    }
    else parkingLot().appendChild(next);
    return;
  }
  entry.replacement?.remove();
  entry.replacement = undefined;
  entry.status = 'loading';
  entry.frame.src = url;
  notify();
}

/**
 * Drop every frame whose key is not in `keep` (a new release, a deleted App,
 * another project). `owns` limits the sweep to one kind of frame.
 */
export function pruneFrames(keep: Set<string>, owns: (key: string) => boolean = () => true, force = false): void {
  let changed = false;
  for (const [key, entry] of entries) {
    if (!owns(key) || keep.has(key)) continue;
    if (!force && entry.claims.length > 0) { entry.obsolete = true; continue; }
    entry.portal?.stop();
    entry.replacement?.remove();
    entry.frame.remove();
    entries.delete(key);
    changed = true;
  }
  if (changed) notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The frame's load status, or null before it exists. */
export function frameStatus(key: string): FrameStatus | null {
  return entries.get(key)?.status ?? null;
}

export function useFrameStatus(key: string): FrameStatus | null {
  return useSyncExternalStore(subscribe, () => frameStatus(key), () => null);
}

/** The key of an App's frame: one per release, so a deploy shows the new one. */
export function frameKey(app: { app_id: string; active_deployment_id: string | null }): string {
  return `${app.app_id}:${app.active_deployment_id ?? 'none'}`;
}
