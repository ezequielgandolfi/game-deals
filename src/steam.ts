import { pacedFetch, type PacedFetch } from './sources/http.ts';

const SEARCH_URL = 'https://store.steampowered.com/api/storesearch/';
const ITEMS_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
const ASSETS_URL = 'https://shared.fastly.steamstatic.com/store_item_assets/';
// Steam takes 100 apps per call, and a game can ask for two.
const GAMES_PER_CALL = 50;

// Steam's EStoreAppType values; anything not listed is stored as 'other'.
export const KINDS: Record<number, string> = { 0: 'game', 1: 'demo', 2: 'mod', 4: 'dlc', 6: 'software', 11: 'soundtrack', 13: 'tool' };

export interface SteamRequest {
  gameId: string;
  title: string;
  appid: number | null;
  // Another app the deal's thumbnail points to, and the deal's review count to tell which one is right.
  imageAppid?: number | null;
  reviews?: number | null;
}

export interface SteamInfo {
  gameId: string;
  appid: number | null;
  // null when Steam doesn't know the app, e.g. editions sold as packages.
  kind: string | null;
  baseAppid: number | null;
  baseTitle: string | null;
  // Landscape store image.
  header: string | null;
  // False when the deal is for something else sold under the app, e.g. a deluxe edition.
  sameTitle: boolean;
}

export interface SteamLookup {
  identify(games: SteamRequest[]): AsyncIterable<SteamInfo>;
}

export interface StoreItem {
  id: number;
  success: number;
  name?: string;
  type?: number;
  related_items?: { parent_appid?: number };
  assets?: { asset_url_format?: string; header?: string; small_capsule?: string };
  reviews?: { summary_filtered?: { review_count?: number } };
}

// CheapShark sometimes links a deal to another game with the same name, while its review data belongs to the right
// one. Compared as a ratio, since the deal's count can lag well behind a popular game's.
function closestAppid(game: SteamRequest & { appid: number }, found: Map<number, StoreItem>): number {
  const { appid, imageAppid, reviews } = game;
  if (!imageAppid || !reviews) return appid;
  const distance = (id: number) => {
    const item = found.get(id);
    if (item?.success !== 1) return null;
    return Math.abs(Math.log((item.reviews?.summary_filtered?.review_count ?? 0) + 1) - Math.log(reviews + 1));
  };
  const linked = distance(appid);
  const pictured = distance(imageAppid);
  return linked != null && pictured != null && pictured < linked ? imageAppid : appid;
}

export function storeAsset(item: StoreItem | undefined, name: 'header' | 'small_capsule') {
  const format = item?.assets?.asset_url_format;
  const file = item?.assets?.[name];
  return format && file ? ASSETS_URL + format.replace('${FILENAME}', file) : null;
}

export const normalizeTitle = (title: string) =>
  title
    .replace(/[®™©]/g, '')
    .replace(/&/g, ' and ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Stores drop apostrophes and hyphens ("Sorry Were Closed"), so spacing doesn't count.
const sameTitle = (a: string, b: string) =>
  normalizeTitle(a).replaceAll(' ', '') === normalizeTitle(b).replaceAll(' ', '');

export function titleMatches(title: string, search: string) {
  const words = normalizeTitle(search).split(' ').filter(Boolean);
  // Normalizing leaves nothing of titles in other alphabets.
  if (!words.length) return title.toLowerCase().includes(search.trim().toLowerCase());
  const compact = normalizeTitle(title).replaceAll(' ', '');
  return words.every((word) => compact.includes(word));
}

export function createSteamLookup(config: { requestsPerMinute: number }, http?: PacedFetch): SteamLookup {
  const steam = http ?? pacedFetch('steam', config.requestsPerMinute);

  async function items(appids: number[]): Promise<Map<number, StoreItem>> {
    const input = {
      ids: appids.map((appid) => ({ appid })),
      context: { language: 'english', country_code: 'US' },
      data_request: { include_related_items: true, include_assets: true, include_reviews: true },
    };
    const res = await steam.json<{ response: { store_items?: StoreItem[] } }>(
      `${ITEMS_URL}?input_json=${encodeURIComponent(JSON.stringify(input))}`,
    );
    return new Map((res?.body.response.store_items ?? []).map((item) => [item.id, item]));
  }

  // Steam's search trips over punctuation, so it gets the plain words. Only an exact title match counts, so an
  // edition or a sequel never borrows another app.
  async function search(title: string): Promise<number | null> {
    const wanted = normalizeTitle(title);
    const url = `${SEARCH_URL}?${new URLSearchParams({ term: wanted, cc: 'US', l: 'english' })}`;
    const res = await steam.json<{ items?: { type: string; id: number; name: string }[] }>(url);
    return res?.body.items?.find((i) => i.type === 'app' && normalizeTitle(i.name) === wanted)?.id ?? null;
  }

  async function* describe(games: (SteamRequest & { appid: number })[]): AsyncGenerator<SteamInfo> {
    for (let i = 0; i < games.length; i += GAMES_PER_CALL) {
      const batch = games.slice(i, i + GAMES_PER_CALL);
      const found = await items([
        ...new Set(batch.flatMap((g) => (g.imageAppid ? [g.appid, g.imageAppid] : [g.appid]))),
      ]);
      const parents = [...found.values()]
        .map((item) => item.related_items?.parent_appid)
        .filter((id): id is number => !!id && !found.has(id));
      const parentItems = parents.length ? await items([...new Set(parents)]) : new Map<number, StoreItem>();
      for (const game of batch) {
        const appid = closestAppid(game, found);
        const item = found.get(appid);
        const known = item?.success === 1 && item.type !== undefined;
        const baseAppid = known ? (item.related_items?.parent_appid ?? null) : null;
        yield {
          gameId: game.gameId,
          appid,
          kind: known ? (KINDS[item.type!] ?? 'other') : null,
          baseAppid,
          baseTitle: baseAppid ? ((found.get(baseAppid) ?? parentItems.get(baseAppid))?.name ?? null) : null,
          header: storeAsset(item, 'header'),
          sameTitle: known && sameTitle(game.title, item.name ?? ''),
        };
      }
    }
  }

  return {
    async *identify(games) {
      const linked = games.filter((g): g is SteamRequest & { appid: number } => g.appid != null);
      yield* describe(linked);

      const resolved: (SteamRequest & { appid: number })[] = [];
      for (const game of games.filter((g) => g.appid == null)) {
        const appid = await search(game.title);
        if (appid) resolved.push({ ...game, appid });
        else yield { gameId: game.gameId, appid: null, kind: null, baseAppid: null, baseTitle: null, header: null, sameTitle: false };
        if (resolved.length === GAMES_PER_CALL) yield* describe(resolved.splice(0));
      }
      yield* describe(resolved);
    },
  };
}
