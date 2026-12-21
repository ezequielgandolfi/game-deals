import type { Config } from '../config.ts';
import { pacedFetch, type PacedFetch } from './http.ts';
import type { Deal, DealSource, GameStats, StatsRequest } from './types.ts';

const BASE_URL = 'https://api.isthereanydeal.com';
const PAGE_SIZE = 200;
const PREFIX = 'itad:';

interface Price {
  amount: number;
  currency: string;
}

export interface ItadDealItem {
  id: string;
  slug: string;
  title: string;
  type: string | null;
  assets?: { boxart?: string; banner300?: string };
  deal: {
    shop: { id: number; name: string };
    price: Price;
    regular: Price;
    cut: number;
    voucher: string | null;
    historyLow: Price | null;
    flag: 'H' | 'N' | 'S' | null;
    timestamp: string;
    expiry: string | null;
    url: string;
  };
}

interface DealsPage {
  nextOffset: number;
  hasMore: boolean;
  list: ItadDealItem[];
}

export interface ItadGameInfo {
  id: string;
  appid: number | null;
  releaseDate: string | null;
  earlyAccess: boolean;
  reviews: { score: number | null; source: string; count: number | null }[];
  players: { recent: number; day: number; week: number; peak: number } | null;
}

export function toDeal(item: ItadDealItem): Deal {
  const d = item.deal;
  return {
    gameId: PREFIX + item.id,
    title: item.title,
    slug: item.slug,
    image: item.assets?.banner300 ?? item.assets?.boxart ?? null,
    appid: null,
    shopId: d.shop.id,
    shopName: d.shop.name,
    price: d.price.amount,
    regular: d.regular.amount,
    currency: d.price.currency,
    cut: d.cut,
    voucher: d.voucher,
    flag: d.flag,
    foundAt: new Date(d.timestamp).toISOString(),
    expiry: d.expiry ? new Date(d.expiry).toISOString() : null,
    url: d.url,
    historyLow: d.historyLow ? { price: d.historyLow.amount, currency: d.historyLow.currency, at: null } : null,
  };
}

export function toStats(gameId: string, info: ItadGameInfo): GameStats {
  const review = (source: string) => info.reviews.find((r) => r.source === source);
  const steam = review('Steam');
  return {
    gameId,
    appid: info.appid,
    releaseDate: info.releaseDate,
    earlyAccess: info.earlyAccess,
    steamScore: steam?.score ?? null,
    steamReviews: steam?.count ?? null,
    metacritic: review('Metascore')?.score ?? null,
    peakPlayers: info.players?.peak ?? null,
  };
}

export function createItadSource(config: Config['itad'], http?: PacedFetch): DealSource {
  const api = http ?? pacedFetch('itad', config.requestsPerMinute, { 'ITAD-API-Key': config.apiKey });

  return {
    name: 'itad',
    peakLabel: 'All-time peak players',
    credits: [{ name: 'IsThereAnyDeal', url: 'https://isthereanydeal.com' }],

    async fetchDeals(hours, onPage) {
      const filter: Record<string, unknown> = { added: hours };
      if (config.drm.length) filter.drm = config.drm;
      if (config.types.length) filter.type = config.types;
      const deals: Deal[] = [];
      let offset = 0;
      for (;;) {
        const params = new URLSearchParams({
          country: config.country,
          offset: String(offset),
          limit: String(PAGE_SIZE),
          mature: String(config.mature),
          filter: JSON.stringify(filter),
        });
        if (config.shops.length) params.set('shops', config.shops.join(','));
        const page = (await api.json<DealsPage>(`${BASE_URL}/deals/v2?${params}`))?.body;
        if (!page) break;
        deals.push(...page.list.map(toDeal));
        onPage?.(offset / PAGE_SIZE + 1, null);
        if (!page.hasMore || page.list.length === 0) break;
        offset = page.nextOffset;
      }
      return deals;
    },

    async *loadStats(games: StatsRequest[]) {
      for (const { gameId } of games) {
        const info = await api.json<ItadGameInfo>(`${BASE_URL}/games/info/v2?id=${gameId.slice(PREFIX.length)}`);
        yield info ? toStats(gameId, info.body) : { gameId };
      }
    },
  };
}
