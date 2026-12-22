import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { converter } from '../src/rates.ts';
import { createCheapSharkSource, type CheapSharkDeal } from '../src/sources/cheapshark.ts';
import type { PacedFetch } from '../src/sources/http.ts';
import { steamCharts, steamSpy } from '../src/sources/players.ts';
import type { Deal, DealSource, GameStats } from '../src/sources/types.ts';
import { syncProgress } from '../src/status.ts';
import { createSteamLookup, type SteamInfo, type SteamLookup } from '../src/steam.ts';
import { lookbackHours, syncOnce } from '../src/sync.ts';

const config: Config = structuredClone(defaults);
config.display.currency = 'USD';

function deal(gameId: string, title: string, foundAt: string, reviews: Deal['reviews'], appid: number | null = null): Deal {
  return {
    gameId,
    title,
    slug: null,
    image: null,
    appid,
    shopId: 1,
    shopName: 'Steam',
    price: 5,
    regular: 50,
    currency: 'USD',
    cut: 90,
    voucher: null,
    flag: null,
    foundAt,
    expiry: null,
    url: 'https://example.test/deal',
    reviews,
  };
}

function fakeSource(deals: Deal[], stats: Record<string, GameStats> = {}) {
  const calls = { hours: [] as number[], stats: [] as string[] };
  const source: DealSource = {
    name: 'cheapshark',
    peakLabel: 'peak',
    credits: [],
    async fetchDeals(hours) {
      calls.hours.push(hours);
      return deals;
    },
    async *loadStats(games) {
      for (const g of games) {
        calls.stats.push(g.gameId);
        yield stats[g.gameId] ?? { gameId: g.gameId };
      }
    },
  };
  return { source, calls };
}

function fakeSteam(kinds: Record<string, Partial<SteamInfo>> = {}, checked: string[] = []): SteamLookup {
  return {
    async *identify(games) {
      for (const g of games) {
        checked.push(g.gameId);
        yield { gameId: g.gameId, appid: g.appid, kind: 'game', baseAppid: null, baseTitle: null, header: 'header.jpg', sameTitle: true, ...kinds[g.gameId] };
      }
    },
  };
}

const list = (store: Store, options: Partial<Parameters<Store['listDeals']>[0]> = {}) =>
  store
    .listDeals({ ranking: config.ranking, goodOnly: false, showHidden: false, waitlistOnly: false, limit: 50, offset: 0, ...options })
    .rows.map((r) => r.title);

test('lookback covers the initial window, then the time since the last sync', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(lookbackHours(null, 7, now), 168);
  assert.equal(lookbackHours('2026-12-21T10:30:00Z', 7, now), 3);
  assert.equal(lookbackHours('2026-11-01T00:00:00Z', 7, now), 168);
});

