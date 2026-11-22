import type { EngineItem } from './engine.js';

/** A shuffled cycle of items, preserving skipped ties for later draws. */
export class ItemDeck {
  private remaining: EngineItem[] = [];

  constructor(private readonly items: EngineItem[], private readonly random: () => number) {}

  private refill(): void {
    const pending = new Set(this.remaining.map((item) => item.id));
    const fresh = this.items.filter((item) => !pending.has(item.id));
    for (let i = fresh.length - 1; i > 0; i -= 1) {
      const n = this.random();
      const j = Number.isFinite(n) ? Math.min(i, Math.max(0, Math.floor(n * (i + 1)))) : 0;
      [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
    }
    this.remaining.push(...fresh);
  }

  private draw(exclude?: EngineItem): EngineItem {
    const eligible = (item: EngineItem) => !exclude || (item.id !== exclude.id && item.value !== exclude.value);
    let index = this.remaining.findIndex(eligible);
    if (index < 0) {
      this.refill();
      index = this.remaining.findIndex(eligible);
    }
    if (index < 0) throw new Error('No comparable pair exists.');
    return this.remaining.splice(index, 1)[0];
  }

  pair(): { left: EngineItem; right: EngineItem } {
    const left = this.draw();
    return { left, right: this.draw(left) };
  }
}
