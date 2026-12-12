// Size-bounded LRU cache keyed by payload weight (e.g. UTF-16 code units or
// bytes) rather than entry count, so large inputs cannot blow past the memory
// budget while small inputs keep high hit rates.

interface LruEntry<V> {
  value: V;
  weight: number;
}

export class SizeBoundedLru<K, V> {
  private readonly entries = new Map<K, LruEntry<V>>();
  private totalWeight = 0;
  readonly maxWeight: number;
  readonly maxEntryWeight: number;

  constructor(maxWeight: number, maxEntryWeight: number = maxWeight) {
    this.maxWeight = Math.max(1, Math.trunc(maxWeight));
    this.maxEntryWeight = Math.max(1, Math.min(Math.trunc(maxEntryWeight), this.maxWeight));
  }

  get size(): number {
    return this.entries.size;
  }

  get weight(): number {
    return this.totalWeight;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  set(key: K, value: V, weight: number): boolean {
    const normalizedWeight = Math.max(1, Math.trunc(weight));
    if (normalizedWeight > this.maxEntryWeight) return false;
    const existing = this.entries.get(key);
    if (existing) {
      this.totalWeight -= existing.weight;
      this.entries.delete(key);
    }
    while (this.totalWeight + normalizedWeight > this.maxWeight && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value as K;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalWeight -= oldest.weight;
    }
    this.entries.set(key, { value, weight: normalizedWeight });
    this.totalWeight += normalizedWeight;
    return true;
  }

  delete(key: K): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.totalWeight -= existing.weight;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalWeight = 0;
  }
}