test('sync stores deals and stats, and good ranked keeps only well known games', async () => {
  const store = new Store(':memory:');
  const { source, calls } = fakeSource(
    [
      deal('cs:1', 'Known Good', '2026-12-21T10:00:00.000Z', { steamScore: 92, steamReviews: 50_000, metacritic: 88 }),
      deal('cs:2', 'Few Reviews', '2026-12-21T09:00:00.000Z', { steamScore: 98, steamReviews: 40, metacritic: null }),
      deal('cs:3', 'Bad Metascore', '2026-12-21T08:00:00.000Z', { steamScore: 80, steamReviews: 5_000, metacritic: 55 }),
      deal('cs:4', 'No Metascore', '2026-12-21T07:00:00.000Z', { steamScore: 85, steamReviews: 3_000, metacritic: null }),
      deal('cs:5', 'Loved DLC', '2026-12-21T06:00:00.000Z', { steamScore: 95, steamReviews: 9_000, metacritic: null }, 99),
    ],
    {
      'cs:1': { gameId: 'cs:1', peakPlayers: 40_000, historyLow: { price: 4, currency: 'USD', at: '2025-03-01T00:00:00Z' } },
      'cs:4': { gameId: 'cs:4', peakPlayers: 900 },
    },
  );

  await syncOnce(config, store, source, fakeSteam({ 'cs:5': { kind: 'dlc', baseAppid: 98, baseTitle: 'Base Game' } }));

  assert.deepEqual(calls.hours, [168]);
  assert.equal(calls.stats.length, 5);
  assert.deepEqual(list(store), ['Known Good', 'Few Reviews', 'Bad Metascore', 'No Metascore', 'Loved DLC']);
  assert.deepEqual(list(store, { goodOnly: true }), ['Known Good', 'No Metascore']);
  assert.deepEqual(list(store, { goodOnly: true, ranking: { ...config.ranking, requireMetacritic: true } }), ['Known Good']);
  assert.deepEqual(list(store, { goodOnly: true, ranking: { ...config.ranking, minPeakPlayers: 1_000 } }), ['Known Good']);

  const [top] = store.listDeals({ ranking: config.ranking, goodOnly: true, showHidden: false, waitlistOnly: false, limit: 1, offset: 0 }).rows;
  assert.equal(top!.steam_score, 92);
  assert.equal(top!.history_low, 4);
  assert.equal(top!.history_low_at, '2025-03-01T00:00:00Z');

  store.setFlag('cs:1', 'hidden', true);
  store.setFlag('cs:4', 'waitlisted', true);
  assert.deepEqual(list(store, { goodOnly: true }), ['No Metascore']);
  assert.deepEqual(list(store, { showHidden: true, waitlistOnly: true }), ['No Metascore']);
});

test('a later sync asks only for recent deals and skips games whose stats are fresh', async () => {
  const store = new Store(':memory:');
  const reviews = { steamScore: 92, steamReviews: 50_000, metacritic: 88 };
  const steam = fakeSteam();
  await syncOnce(config, store, fakeSource([deal('cs:1', 'Known Good', '2026-12-21T10:00:00.000Z', reviews)]).source, steam);

  const newer = deal('cs:1', 'Known Good', '2026-12-21T11:00:00.000Z', reviews);
  newer.price = 3;
  const second = fakeSource([newer]);
  await syncOnce(config, store, second.source, steam);

  assert.ok(second.calls.hours[0]! <= 2);
  assert.equal(second.calls.stats.length, 0);
  const rows = store.listDeals({ ranking: config.ranking, goodOnly: false, showHidden: false, waitlistOnly: false, limit: 50, offset: 0 }).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.price, 3);
});

test('Steam is only asked about games with a deal in the sync, and once per game', async () => {
  const store = new Store(':memory:');
  const reviews = { steamScore: 92, steamReviews: 50_000, metacritic: 88 };
  store.saveDeal(deal('cs:1', 'Old Game', '2026-12-01T10:00:00.000Z', reviews));
  store.saveDeal(deal('cs:2', 'Old Game Back On Sale', '2026-12-01T10:00:00.000Z', reviews));

  const checked: string[] = [];
  const steam = fakeSteam({ 'cs:2': { kind: 'dlc' } }, checked);
  const sale = (price: number) => {
    const d = deal('cs:2', 'Old Game Back On Sale', '2026-12-21T10:00:00.000Z', reviews);
    d.price = price;
    return d;
  };
  await syncOnce(config, store, fakeSource([sale(4)]).source, steam);
  await syncOnce(config, store, fakeSource([sale(3)]).source, steam);

  assert.deepEqual(checked, ['cs:2']);
  assert.deepEqual(list(store, { goodOnly: true }), ['Old Game']);
});

test('a rescan refetches the given days and refreshes every game in them, fresh or not', async () => {
  const store = new Store(':memory:');
  const reviews = { steamScore: 92, steamReviews: 50_000, metacritic: 88 };
  const checked: string[] = [];
  const steam = fakeSteam({}, checked);
  const deals = [deal('cs:1', 'Known Good', '2026-12-21T10:00:00.000Z', reviews)];
  await syncOnce(config, store, fakeSource(deals).source, steam);

  const rescan = fakeSource(deals);
  assert.equal(await syncOnce(config, store, rescan.source, steam, { rescanDays: 30 }), true);

  assert.deepEqual(rescan.calls.hours, [720]);
  assert.deepEqual(rescan.calls.stats, ['cs:1']);
  assert.deepEqual(checked, ['cs:1', 'cs:1']);
});

