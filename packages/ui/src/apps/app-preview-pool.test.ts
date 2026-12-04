import { afterEach, beforeEach, expect, test } from 'bun:test';

/** Just enough DOM for the pool: elements that move, connect, load and count their loads. */
class FakeElement {
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  className = '';
  title = '';
  allow = '';
  tabIndex = 0;
  moves = 0;
  loads = 0;
  private source = '';
  constructor(readonly tag: string) {}
  get src() { return this.source; }
  set src(value: string) { this.source = value; this.loads += 1; }
  get isConnected(): boolean {
    return this === body || (this.parentElement?.isConnected ?? false);
  }
  appendChild(child: FakeElement) {
    const wasConnected = child.isConnected;
    child.remove();
    this.children.push(child);
    child.parentElement = this;
    if (child.tag !== 'iframe' || !this.isConnected) return;
    // HTML: a frame inserted with no src loads its initial about:blank and fires `load`.
    if (!child.source) child.listeners.get('load')?.();
    // A plain re-parent reloads a frame; moveBefore does not.
    else if (wasConnected) child.loads += 1;
  }
  cloneNode() {
    const copy = new FakeElement(this.tag);
    copy.dataset = { ...this.dataset };
    copy.attributes = new Map(this.attributes);
    return copy;
  }
  moveBefore(child: FakeElement) {
    child.remove();
    this.children.push(child);
    child.parentElement = this;
    child.moves += 1;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((node) => node !== this);
    this.parentElement = null;
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener); }
}

const body = new FakeElement('body');
const frames = () => {
  const all: FakeElement[] = [];
  const walk = (node: FakeElement) => { if (node.tag === 'iframe') all.push(node); node.children.forEach(walk); };
  walk(body);
  return all;
};

const saved = { HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement, Element: (globalThis as Record<string, unknown>).Element, document: (globalThis as Record<string, unknown>).document };
beforeEach(() => {
  Object.assign(globalThis, { HTMLIFrameElement: FakeElement, Element: FakeElement, document: { body, createElement: (tag: string) => new FakeElement(tag) } });
});
afterEach(async () => {
  const pool = await import('./app-preview-pool');
  pool.pruneFrames(new Set());
  // Other test files in this process must not see the fake DOM.
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[name];
    else (globalThis as Record<string, unknown>)[name] = value;
  }
});

const attributes = { title: 'App', sandbox: 'allow-scripts allow-same-origin', allow: 'clipboard-write' };
const card = { className: 'card', style: { width: '1280px' }, interactive: false };
const modal = { className: 'modal', style: {}, interactive: true };

test('a frame loads once, parks off screen, and moves between the card and the big view without reloading', async () => {
  const pool = await import('./app-preview-pool');
  expect(pool.framesKeepAlive()).toBe(true);
  pool.ensureFrame('a:1', 'https://a.example.test/?__kortix_access=one', attributes);
  const [frame] = frames() as [FakeElement];
  expect(frame.parentElement?.dataset.testid).toBe('app-preview-parking');
  expect(frame.loads).toBe(1);

  // A refetched session mints a new URL: it must not reload the App.
  pool.ensureFrame('a:1', 'https://a.example.test/?__kortix_access=two', attributes);
  expect(frame.src).toContain('access=one');

  const cardSlot = new FakeElement('div');
  const modalSlot = new FakeElement('div');
  body.appendChild(cardSlot);
  body.appendChild(modalSlot);
  const releaseCard = pool.claimFrame('a:1', cardSlot as unknown as HTMLElement, card);
  expect(frame.parentElement).toBe(cardSlot);
  expect(frame.className).toBe('card');
  expect(frame.attributes.get('aria-hidden')).toBe('true');

  const releaseModal = pool.claimFrame('a:1', modalSlot as unknown as HTMLElement, modal);
  expect(frame.parentElement).toBe(modalSlot);
  expect(frame.tabIndex).toBe(0);
  releaseModal();
  // Release parks synchronously, before React can remove the slot.
  await Promise.resolve();
  expect(frame.parentElement).toBe(cardSlot);
  releaseCard();
  await Promise.resolve();
  expect(frame.parentElement?.dataset.testid).toBe('app-preview-parking');

  expect(frame.moves).toBe(4);
  expect(frame.loads).toBe(1);
});

