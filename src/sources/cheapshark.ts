import type { Config } from '../config.ts';
import { pacedFetch, type PacedFetch } from './http.ts';
import { createPlayerSource, type PlayerSource } from './players.ts';
import type { Deal, DealSource, GameStats, StatsRequest, StorePrice } from './types.ts';

const BASE_URL = 'https://www.cheapshark.com/api/1.0';
const PAGE_SIZE = 60;
const GAMES_PER_CALL = 25;
const MAX_AGE_HOURS = 2500;
const PREFIX = 'cs:';

export interface CheapSharkDeal {
  dealID: string;
  gameID: string;
  storeID: string;
  title: string;
  salePrice: string;
  normalPrice: string;
  savings: string;
  metacriticScore: string;
  steamRatingPercent: string;
  steamRatingCount: string;
  steamAppID: string | null;
  releaseDate: number;
  lastChange: number;
  thumb: string;
}

interface CheapSharkGame {
  cheapestPriceEver: { price: string; date: number } | null;
  deals?: { storeID: string; dealID: string; price: string; retailPrice: string; savings: string }[];
}

interface CheapSharkStore {
  storeID: string;
  storeName: string;
}

const positive = (value: string | number | null | undefined) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function toDeal(d: CheapSharkDeal, stores: Map<string, string>): Deal {
  const reviews = positive(d.steamRatingCount);
  return {
    gameId: PREFIX + d.gameID,
    title: d.title,
    slug: null,
    image: d.thumb || null,
    appid: positive(d.steamAppID),
    shopId: Number(d.storeID),
    shopName: stores.get(d.storeID) ?? `Store ${d.storeID}`,
    price: Number(d.salePrice),
    regular: Number(d.normalPrice),
    currency: 'USD',
    cut: Math.round(Number(d.savings)),
    voucher: null,
    flag: null,
    foundAt: new Date(d.lastChange * 1000).toISOString(),
    expiry: null,
    // CheapShark's terms ask for its redirect links to the stores; dealID comes URL-encoded.
    url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
    reviews: {
      steamScore: reviews ? positive(d.steamRatingPercent) : null,
      steamReviews: reviews,
      metacritic: positive(d.metacriticScore),
    },
    releaseDate: d.releaseDate > 0 ? new Date(d.releaseDate * 1000).toISOString().slice(0, 10) : null,
  };
}

export function createCheapSharkSource(
  config: Config['cheapshark'],
  deps?: { cheapshark: PacedFetch; players: PlayerSource | null; live?: PacedFetch },
): DealSource {
  const headers = { 'User-Agent': config.userAgent };
  const api = deps?.cheapshark ?? pacedFetch('cheapshark', config.requestsPerMinute, headers);
  const players = deps ? deps.players : createPlayerSource(config.players, config.userAgent);
  // Lookups for the pages get their own pace, so they don't queue behind a running sync.
  const live = deps?.live ?? pacedFetch('cheapshark', 60, headers);
  let stores: Map<string, string> | null = null;

  async function storeNames() {
    if (!stores) {
      const list = (await api.json<CheapSharkStore[]>(`${BASE_URL}/stores`))?.body ?? [];
      stores = new Map(list.map((s) => [s.storeID, s.storeName]));
    }
    return stores;
  }

  return {
    name: 'cheapshark',
    peakLabel: players?.label ?? 'Peak players',
    credits: [{ name: 'CheapShark', url: 'https://www.cheapshark.com' }, ...(players ? [players.credit] : [])],

    async fetchDeals(hours, onPage) {
      const names = await storeNames();
      const deals: Deal[] = [];
      for (let page = 0; ; page++) {
        const params = new URLSearchParams({
          sortBy: 'Recent',
          onSale: '1',
          maxAge: String(Math.min(Math.max(hours, 1), MAX_AGE_HOURS)),
          pageSize: String(PAGE_SIZE),
          pageNumber: String(page),
        });
        if (config.steamworksOnly) params.set('steamworks', '1');
        if (config.storeIds.length) params.set('storeID', config.storeIds.join(','));
        const res = await api.json<CheapSharkDeal[]>(`${BASE_URL}/deals?${params}`);
        const list = res?.body ?? [];
        deals.push(...list.map((d) => toDeal(d, names)));
        const pages = Number(res?.headers.get('x-total-page-count') ?? 0);
        onPage?.(page + 1, pages || null);
        if (list.length < PAGE_SIZE || page + 1 >= pages) break;
      }
      return deals;
    },

    async *loadStats(games: StatsRequest[]) {
      for (let i = 0; i < games.length; i += GAMES_PER_CALL) {
        const batch = games.slice(i, i + GAMES_PER_CALL);
        const ids = batch.map((g) => g.gameId.slice(PREFIX.length)).join(',');
        const found = (await api.json<Record<string, CheapSharkGame>>(`${BASE_URL}/games?ids=${ids}`))?.body ?? {};
        for (const { gameId, appid } of batch) {
          const low = found[gameId.slice(PREFIX.length)]?.cheapestPriceEver;
          const stats: GameStats = {
            gameId,
            historyLow: low ? { price: Number(low.price), currency: 'USD', at: new Date(low.date * 1000).toISOString() } : null,
          };
          if (players && appid) {
            const peak = await players.peak(appid);
            stats.peakPlayers = peak.players;
            stats.peakAt = peak.at;
          }
          yield stats;
        }
      }
    },

    async storePrices(gameId, appid) {
      let id = gameId.startsWith(PREFIX) ? gameId.slice(PREFIX.length) : null;
      if (!id && appid) id = (await live.json<{ gameID: string }[]>(`${BASE_URL}/games?steamAppID=${appid}`))?.body[0]?.gameID ?? null;
      if (!id) return null;
      const game = (await live.json<CheapSharkGame>(`${BASE_URL}/games?id=${id}`))?.body;
      if (!game?.deals) return null;
      const names = await storeNames();
      return game.deals
        .map(
          (d): StorePrice => ({
            shopName: names.get(d.storeID) ?? `Store ${d.storeID}`,
            price: Number(d.price),
            regular: Number(d.retailPrice),
            currency: 'USD',
            cut: Math.round(Number(d.savings)),
            url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
          }),
        )
        .sort((a, b) => a.price - b.price);
    },
  };
}