test('hidden and waitlisted flags follow the Steam app to a game from another source', () => {
  const store = new Store(':memory:');
  store.saveDeal(deal('cs:1', 'Shared Game', '2026-12-20T10:00:00.000Z', undefined, 21130));
  store.setFlag('cs:1', 'hidden', true);
  store.setFlag('cs:1', 'waitlisted', true);

  const fromItad = deal('itad:0000', 'Shared Game', '2026-12-21T10:00:00.000Z', undefined);
  fromItad.currency = 'CAD';
  store.saveDeal(fromItad);
  store.saveStats({ gameId: 'itad:0000', appid: 21130 });

  const game = store.db.prepare('SELECT hidden_at, waitlisted_at FROM games WHERE id = ?').get('itad:0000') as {
    hidden_at: string | null;
    waitlisted_at: string | null;
  };
  assert.ok(game.hidden_at);
  assert.ok(game.waitlisted_at);
});

test('prices in another currency are converted with the stored rate', () => {
  const store = new Store(':memory:');
  store.saveRate('USD', 'CAD', 1.44);
  const convert = converter(store, 'CAD');
  assert.deepEqual(convert(10, 'USD'), { amount: 14.399999999999999, currency: 'CAD', converted: true });
  assert.deepEqual(convert(10, 'CAD'), { amount: 10, currency: 'CAD', converted: false });
  assert.deepEqual(convert(10, 'EUR'), { amount: 10, currency: 'EUR', converted: false });
});

function fakeFetch(responses: (url: string) => { body: unknown; headers?: Record<string, string> } | null) {
  const urls: string[] = [];
  const http: PacedFetch = {
    async json<T>(url: string) {
      urls.push(url);
      const res = responses(url);
      return res ? { body: res.body as T, headers: new Headers(res.headers) } : null;
    },
  };
  return { http, urls };
}

const csDeal = (n: number): CheapSharkDeal => ({
  dealID: `deal%2B${n}`,
  gameID: String(n),
  storeID: '3',
  title: `Game ${n}`,
  salePrice: '4.99',
  normalPrice: '19.99',
  savings: '75.037519',
  metacriticScore: n === 1 ? '0' : '81',
  steamRatingPercent: '90',
  steamRatingCount: n === 1 ? '0' : '12000',
  steamAppID: n === 1 ? null : String(1000 + n),
  releaseDate: 1364169600,
  lastChange: 1797885603,
  thumb: 'https://example.test/thumb.jpg',
});

test('CheapShark deals are paged, mapped and linked through CheapShark', async () => {
  const pages = [Array.from({ length: 60 }, (_, i) => csDeal(i + 1)), [csDeal(61)]];
  const cs = fakeFetch((url) => {
    if (url.endsWith('/stores')) return { body: [{ storeID: '3', storeName: 'GreenManGaming' }] };
    const page = Number(new URL(url).searchParams.get('pageNumber'));
    return { body: pages[page] ?? [], headers: { 'x-total-page-count': '2' } };
  });
  const source = createCheapSharkSource(defaults.cheapshark, { cheapshark: cs.http, players: null });

  const deals = await source.fetchDeals(5);

  assert.equal(deals.length, 61);
  const query = new URL(cs.urls[1]!).searchParams;
  assert.equal(query.get('sortBy'), 'Recent');
  assert.equal(query.get('maxAge'), '5');
  assert.equal(query.get('steamworks'), '1');
  assert.equal(query.get('onSale'), '1');
  assert.deepEqual(deals[1], {
    gameId: 'cs:2',
    title: 'Game 2',
    slug: null,
    image: 'https://example.test/thumb.jpg',
    appid: 1002,
    shopId: 3,
    shopName: 'GreenManGaming',
    price: 4.99,
    regular: 19.99,
    currency: 'USD',
    cut: 75,
    voucher: null,
    flag: null,
    foundAt: new Date(1797885603 * 1000).toISOString(),
    expiry: null,
    url: 'https://www.cheapshark.com/redirect?dealID=deal%2B2',
    reviews: { steamScore: 90, steamReviews: 12000, metacritic: 81 },
    releaseDate: '2013-03-25',
  });
  assert.deepEqual(deals[0]!.reviews, { steamScore: null, steamReviews: null, metacritic: null });
  assert.equal(deals[0]!.appid, null);
});

