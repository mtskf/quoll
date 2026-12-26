/** A `Storage` whose writes a test can refuse, as a full one does. */
export class MemoryStorage implements Storage {
  readonly items = new Map<string, string>();
  refuses: (key: string, value: string) => boolean = () => false;
  writes = 0;

  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.writes++;
    if (this.refuses(key, value)) {
      throw new DOMException("full", "QuotaExceededError");
    }
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  clear(): void {
    this.items.clear();
  }
}
