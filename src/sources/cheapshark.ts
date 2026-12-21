import type { Config } from '../config.ts';
import { pacedFetch, type PacedFetch } from './http.ts';
import type { Deal, DealSource, GameStats, StatsRequest } from './types.ts';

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
}

interface CheapSharkStore {
  storeID: string;
  storeName: string;
}

interface SteamSpyApp {
  appid: number;
  ccu?: number;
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
  http?: { cheapshark: PacedFetch; steamspy: PacedFetch },
): DealSource {
  const headers = { 'User-Agent': config.userAgent };
  const api = http?.cheapshark ?? pacedFetch('cheapshark', config.requestsPerMinute, headers);
  // SteamSpy allows one request per second.
  const steamspy = http?.steamspy ?? pacedFetch('steamspy', 60, headers);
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
    peakLabel: "Yesterday's peak players (SteamSpy)",

    async fetchDeals(hours) {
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
          if (config.steamspy && appid) {
            const app = (await steamspy.json<SteamSpyApp>(`https://steamspy.com/api.php?request=appdetails&appid=${appid}`))
              ?.body;
            stats.peakPlayers = app?.appid === appid ? (app.ccu ?? null) : null;
          }
          yield stats;
        }
      }
    },
  };
}
