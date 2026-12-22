import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { refreshRates } from './rates.ts';
import type { DealSource, GameStats } from './sources/types.ts';
import { syncProgress } from './status.ts';
import type { SteamLookup, SteamRequest } from './steam.ts';
import { isTracked, type Tracker } from './tracker.ts';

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
  options: { rescanDays?: number; tracker?: Tracker | null } = {},
): Promise<boolean> {
  const runId = store.startSync(source.name);
  const rescan = !!options.rescanDays;
  const { tracker } = options;
  syncProgress.start(options.rescanDays ?? null, !!tracker);
  let deals = 0;
  let stats = 0;
  let touched: string[] = [];
  let unlinked: SteamRequest[] = [];
  let error: string | null = null;
  const failed = (err: unknown) => {
    error ??= err instanceof Error ? err.message : String(err);
  };

  try {
    const hours = rescan
      ? options.rescanDays! * 24
      : lookbackHours(store.lastSuccessfulSync(source.name), config.sync.initialLookbackDays);
    console.log(`[sync] ${rescan ? 'rescanning' : 'fetching'} ${source.name} deals from the last ${hours}h`);
    syncProgress.step('deals', null);
    const found = await source.fetchDeals(hours, (page, pages) => syncProgress.advance('deals', page, pages ?? undefined));
    for (const deal of found) store.saveDeal(deal);
    deals = found.length;
    touched = found.map((d) => d.gameId);
    console.log(`[sync] saved ${deals} deals`);

    await refreshRates(store, [...found.map((d) => d.currency), 'USD'], config.display.currency);

    const unchecked = store.gamesNeedingSteamInfo(touched, config.sync.statsMaxAgeDays, rescan);
    unlinked = unchecked.filter((g) => g.appid == null);
    await identifyGames('steam', store, steam, unchecked.filter((g) => g.appid != null));
    if (tracker) store.requestPriceCheck(found);
  } catch (err) {
    failed(err);
  }

  if (tracker) await tracker.run();
  // One search per game, so it comes after the prices.
  await identifyGames('search', store, steam, unlinked);

  try {
    if (tracker) touched.push(...store.trackedIds(touched));
    const pending = store.gamesNeedingStats(touched, config.sync.statsMaxAgeDays, rescan);
    if (pending.length) console.log(`[sync] loading stats for ${pending.length} games`);
    syncProgress.step('stats', pending.length);
    const save = async (games: AsyncIterable<GameStats>) => {
      for await (const game of games) {
        store.saveStats(game);
        syncProgress.advance('stats', ++stats);
        if (stats % 100 === 0) console.log(`[sync] stats ${stats}/${pending.length}`);
      }
    };
    if (tracker) await save(tracker.loadStats(pending.filter((g) => isTracked(g.gameId))));
    await save(source.loadStats(pending.filter((g) => !isTracked(g.gameId))));
  } catch (err) {
    failed(err);
  }

  store.finishSync(runId, deals, stats, error);
  syncProgress.finish();
  if (error) console.error(`[sync] failed: ${error}`);
  else console.log(`[sync] done: ${deals} deals, ${stats} stats`);
  return !error;
}

export interface RescanRequest {
  days: number;
  done(): void;
}

// Runs before the stats, so a Steam app found by title also gets its peak players. Steam being down doesn't fail the
// sync: unchecked games are retried next time.
async function identifyGames(step: 'steam' | 'search', store: Store, steam: SteamLookup, pending: SteamRequest[]) {
  syncProgress.step(step, pending.length);
  if (!pending.length) return;
  console.log(`[sync] checking ${pending.length} games on Steam`);
  let done = 0;
  try {
    for await (const info of steam.identify(pending)) {
      store.saveSteamInfo(info);
      syncProgress.advance(step, ++done);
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
  tracker: Tracker | null = null,
) {
  const interval = config.sync.intervalMinutes * 60_000;
  const tick = async () => {
    const started = Date.now();
    const ok = await syncOnce(config, store, source, steam, { rescanDays: rescan?.days, tracker });
    if (ok && rescan) {
      rescan.done();
      rescan = null;
    }
    // A round can take a good part of the interval, which counts from its start.
    const wait = Math.max(started + interval - Date.now(), 60_000);
    syncProgress.scheduled(new Date(Date.now() + wait));
    setTimeout(tick, wait);
  };
  void tick();
}