test('a remount parks synchronously before the next connected claim', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('e:1', 'https://e.example.test/', attributes);
  const frame = frames().find((node) => node.dataset.frameKey === 'e:1')!;
  const first = new FakeElement('div');
  const second = new FakeElement('div');
  body.appendChild(first);
  body.appendChild(second);
  const release = pool.claimFrame('e:1', first as unknown as HTMLElement, card);
  const moves = frame.moves;
  // React Strict Mode: the effect is cleaned up and set up again in the same commit.
  release();
  const again = pool.claimFrame('e:1', first as unknown as HTMLElement, card);
  await Promise.resolve();
  expect(frame.parentElement).toBe(first);
  expect(frame.moves).toBe(moves + 2);
  // Leaving a page for one that shows the same frame: straight from one slot to the other.
  again();
  const last = pool.claimFrame('e:1', second as unknown as HTMLElement, card);
  await Promise.resolve();
  expect(frame.parentElement).toBe(second);
  expect(frame.moves).toBe(moves + 4);
  last();
  await Promise.resolve();
});

test('a new frame stays loading until its App loads, not on the about:blank insert', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('d:1', 'https://d.example.test/', attributes);
  expect(pool.frameStatus('d:1')).toBe('loading');
  frames().find((node) => node.dataset.frameKey === 'd:1')!.listeners.get('load')!();
  expect(pool.frameStatus('d:1')).toBe('loaded');
});

test('Refresh loads the App again from a fresh URL; load events drive the status', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('b:1', 'https://b.example.test/?__kortix_access=one', attributes);
  const frame = frames().find((node) => node.dataset.frameKey === 'b:1')!;
  frame.listeners.get('load')!();
  pool.reloadFrame('b:1', 'https://b.example.test/?__kortix_access=fresh');
  // Same key, no remount: the preview's pending cycle starts again (useSlowPreview).
  expect(pool.frameStatus('b:1')).toBe('loading');
  expect(frame.src).toContain('access=fresh');
  expect(frame.loads).toBe(2);
});

test('prune drops frames of old releases unless a slot still shows them', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('c:1', 'https://c.example.test/', attributes);
  pool.ensureFrame('c:2', 'https://c.example.test/', attributes);
  const slot = new FakeElement('div');
  body.appendChild(slot);
  const release = pool.claimFrame('c:1', slot as unknown as HTMLElement, card);
  pool.pruneFrames(new Set(['c:2']));
  expect(frames().map((node) => node.dataset.frameKey).sort()).toEqual(['c:1', 'c:2']);
  release();
  await Promise.resolve();
  pool.pruneFrames(new Set(['c:2']));
  expect(frames().map((node) => node.dataset.frameKey)).toEqual(['c:2']);
});

test('route removal cannot disconnect a released frame before the next route claims it', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('navigation:1', 'https://navigation.example.test/', attributes);
  const frame = frames().find((node) => node.dataset.frameKey === 'navigation:1');
  const outgoing = new FakeElement('div');
  const incoming = new FakeElement('div');
  body.appendChild(outgoing);
  body.appendChild(incoming);
  const release = pool.claimFrame('navigation:1', outgoing as unknown as HTMLElement, card);
  release();
  // React removes the old route synchronously, before microtasks or the next layout effect.
  outgoing.remove();
  expect(frame?.isConnected).toBe(true);
  const releaseNext = pool.claimFrame('navigation:1', incoming as unknown as HTMLElement, modal);
  expect(frame?.parentElement).toBe(incoming);
  expect(frame?.loads).toBe(1);
  releaseNext();
});

test('authoritative removal disposes a claimed frame and release cannot resurrect it', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('revoked:1', 'https://revoked.example.test/', attributes);
  const slot = new FakeElement('div');
  body.appendChild(slot);
  const release = pool.claimFrame('revoked:1', slot as unknown as HTMLElement, modal);
  pool.pruneFrames(new Set(), key => key === 'revoked:1', true);
  expect(pool.frameStatus('revoked:1')).toBeNull();
  release();
  expect(frames().some(frame => frame.dataset.frameKey === 'revoked:1')).toBe(false);
});

test('a superseded claimed frame is disposed after its final release', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('obsolete:1', 'https://obsolete.example.test/', attributes);
  const slot = new FakeElement('div'); body.appendChild(slot);
  const release = pool.claimFrame('obsolete:1', slot as unknown as HTMLElement, card);
  pool.pruneFrames(new Set(), key => key === 'obsolete:1');
  release();
  expect(pool.frameStatus('obsolete:1')).toBeNull();
});

