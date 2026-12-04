/**
 * A per-process memo of immutable reads (the config version routes keep what
 * they read of a version): a least recently used map of promises, bounded by
 * entries AND by bytes.
 *
 * - An entry counts its bytes (`weigh`) once its load resolves; a load in
 *   flight counts as an entry of 0 bytes.
 * - A load that rejects, or whose value `keep` refuses, leaves the memo: the
 *   next request loads again.
 * - When either bound is passed, the least recently used entries leave first.
 *   A value heavier than the byte bound alone is never kept.
 * - A load settles on its own entry only: a key that was evicted and loaded
 *   again while the first load was in flight keeps the second load.
 */
export class VersionMemo<T> {
  private readonly entries = new Map<string, { value: Promise<T>; bytes: number }>();
  private kept = 0;

  constructor(
    private readonly bounds: { entries: number; bytes: number },
    private readonly weigh: (value: T) => number,
  ) {}

  /** The memoized value of `key`, else `load()`'s; `keep` decides whether a loaded value is kept (default: always). */
  get(key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    const entry = { value: load(), bytes: 0 };
    this.entries.set(key, entry);
    this.evict();
    entry.value.then(
      (value) => {
        if (this.entries.get(key) !== entry) return;
        let bytes = Number.POSITIVE_INFINITY;
        try {
          if (keep(value)) bytes = this.weigh(value);
        } catch {
          // A value it cannot weigh is not kept.
        }
        if (!(bytes <= this.bounds.bytes)) {
          this.entries.delete(key);
          return;
        }
        entry.bytes = bytes;
        this.kept += bytes;
        this.evict();
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry.value;
  }

  /** Entries kept or in flight. */
  get size(): number {
    return this.entries.size;
  }

  /** The bytes of the entries kept. */
  get bytes(): number {
    return this.kept;
  }

  /** Whether `key` is kept or in flight. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  clear(): void {
    this.entries.clear();
    this.kept = 0;
  }

  /** Least recently used first, until both bounds hold. */
  private evict(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.bounds.entries && this.kept <= this.bounds.bytes) return;
      this.entries.delete(key);
      this.kept -= entry.bytes;
    }
  }
}
