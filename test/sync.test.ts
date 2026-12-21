import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { converter } from '../src/rates.ts';
import { createCheapSharkSource, type CheapSharkDeal } from '../src/sources/cheapshark.ts';
import type { PacedFetch } from '../src/sources/http.ts';
import type { Deal, DealSource, GameStats } from '../src/sources/types.ts';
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
    ],
    {
      'cs:1': { gameId: 'cs:1', peakPlayers: 40_000, historyLow: { price: 4, currency: 'USD', at: '2025-03-01T00:00:00Z' } },
      'cs:4': { gameId: 'cs:4', peakPlayers: 900 },
    },
  );

  await syncOnce(config, store, source);

  assert.deepEqual(calls.hours, [168]);
  assert.equal(calls.stats.length, 4);
  assert.deepEqual(list(store), ['Known Good', 'Few Reviews', 'Bad Metascore', 'No Metascore']);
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
  await syncOnce(config, store, fakeSource([deal('cs:1', 'Known Good', '2026-12-21T10:00:00.000Z', reviews)]).source);

  const newer = deal('cs:1', 'Known Good', '2026-12-21T11:00:00.000Z', reviews);
  newer.price = 3;
  const second = fakeSource([newer]);
  await syncOnce(config, store, second.source);

  assert.ok(second.calls.hours[0]! <= 2);
  assert.equal(second.calls.stats.length, 0);
  const rows = store.listDeals({ ranking: config.ranking, goodOnly: false, showHidden: false, waitlistOnly: false, limit: 50, offset: 0 }).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.price, 3);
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
  const source = createCheapSharkSource(defaults.cheapshark, { cheapshark: cs.http, steamspy: fakeFetch(() => null).http });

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

test('CheapShark stats bring the historical low and SteamSpy peak players', async () => {
  const cs = fakeFetch(() => ({
    body: { '7': { cheapestPriceEver: { price: '3.99', date: 1543028665 } }, '8': { cheapestPriceEver: null } },
  }));
  const spy = fakeFetch((url) => ({ body: { appid: Number(new URL(url).searchParams.get('appid')), ccu: 151 } }));
  const source = createCheapSharkSource(defaults.cheapshark, { cheapshark: cs.http, steamspy: spy.http });

  const stats: GameStats[] = [];
  for await (const s of source.loadStats([{ gameId: 'cs:7', appid: 21130 }, { gameId: 'cs:8', appid: null }])) stats.push(s);

  assert.equal(cs.urls.length, 1);
  assert.match(cs.urls[0]!, /games\?ids=7,8$/);
  assert.equal(spy.urls.length, 1);
  assert.deepEqual(stats, [
    { gameId: 'cs:7', historyLow: { price: 3.99, currency: 'USD', at: new Date(1543028665 * 1000).toISOString() }, peakPlayers: 151 },
    { gameId: 'cs:8', historyLow: null },
  ]);
});
