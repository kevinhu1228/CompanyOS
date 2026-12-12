/** Undo history for a deck as serialized HTML snapshots. Framework-free. */

export interface HistoryOptions {
  /** Maximum number of entries kept, the current one included. Default 200. */
  limit?: number;
  /** Clock in ms. Inject a fake clock in tests. */
  now?: () => number;
}

export interface PushOptions {
  /** Pushes with the same key less than 800 ms apart are one undo step (a drag, a typing run). */
  coalesce?: string;
  /**
   * The key joins the step after any pause (a scrub held still): only another key, an undo or
   * a push without a key ends it.
   */
  hold?: boolean;
}

export interface DeckHistory {
  current(): string;
  /** Label of the current entry: `external` for an agent or remote reload, else null. */
  label(): string | null;
  push(html: string, options?: PushOptions): void;
  /**
   * Push a reload from outside the editor as one undoable step labeled `external`. With `join`,
   * a step this call made with the same key, still the newest with nothing after it, is replaced:
   * every agent write of one Ask turn is one step.
   */
  markExternal(html: string, options?: { join?: string }): void;
  undo(): string | null;
  redo(): string | null;
  canUndo(): boolean;
  canRedo(): boolean;
  /**
   * Rewrite every entry with `fn` (a refused file leaves every step). Entries that became equal
   * to the one before merge into it, so no undo step is a no-op. True when anything changed.
   */
  rewrite(fn: (html: string) => string): boolean;
}

export const COALESCE_MS = 800;

interface Entry {
  html: string;
  source: 'external' | null;
  join?: string;
}

export function createHistory(initial: string, { limit = 200, now = Date.now }: HistoryOptions = {}): DeckHistory {
  const max = Math.max(1, limit);
  let entries: Entry[] = [{ html: initial, source: null }];
  let index = 0;
  // The key and time of the last coalescable push. Cleared by any other move.
  let lastKey: string | null = null;
  let lastAt = 0;

  const append = (entry: Entry) => {
    entries = entries.slice(0, index + 1);
    entries.push(entry);
    if (entries.length > max) entries = entries.slice(entries.length - max);
    index = entries.length - 1;
  };

  return {
    current: () => entries[index].html,
    label: () => entries[index].source,
    push(html, { coalesce, hold } = {}) {
      if (html === entries[index].html) return;
      const at = now();
      const recent = hold || at - lastAt < COALESCE_MS;
      if (coalesce && coalesce === lastKey && recent && index === entries.length - 1) {
        entries[index] = { html, source: null };
      } else {
        append({ html, source: null });
      }
      lastKey = coalesce ?? null;
      lastAt = at;
    },
    markExternal(html, { join } = {}) {
      lastKey = null;
      const at = entries[index];
      if (join && at.join === join && index === entries.length - 1 && index > 0) {
        entries[index] = { html, source: 'external', join };
        return;
      }
      if (html === at.html) return;
      append({ html, source: 'external', ...(join ? { join } : {}) });
    },
    undo() {
      lastKey = null;
      if (index === 0) return null;
      index -= 1;
      return entries[index].html;
    },
    redo() {
      lastKey = null;
      if (index >= entries.length - 1) return null;
      index += 1;
      return entries[index].html;
    },
    canUndo: () => index > 0,
    canRedo: () => index < entries.length - 1,
    rewrite(fn) {
      const mapped = entries.map((e) => ({ ...e, html: fn(e.html) }));
      if (mapped.every((e, i) => e.html === entries[i].html)) return false;
      const kept: Entry[] = [];
      let at = 0;
      mapped.forEach((e, i) => {
        if (!kept.length || kept[kept.length - 1].html !== e.html) kept.push(e);
        if (i === index) at = kept.length - 1;
      });
      entries = kept;
      index = at;
      lastKey = null;
      return true;
    },
  };
}
