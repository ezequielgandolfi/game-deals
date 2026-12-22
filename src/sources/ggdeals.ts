import type { Config } from '../config.ts';
import { pacedFetch, type PacedFetch } from './http.ts';

const PRICES_URL = 'https://api.gg.deals/v1/prices/by-steam-app-id/';
export const GG_BATCH = 100;

export interface GgPrice {
  // Lowest price now and ever in official stores; null when none sells it.
  price: number | null;
  low: number | null;
  currency: string;
  url: string;
}

export interface GgDeals {
  // At most GG_BATCH apps per call; apps GG.deals doesn't know are left out.
  prices(appids: number[]): Promise<Map<number, GgPrice>>;
}

interface Response {
  data: Record<
    string,
    { url: string; prices: { currentRetail: string | null; historicalRetail: string | null; currency: string } } | null
  >;
}

const amount = (value: string | null) => (value == null ? null : Number(value));

export function createGgDeals(config: Config['ggdeals'], http?: PacedFetch): GgDeals {
  // Limits count games, not calls: 100 a minute, so one full batch a minute.
  const api = http ?? pacedFetch('gg.deals', 1);
  return {
    async prices(appids) {
      const params = new URLSearchParams({ ids: appids.join(','), key: config.apiKey, region: config.region });
      const data = (await api.json<Response>(`${PRICES_URL}?${params}`))?.body.data ?? {};
      const found = new Map<number, GgPrice>();
      for (const [appid, game] of Object.entries(data)) {
        if (!game) continue;
        const { currentRetail, historicalRetail, currency } = game.prices;
        found.set(Number(appid), { price: amount(currentRetail), low: amount(historicalRetail), currency, url: game.url });
      }
      return found;
    },
  };
}