test('background refresh retains the visible document until its replacement has loaded', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('refresh:1', 'https://refresh.example.test/old', attributes);
  const original = frames().find(frame => frame.dataset.frameKey === 'refresh:1');
  const slot = new FakeElement('div'); body.appendChild(slot);
  const release = pool.claimFrame('refresh:1', slot as unknown as HTMLElement, modal);
  original?.listeners.get('load')?.();
  pool.reloadFrame('refresh:1', 'https://refresh.example.test/new', true);
  expect(original?.parentElement).toBe(slot);
  expect(original?.src).toBe('https://refresh.example.test/old');
  expect(pool.frameStatus('refresh:1')).toBe('loaded');
  const replacement = frames().find(frame => frame.src.endsWith('/new'));
  expect(replacement).toBeDefined();
  replacement?.listeners.get('load')?.();
  expect(replacement?.parentElement).toBe(slot);
  expect(original?.isConnected).toBe(false);
  pool.reloadFrame('refresh:1', 'https://refresh.example.test/manual');
  replacement?.listeners.get('load')?.();
  expect(pool.frameStatus('refresh:1')).toBe('loaded');
  pool.reloadFrame('refresh:1', 'https://refresh.example.test/pending', true);
  const cancelled = frames().find(frame => frame.src.endsWith('/pending'));
  pool.reloadFrame('refresh:1', 'https://refresh.example.test/latest');
  cancelled?.listeners.get('load')?.();
  expect(replacement?.src).toBe('https://refresh.example.test/latest');
  expect(cancelled?.isConnected).toBe(false);
  release();
});

test('unsupported fake DOM keeps legacy Apps behavior without requiring layout APIs', async () => {
  const pool = await import('./app-preview-pool');
  const moveBefore = FakeElement.prototype.moveBefore;
  // This fake intentionally has no ResizeObserver or geometry. Browser coverage below
  // exercises the stationary artifact path with the actual ArtifactFrame fixture.
  delete (FakeElement.prototype as Partial<FakeElement>).moveBefore;
  try {
    pool.ensureFrame('legacy:1', 'https://legacy.example.test/', attributes);
    const frame = frames().find(frame => frame.dataset.frameKey === 'legacy:1')!;
    const slot = new FakeElement('div'); body.appendChild(slot);
    const release = pool.claimFrame('legacy:1', slot as unknown as HTMLElement, modal);
    expect(frame.parentElement).toBe(slot);
    expect(frame.loads).toBe(2);
    release();
  } finally {
    FakeElement.prototype.moveBefore = moveBefore;
  }
});

test('fullscreen targets the live pooled document, not its route slot', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('artifact:fullscreen:current', 'https://fullscreen.example.test/', attributes);
  const frame = frames().find(frame => frame.dataset.frameKey === 'artifact:fullscreen:current');
  if (!frame) throw new Error('Missing pooled frame');
  const fullscreen: FakeElement[] = [];
  Object.assign(frame, { requestFullscreen: async () => { fullscreen.push(frame); } });
  const slot = document.createElement('div'); document.body.appendChild(slot);
  const release = pool.claimFrame('artifact:fullscreen:current', slot, modal);
  await pool.requestFrameFullscreen(slot);
  expect(fullscreen).toEqual([frame]);
  expect(frame.loads).toBe(1);
  const viewer = document.createElement('div'); document.body.appendChild(viewer);
  const releaseViewer = pool.claimFrame('artifact:fullscreen:current', viewer, modal);
  fullscreen.length = 0;
  await pool.requestFrameFullscreen(slot);
  expect(fullscreen).toEqual([]);
  await pool.requestFrameFullscreen(viewer);
  expect(fullscreen).toEqual([frame]);
  releaseViewer();
  release();
  fullscreen.length = 0;
  await pool.requestFrameFullscreen(slot);
  expect(fullscreen).toEqual([]);
});

test('claimed thumbnail dimensions belong to its canvas classes, not pool defaults', async () => {
  const pool = await import('./app-preview-pool');
  pool.ensureFrame('thumbnail:1', 'https://thumbnail.example.test/', attributes);
  const slot = new FakeElement('div'); body.appendChild(slot);
  const release = pool.claimFrame('thumbnail:1', slot as unknown as HTMLElement, {
    className: 'w-[400%] h-[400%] scale-25', style: {}, interactive: false,
  });
  const frame = frames().find(frame => frame.dataset.frameKey === 'thumbnail:1')!;
  // Fake styles do not implement cssText clearing, so inspect only dimensions
  // explicitly applied by the claimed placement through a fresh style object.
  frame.style = {};
  pool.restyleFrame('thumbnail:1', slot as unknown as HTMLElement, {
    className: 'w-[400%] h-[400%] scale-25', style: {}, interactive: false,
  });
  expect(frame.style.width).toBeUndefined();
  expect(frame.style.height).toBeUndefined();
  release();
});
