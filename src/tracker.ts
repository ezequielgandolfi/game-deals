import type { Config } from './config.ts';
import { TRACKED, type Store } from './db.ts';
import { GG_BATCH, type GgDeals } from './sources/ggdeals.ts';
import type { PlayerSource } from './sources/players.ts';
import type { SteamApp, SteamCatalog } from './sources/steamcatalog.ts';
import type { GameStats, StatsRequest } from './sources/types.ts';
import { syncProgress } from './status.ts';

// Keeps the prices of well-ranked Steam games, and of every game the deal source found, up to date with GG.deals.
export interface Tracker {
  run(): Promise<void>;
  loadStats(games: StatsRequest[]): AsyncIterable<GameStats>;
}

export function createTracker(
  config: Config,
  store: Store,
  deps: { steam: SteamCatalog; gg: GgDeals; players: PlayerSource | null },
): Tracker {
  const { minSteamReviews, minSteamScore } = config.ranking;
  // A game without a price on Steam may still be sold elsewhere; only free-to-play ones are left out.
  const wanted = (app: SteamApp) =>
    app.kind === 'game' &&
    app.windows &&
    !app.earlyAccess &&
    !app.isFree &&
    (app.steamReviews ?? 0) >= minSteamReviews &&
    (app.steamScore ?? 0) >= minSteamScore;

  async function scanSteam() {
    syncProgress.step('scan', null);
    let games = 0;
    for await (const apps of deps.steam.scan((page, pages) => syncProgress.advance('scan', page, pages))) {
      store.saveSteamApps(apps, wanted);
      games += apps.length;
    }
    console.log(`[steam] scanned ${games} games`);
  }

  async function checkPrices() {
    const perRound = Math.floor(config.ggdeals.lookupsPerHour * Math.min(config.sync.intervalMinutes / 60, 1));
    const queue = store.priceQueue(perRound, config.ranking);
    syncProgress.step('prices', queue.length);
    let found = 0;
    for (let i = 0; i < queue.length; i += GG_BATCH) {
      const batch = queue.slice(i, i + GG_BATCH);
      const prices = await deps.gg.prices(batch);
      const other = [...prices.values()].find((p) => p.currency !== store.trackedCurrency);
      if (other) throw new Error(`GG.deals answered in ${other.currency} but Steam sells in ${store.trackedCurrency}`);
      await refreshApps(batch);
      store.transaction(() => {
        for (const appid of batch) if (store.savePriceCheck(appid, prices.get(appid) ?? null)) found++;
      });
      syncProgress.advance('prices', i + batch.length);
    }
    console.log(`[gg.deals] checked ${queue.length} games, ${found} new deals`);
  }

  // Images aren't in the scan, and neither are DLCs.
  async function refreshApps(appids: number[]) {
    try {
      store.saveSteamApps(await deps.steam.apps(appids), () => false);
    } catch (err) {
      console.warn(`[steam] couldn't load ${appids.length} games: ${message(err)}`);
    }
  }

  return {
    // A failing step keeps what's stored and is tried again next round.
    async run() {
      store.trackSourceGames();
      try {
        await scanSteam();
      } catch (err) {
        console.warn(`[steam] scan stopped: ${message(err)}`);
      }
      try {
        await checkPrices();
      } catch (err) {
        console.warn(`[gg.deals] price check stopped: ${message(err)}`);
      }
    },

    async *loadStats(games) {
      for (const { gameId, appid } of games) {
        const peak = deps.players && appid ? await deps.players.peak(appid) : null;
        yield peak ? { gameId, peakPlayers: peak.players, peakAt: peak.at } : { gameId };
      }
    },
  };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const isTracked = (gameId: string) => gameId.startsWith(TRACKED);
