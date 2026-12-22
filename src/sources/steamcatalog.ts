import { KINDS, storeAsset, type StoreItem } from '../steam.ts';
import { pacedFetch, type PacedFetch } from './http.ts';

const QUERY_URL = 'https://api.steampowered.com/IStoreQueryService/Query/v1/';
const ITEMS_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
const PAGE_SIZE = 1000;
// Without a sort Steam shuffles the results on every call, and paging misses about a third of the games.
const SORT_BY_NAME = 1;

export interface SteamApp {
  appid: number;
  title: string;
  kind: string | null;
  windows: boolean;
  earlyAccess: boolean;
  isFree: boolean;
  releaseDate: string | null;
  steamScore: number | null;
  steamReviews: number | null;
  // null when Steam doesn't sell it on its own.
  price: number | null;
  regular: number | null;
  expiry: string | null;
  image: string | null;
  header: string | null;
}

export interface SteamCatalog {
  currency: string;
  // Every released game, a page at a time.
  scan(onPage?: (page: number, pages: number) => void): AsyncIterable<SteamApp[]>;
  // At most 100 apps per call, with their images.
  apps(appids: number[]): Promise<SteamApp[]>;
}

export interface CatalogItem extends StoreItem {
  is_free?: boolean;
  is_early_access?: boolean;
  release?: { steam_release_date?: number; is_early_access?: boolean };
  platforms?: { windows?: boolean };
  reviews?: { summary_filtered?: { review_count?: number; percent_positive?: number } };
  best_purchase_option?: {
    final_price_in_cents?: string;
    original_price_in_cents?: string;
    active_discounts?: { discount_end_date?: number }[];
  };
}

const isoDate = (seconds: number | undefined) => (seconds ? new Date(seconds * 1000).toISOString() : null);

export function toSteamApp(item: CatalogItem): SteamApp {
  const option = item.best_purchase_option;
  const price = option?.final_price_in_cents != null ? Number(option.final_price_in_cents) / 100 : null;
  const original = option?.original_price_in_cents;
  const reviews = item.reviews?.summary_filtered;
  return {
    appid: item.id,
    title: item.name ?? `App ${item.id}`,
    kind: item.type === undefined ? null : (KINDS[item.type] ?? 'other'),
    windows: !!item.platforms?.windows,
    earlyAccess: !!(item.is_early_access || item.release?.is_early_access),
    isFree: !!item.is_free,
    releaseDate: isoDate(item.release?.steam_release_date)?.slice(0, 10) ?? null,
    steamScore: reviews?.review_count ? (reviews.percent_positive ?? null) : null,
    steamReviews: reviews?.review_count ?? null,
    price,
    regular: original != null ? Number(original) / 100 : price,
    expiry: isoDate(option?.active_discounts?.[0]?.discount_end_date),
    image: storeAsset(item, 'small_capsule'),
    header: storeAsset(item, 'header'),
  };
}

const CURRENCIES: Record<string, string> = {
  au: 'AUD',
  br: 'BRL',
  ca: 'CAD',
  ch: 'CHF',
  gb: 'GBP',
  no: 'NOK',
  pl: 'PLN',
  us: 'USD',
};

export function createSteamCatalog(region: string, http?: PacedFetch): SteamCatalog {
  const steam = http ?? pacedFetch('steam catalog', 100);
  const context = { language: 'english', country_code: region === 'eu' ? 'DE' : region.toUpperCase() };
  const details = { include_reviews: true, include_platforms: true, include_release: true };

  async function call<T>(url: string, input: object) {
    const res = await steam.json<{ response: T }>(`${url}?input_json=${encodeURIComponent(JSON.stringify(input))}`);
    return res?.body.response;
  }

  return {
    currency: CURRENCIES[region] ?? 'EUR',

    async *scan(onPage) {
      for (let start = 0, total = 1; start < total; start += PAGE_SIZE) {
        const res = await call<{ metadata: { total_matching_records: number }; store_items?: CatalogItem[] }>(QUERY_URL, {
          query: {
            start,
            count: PAGE_SIZE,
            sort: SORT_BY_NAME,
            filters: { released_only: true, type_filters: { include_games: true } },
          },
          context,
          data_request: details,
        });
        if (!res?.store_items?.length) throw new Error(`Steam returned no games at ${start} of ${total}`);
        total = res.metadata.total_matching_records;
        onPage?.(start / PAGE_SIZE + 1, Math.ceil(total / PAGE_SIZE));
        yield res.store_items.filter((item) => item.success === 1).map(toSteamApp);
      }
    },

    async apps(appids) {
      const res = await call<{ store_items?: CatalogItem[] }>(ITEMS_URL, {
        ids: appids.map((appid) => ({ appid })),
        context,
        data_request: { ...details, include_assets: true },
      });
      return (res?.store_items ?? []).filter((item) => item.success === 1).map(toSteamApp);
    },
  };
}
