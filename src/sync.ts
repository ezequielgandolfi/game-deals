import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { refreshRates } from './rates.ts';
import type { DealSource } from './sources/types.ts';
import { syncProgress } from './status.ts';
import type { SteamLookup, SteamRequest } from './steam.ts';

// Hours of deals to ask for: the initial lookback the first time, otherwise since the last good sync plus an hour,
// so a deal found while that sync was running isn't missed.
export function lookbackHours(lastSync: string | null, initialDays: number, now = new Date()): number {
  if (!lastSync) return initialDays * 24;
  const hours = (now.getTime() - new Date(lastSync).getTime()) / 3_600_000;
  return Math.min(Math.ceil(hours) + 1, initialDays * 24);
}

// A rescan fetches the given days of deals and refreshes every game in them, fresh or not, e.g. after an update that
// collects new data. Resolves to whether the sync succeeded.
export async function syncOnce(
  config: Config,
  store: Store,
  source: DealSource,
  steam: SteamLookup,
  options: { rescanDays?: number } = {},
): Promise<boolean> {
  const runId = store.startSync(source.name);
  const rescan = !!options.rescanDays;
  syncProgress.start(options.rescanDays ?? null);
  let deals = 0;
  let stats = 0;
  try {
    const hours = rescan
      ? options.rescanDays! * 24
      : lookbackHours(store.lastSuccessfulSync(source.name), config.sync.initialLookbackDays);
    console.log(`[sync] ${rescan ? 'rescanning' : 'fetching'} ${source.name} deals from the last ${hours}h`);
    syncProgress.step('deals', null);
    const found = await source.fetchDeals(hours, (page, pages) => syncProgress.advance('deals', page, pages ?? undefined));
    for (const deal of found) store.saveDeal(deal);
    deals = found.length;
    console.log(`[sync] saved ${deals} deals`);

    await refreshRates(store, [...found.map((d) => d.currency), 'USD'], config.display.currency);

    await identifyGames(
      store,
      steam,
      store.gamesNeedingSteamInfo(
        found.map((d) => d.gameId),
        config.sync.statsMaxAgeDays,
        rescan,
      ),
    );

    const pending = store.gamesNeedingStats(
      found.map((d) => d.gameId),
      config.sync.statsMaxAgeDays,
      rescan,
    );
    if (pending.length) console.log(`[sync] loading stats for ${pending.length} games`);
    syncProgress.step('stats', pending.length);
    for await (const game of source.loadStats(pending)) {
      store.saveStats(game);
      syncProgress.advance('stats', ++stats);
      if (stats % 100 === 0) console.log(`[sync] stats ${stats}/${pending.length}`);
    }
    store.finishSync(runId, deals, stats, null);
    console.log(`[sync] done: ${deals} deals, ${stats} stats`);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.finishSync(runId, deals, stats, message);
    console.error(`[sync] failed: ${message}`);
    return false;
  } finally {
    syncProgress.finish();
  }
}

export interface RescanRequest {
  days: number;
  done(): void;
}

// Runs before the stats, so a Steam app found by title also gets its peak players. Steam being down doesn't fail the
// sync: unchecked games are retried next time.
async function identifyGames(store: Store, steam: SteamLookup, pending: SteamRequest[]) {
  syncProgress.step('steam', pending.length);
  if (!pending.length) return;
  console.log(`[sync] checking ${pending.length} games on Steam`);
  let done = 0;
  try {
    for await (const info of steam.identify(pending)) {
      store.saveSteamInfo(info);
      syncProgress.advance('steam', ++done);
      if (done % 100 === 0) console.log(`[sync] steam ${done}/${pending.length}`);
    }
  } catch (err) {
    console.warn(`[sync] steam lookup stopped after ${done} games: ${err instanceof Error ? err.message : err}`);
  }
}

// A requested rescan replaces the next syncs until one succeeds.
export function startScheduler(
  config: Config,
  store: Store,
  source: DealSource,
  steam: SteamLookup,
  rescan: RescanRequest | null = null,
) {
  const interval = config.sync.intervalMinutes * 60_000;
  const tick = async () => {
    const ok = await syncOnce(config, store, source, steam, { rescanDays: rescan?.days });
    if (ok && rescan) {
      rescan.done();
      rescan = null;
    }
    syncProgress.scheduled(new Date(Date.now() + interval));
    setTimeout(tick, interval);
  };
  void tick();
}