test('CheapShark stats bring the historical low and the all-time peak from SteamCharts', async () => {
  const cs = fakeFetch(() => ({
    body: { '7': { cheapestPriceEver: { price: '3.99', date: 1543028665 } }, '8': { cheapestPriceEver: null } },
  }));
  const charts = fakeFetch(() => ({ body: [[1517443200000, 3], [1543622400000, 4013], [1546300800000, null], [1797889664000, 38]] }));
  const source = createCheapSharkSource(defaults.cheapshark, { cheapshark: cs.http, players: steamCharts(charts.http) });

  const stats: GameStats[] = [];
  for await (const s of source.loadStats([{ gameId: 'cs:7', appid: 21130 }, { gameId: 'cs:8', appid: null }])) stats.push(s);

  assert.equal(cs.urls.length, 1);
  assert.match(cs.urls[0]!, /games\?ids=7,8$/);
  assert.deepEqual(charts.urls, ['https://steamcharts.com/app/21130/chart-data.json']);
  assert.deepEqual(stats, [
    {
      gameId: 'cs:7',
      historyLow: { price: 3.99, currency: 'USD', at: new Date(1543028665 * 1000).toISOString() },
      peakPlayers: 4013,
      peakAt: '2018-12-01T00:00:00.000Z',
    },
    { gameId: 'cs:8', historyLow: null },
  ]);
});

test('SteamSpy peak players are yesterday\'s peak, and only for the app asked about', async () => {
  const spy = fakeFetch((url) => ({ body: { appid: Number(new URL(url).searchParams.get('appid')) % 1000, ccu: 151 } }));
  assert.deepEqual(await steamSpy(spy.http).peak(21), { players: 151, at: null });
  assert.deepEqual(await steamSpy(spy.http).peak(21130), { players: null, at: null });
});

