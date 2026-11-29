export type LaneName = 'control' | 'standard' | 'heavy_acp';
const capacities: Record<LaneName, number> = { control: 20, standard: 10, heavy_acp: 3 };

export class Lanes {
  private active: Record<LaneName, number> = { control: 0, standard: 0, heavy_acp: 0 };
  private waiting: Record<LaneName, Array<() => void>> = { control: [], standard: [], heavy_acp: [] };
  snapshot(): Record<LaneName, { active: number; waiting: number; capacity: number }> {
    return Object.fromEntries((Object.keys(capacities) as LaneName[]).map((name) => [name, {
      active: this.active[name], waiting: this.waiting[name].length, capacity: capacities[name],
    }])) as Record<LaneName, { active: number; waiting: number; capacity: number }>;
  }
  async runInLane<T>(name: LaneName, task: () => Promise<T>): Promise<T> {
    if (this.active[name] >= capacities[name]) await new Promise<void>((resolve) => this.waiting[name].push(resolve));
    else this.active[name]++;
    try { return await task(); }
    finally {
      const next = this.waiting[name].shift();
      if (next) next(); // Transfer the occupied slot directly to the next waiter.
      else this.active[name]--;
    }
  }
}
