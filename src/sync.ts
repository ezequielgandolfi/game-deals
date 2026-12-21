import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { refreshRates } from './rates.ts';
import type { DealSource } from './sources/types.ts';

// Hours of deals to ask for: the initial lookback the first time, otherwise since the last good sync plus an hour,
// so a deal found while that sync was running isn't missed.
export function lookbackHours(lastSync: string | null, initialDays: number, now = new Date()): number {
  if (!lastSync) return initialDays * 24;
  const hours = (now.getTime() - new Date(lastSync).getTime()) / 3_600_000;
  return Math.min(Math.ceil(hours) + 1, initialDays * 24);
}

export async function syncOnce(config: Config, store: Store, source: DealSource) {
  const runId = store.startSync(source.name);
  let deals = 0;
  let stats = 0;
  try {
    const hours = lookbackHours(store.lastSuccessfulSync(source.name), config.sync.initialLookbackDays);
    console.log(`[sync] fetching ${source.name} deals from the last ${hours}h`);
    const found = await source.fetchDeals(hours);
    for (const deal of found) store.saveDeal(deal);
    deals = found.length;
    console.log(`[sync] saved ${deals} deals`);

    await refreshRates(store, [...found.map((d) => d.currency), 'USD'], config.display.currency);

    const pending = store.gamesNeedingStats(
      found.map((d) => d.gameId),
      config.sync.statsMaxAgeDays,
    );
    if (pending.length) console.log(`[sync] loading stats for ${pending.length} games`);
    for await (const game of source.loadStats(pending)) {
      store.saveStats(game);
      stats++;
      if (stats % 100 === 0) console.log(`[sync] stats ${stats}/${pending.length}`);
    }
    store.finishSync(runId, deals, stats, null);
    console.log(`[sync] done: ${deals} deals, ${stats} stats`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.finishSync(runId, deals, stats, message);
    console.error(`[sync] failed: ${message}`);
  }
}

export function startScheduler(config: Config, store: Store, source: DealSource) {
  const interval = config.sync.intervalMinutes * 60_000;
  const tick = async () => {
    await syncOnce(config, store, source);
    setTimeout(tick, interval);
  };
  void tick();
}