test('Steam marks DLCs with their base game, finding the app by exact title when the deal has none', async () => {
  const searches: string[] = [];
  const steam = fakeFetch((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/storesearch/')) {
      const term = u.searchParams.get('term')!;
      searches.push(term);
      const items = [
        { type: 'app', id: 1088000, name: 'Mutant Year Zero: Seed of Evil' },
        { type: 'app', id: 2008610, name: 'Guild Wars 2® End of Dragons™ Expansion' },
        { type: 'app', id: 2311920, name: 'Crusader Kings III: Tours & Tournaments' },
      ];
      return { body: { items } };
    }
    const ids = (JSON.parse(u.searchParams.get('input_json')!).ids as { appid: number }[]).map((i) => i.appid);
    const known: Record<number, object> = {
      760060: {
        success: 1,
        type: 0,
        name: 'Mutant Year Zero: Road to Eden',
        assets: { asset_url_format: 'steam/apps/760060/${FILENAME}?t=1', header: 'abc/header.jpg' },
      },
      1088000: { success: 1, type: 4, name: 'Mutant Year Zero: Seed of Evil', related_items: { parent_appid: 760060 } },
      2008610: { success: 1, type: 4, name: 'Guild Wars 2® End of Dragons® Expansion', related_items: { parent_appid: 1284210 } },
      1284210: { success: 1, type: 0, name: 'Guild Wars 2' },
      2311920: { success: 1, type: 4, name: 'Crusader Kings III: Tours & Tournaments', related_items: { parent_appid: 1158310 } },
      1158310: { success: 1, type: 0, name: 'Crusader Kings III' },
    };
    return { body: { response: { store_items: ids.map((id) => ({ id, success: 15, ...known[id] })) } } };
  });
  const lookup = createSteamLookup({ requestsPerMinute: 60 }, steam.http);

  const infos: SteamInfo[] = [];
  for await (const info of lookup.identify([
    { gameId: 'cs:1', title: 'Mutant Year Zero: Road to Eden', appid: 760060 },
    { gameId: 'cs:2', title: 'Mutant Year Zero: Seed of Evil', appid: null },
    { gameId: 'cs:3', title: 'Guild Wars 2: End of Dragons Expansion', appid: null },
    { gameId: 'cs:4', title: 'Mutant Year Zero: Road to Eden - Deluxe Edition', appid: null },
    { gameId: 'cs:6', title: 'Crusader Kings III: Tours and Tournaments', appid: null },
    { gameId: 'cs:5', title: 'Some Bundle', appid: 1898 },
  ])) {
    infos.push(info);
  }

  assert.equal(searches.length, 4);
  assert.ok(searches.includes('crusader kings iii tours and tournaments'));
  assert.deepEqual(
    infos.sort((a, b) => a.gameId.localeCompare(b.gameId)),
    [
      {
        gameId: 'cs:1',
        appid: 760060,
        kind: 'game',
        baseAppid: null,
        baseTitle: null,
        header: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/760060/abc/header.jpg?t=1',
        sameTitle: true,
      },
      { gameId: 'cs:2', appid: 1088000, kind: 'dlc', baseAppid: 760060, baseTitle: 'Mutant Year Zero: Road to Eden', header: null, sameTitle: true },
      { gameId: 'cs:3', appid: 2008610, kind: 'dlc', baseAppid: 1284210, baseTitle: 'Guild Wars 2', header: null, sameTitle: true },
      { gameId: 'cs:4', appid: null, kind: null, baseAppid: null, baseTitle: null, header: null, sameTitle: false },
      { gameId: 'cs:5', appid: 1898, kind: null, baseAppid: null, baseTitle: null, header: null, sameTitle: false },
      { gameId: 'cs:6', appid: 2311920, kind: 'dlc', baseAppid: 1158310, baseTitle: 'Crusader Kings III', header: null, sameTitle: true },
    ],
  );
});

test('a sync reports each step and how far it got', async () => {
  const store = new Store(':memory:');
  const reviews = { steamScore: 92, steamReviews: 50_000, metacritic: 88 };
  const deals = [deal('cs:1', 'One', '2026-12-21T10:00:00.000Z', reviews), deal('cs:2', 'Two', '2026-12-21T10:00:00.000Z', reviews, 2)];
  await syncOnce(config, store, fakeSource(deals).source, fakeSteam({}, []), { rescanDays: 3 });

  const progress = syncProgress.snapshot();
  assert.equal(progress.running, false);
  assert.equal(progress.rescanDays, 3);
  assert.deepEqual(progress.steps.steam, { state: 'done', done: 1, total: 1 });
  assert.deepEqual(progress.steps.search, { state: 'done', done: 1, total: 1 });
  assert.deepEqual(progress.steps.stats, { state: 'done', done: 2, total: 2 });
});

test('game details bring the lowest recorded prices per window', () => {
  const store = new Store(':memory:');
  const now = new Date('2026-12-21T12:00:00.000Z');
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  for (const [daysAgo, price] of [
    [200, 3],
    [60, 4],
    [10, 6],
    [1, 8],
  ] as const) {
    store.saveDeal({ ...deal('cs:1', 'Game', at(daysAgo), undefined), price });
  }

  const details = store.gameDetails('cs:1', now)!;

  assert.equal(details.row.price, 8);
  assert.deepEqual([details.lows[30]?.price, details.lows[90]?.price, details.lows[365]?.price], [6, 4, 3]);
  assert.equal(details.trackedSince, at(200));
  assert.equal(store.gameDetails('cs:2', now), null);
});

test('CheapShark store prices list every store, cheapest first, through its redirect links', async () => {
  const { http: live, urls } = fakeFetch((url) =>
    url.endsWith('/stores')
      ? { body: [{ storeID: '1', storeName: 'Steam' }, { storeID: '7', storeName: 'GOG' }] }
      : {
          body: {
            deals: [
              { storeID: '1', dealID: 'a%3D', price: '9.99', retailPrice: '19.99', savings: '50.02' },
              { storeID: '7', dealID: 'b%3D', price: '7.49', retailPrice: '19.99', savings: '62.53' },
            ],
          },
        },
  );
  const source = createCheapSharkSource(config.cheapshark, { cheapshark: live, players: null, live });

  const prices = await source.storePrices!('cs:612', null);

  assert.ok(urls.some((u) => u.endsWith('/games?id=612')));
  assert.deepEqual(prices, [
    { shopName: 'GOG', price: 7.49, regular: 19.99, currency: 'USD', cut: 63, url: 'https://www.cheapshark.com/redirect?dealID=b%3D' },
    { shopName: 'Steam', price: 9.99, regular: 19.99, currency: 'USD', cut: 50, url: 'https://www.cheapshark.com/redirect?dealID=a%3D' },
  ]);
  assert.equal(await source.storePrices!('itad:abc', null), null);
});

test('a deal linked to a namesake moves to the app its thumbnail and reviews point to, and stays there', async () => {
  const store = new Store(':memory:');
  const image = (appid: number) => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/capsule.jpg`;
  const reviews = (count: number) => ({ steamScore: 95, steamReviews: count, metacritic: null });
  const at = '2026-12-21T10:00:00.000Z';
  const deals = [
    { ...deal('cs:1', 'PEAK', at, reviews(152_425), 3506430), image: image(3527290) },
    { ...deal('cs:2', 'Jamestown', at, reviews(653), 94200), image: image(377950) },
  ];
  const counts: Record<number, number> = { 3506430: 43, 3527290: 321_772, 94200: 653, 377950: 238 };
  const { http } = fakeFetch((url) => {
    const { ids } = JSON.parse(new URL(url).searchParams.get('input_json')!) as { ids: { appid: number }[] };
    const store_items = ids.map(({ appid }) => ({
      id: appid,
      success: 1,
      type: 0,
      reviews: { summary_filtered: { review_count: counts[appid] } },
    }));
    return { body: { response: { store_items } } };
  });
  const appids = () => ['cs:1', 'cs:2'].map((id) => store.gameDetails(id)!.row.appid);
  const steam = createSteamLookup({ requestsPerMinute: 60 }, http);

  await syncOnce(config, store, fakeSource(deals).source, steam);
  assert.deepEqual(appids(), [3527290, 94200]);

  for (const d of deals) store.saveDeal(d);
  assert.deepEqual(appids(), [3527290, 94200]);
});

test('searching by title ignores case, accents, punctuation and word order, and keeps the other filters', () => {
  const store = new Store(':memory:');
  const titles = ["Marvel's Spider-Man Remastered", 'Pokémon Quest', '100% Orange Juice', '東方 Project'];
  titles.forEach((title, i) => store.saveDeal(deal(`cs:${i + 1}`, title, '2026-12-21T10:00:00.000Z', undefined)));

  assert.deepEqual(list(store, { search: 'man SPIDER' }), [titles[0]]);
  assert.deepEqual(list(store, { search: 'spiderman' }), [titles[0]]);
  assert.deepEqual(list(store, { search: 'pokemon' }), [titles[1]]);
  assert.deepEqual(list(store, { search: '%' }), [titles[2]]);
  assert.deepEqual(list(store, { search: '東方' }), [titles[3]]);
  assert.deepEqual(list(store, { search: 'spider quest' }), []);

  store.setFlag('cs:1', 'hidden', true);
  assert.deepEqual(list(store, { search: 'spider' }), []);
  assert.deepEqual(list(store, { search: 'spider', showHidden: true }), [titles[0]]);
});
