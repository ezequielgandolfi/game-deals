import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { createGgDeals, type GgPrice } from '../src/sources/ggdeals.ts';
import type { PacedFetch } from '../src/sources/http.ts';
import { createSteamCatalog, type SteamApp } from '../src/sources/steamcatalog.ts';
import type { Deal, DealSource } from '../src/sources/types.ts';
import type { SteamLookup } from '../src/steam.ts';
import { syncOnce } from '../src/sync.ts';
import { createTracker } from '../src/tracker.ts';

const app = (appid: number, price: number | null, change: Partial<SteamApp> = {}): SteamApp => ({
  appid,
  title: `Game ${appid}`,
  kind: 'game',
  windows: true,
  earlyAccess: false,
  isFree: false,
  releaseDate: '2020-01-01',
  steamScore: 90,
  steamReviews: 5_000,
  price,
  regular: 40,
  expiry: null,
  image: null,
  header: null,
  ...change,
});

const csDeal = (appid: number, price: number, foundAt: string, title = `Game ${appid}`): Deal => ({
  gameId: `cs:${appid}${title.length}`,
  title,
  slug: null,
  image: null,
  appid,
  shopId: 3,
  shopName: 'GreenManGaming',
  price,
  regular: 30,
  currency: 'USD',
  cut: 50,
  voucher: null,
  flag: null,
  foundAt,
  expiry: null,
  url: 'https://example.test/deal',
  reviews: { steamScore: 90, steamReviews: 5_000, metacritic: 85 },
});

// A service whose Steam, GG.deals and CheapShark answers can be changed between rounds.
function service() {
  const config: Config = structuredClone(defaults);
  config.display.currency = 'USD';
  const store = new Store(':memory:');
  store.tracking = true;
  const world = { steam: [] as SteamApp[], gg: {} as Record<number, number | null>, deals: [] as Deal[], steamDown: false };
  const asked: number[][] = [];
  const gg = {
    async prices(appids: number[]) {
      asked.push(appids);
      const known = appids.filter((id) => id in world.gg);
      return new Map(
        known.map((id): [number, GgPrice] => [id, { price: world.gg[id]!, low: 5, currency: 'CAD', url: `https://gg.deals/${id}/` }]),
      );
    },
  };
  const steam = {
    currency: 'CAD',
    async *scan() {
      if (world.steamDown) throw new Error('down');
      yield world.steam;
    },
    async apps(appids: number[]) {
      return world.steam.filter((a) => appids.includes(a.appid));
    },
  };
  const source: DealSource = {
    name: 'cheapshark',
    peakLabel: 'peak',
    credits: [],
    fetchDeals: async () => world.deals,
    async *loadStats(games) {
      for (const g of games) yield { gameId: g.gameId };
    },
  };
  const lookup: SteamLookup = {
    async *identify(games) {
      for (const g of games) {
        const sameTitle = g.title === `Game ${g.appid}`;
        yield { gameId: g.gameId, appid: g.appid, kind: 'game', baseAppid: null, baseTitle: null, header: 'h.jpg', sameTitle };
      }
    },
  };
  const tracker = createTracker(config, store, { steam, gg, players: null });
  const list = (waitlistOnly = false) =>
    store.listDeals({ ranking: config.ranking, goodOnly: false, showHidden: false, waitlistOnly, limit: 50, offset: 0 }).rows;
  return {
    config,
    store,
    world,
    asked,
    list,
    titles: () => list().map((r) => r.title),
    async round(deals: Deal[] = []) {
      world.deals = deals;
      // Rounds are told apart by the time they record prices at.
      await new Promise((done) => setTimeout(done, 3));
      assert.equal(await syncOnce(config, store, source, lookup, { tracker }), true);
    },
  };
}

const recently = (minutes = 5) => new Date(Date.now() - minutes * 60_000).toISOString();

test('first prices are only recorded; a later drop is a new deal, and it leaves the list when the price goes back up', async () => {
  const s = service();
  s.world.steam = [app(1, 20), app(2, 40)];
  s.world.gg = { 1: 18, 2: 35 };
  await s.round();
  assert.deepEqual(s.titles(), []);

  s.world.gg[1] = 12;
  s.world.gg[2] = 34.8;
  await s.round();
  assert.deepEqual(s.titles(), ['Game 1']);
  const [deal] = s.list();
  assert.deepEqual([deal!.price, deal!.regular, deal!.currency, deal!.shop_name, deal!.cut], [12, 40, 'CAD', 'GG.deals', 70]);

  s.world.gg[1] = 20;
  await s.round();
  assert.deepEqual(s.titles(), []);
});

test('CheapShark reporting a game already priced only asks for a price check, whatever its own price', async () => {
  const s = service();
  s.world.steam = [app(1, 20)];
  s.world.gg = { 1: 18 };
  await s.round();

  await s.round([csDeal(1, 6, recently())]);
  assert.deepEqual(s.titles(), []);

  s.world.gg[1] = 10;
  await s.round([csDeal(1, 6, recently())]);
  const listedAt = s.list()[0]!.listed_at;
  assert.equal(s.list()[0]!.price, 10);

  await s.round([csDeal(1, 5.5, recently(1))]);
  assert.equal(s.list().length, 1);
  assert.equal(s.list()[0]!.listed_at, listedAt);
});

test('a game first seen through CheapShark is listed when it was reported, with the GG.deals price', async () => {
  const s = service();
  s.world.gg = { 1: 15 };
  s.world.steam = [app(1, 40, { steamReviews: 10 })];
  const foundAt = recently(90);
  await s.round([csDeal(1, 12, foundAt), csDeal(1, 14, foundAt, 'Game 1 Deluxe Edition')]);

  const rows = s.list();
  assert.deepEqual(rows.map((r) => [r.title, r.price, r.currency]).sort(), [
    ['Game 1 Deluxe Edition', 14, 'USD'],
    ['Game 1', 15, 'CAD'],
  ]);
  const game = rows.find((r) => r.title === 'Game 1')!;
  assert.deepEqual([game.listed_at, game.metacritic, game.history_low], [foundAt, 85, 5]);
});

test('a Steam discount is listed right away, and a slightly better store does not list it again', async () => {
  const s = service();
  s.world.steam = [app(1, 40)];
  s.world.gg = { 1: 36 };
  await s.round();

  s.world.steam = [app(1, 20)];
  await s.round();
  const steam = s.list()[0]!;
  assert.deepEqual([steam.price, steam.shop_name], [20, 'Steam']);

  s.world.gg[1] = 19;
  await s.round();
  const better = s.list()[0]!;
  assert.deepEqual([better.price, better.shop_name, better.listed_at], [19, 'GG.deals', steam.listed_at]);
});

test('a price that comes back within days is the same deal', async () => {
  const s = service();
  s.world.steam = [app(1, 40)];
  s.world.gg = { 1: 36 };
  await s.round();
  s.world.gg[1] = 10;
  await s.round();
  const { listed_at } = s.list()[0]!;
  s.world.gg[1] = 36;
  await s.round();
  assert.deepEqual(s.titles(), []);
  s.world.gg[1] = 10;
  await s.round();
  assert.equal(s.list()[0]!.listed_at, listed_at);
});

test('only well-ranked, released Windows games are picked from Steam, and a paid one stays while it is given away', async () => {
  const s = service();
  s.world.steam = [
    app(1, 40),
    app(2, null, { isFree: true, regular: null }),
    app(3, 40, { earlyAccess: true }),
    app(4, 40, { windows: false }),
    app(5, 40, { steamReviews: 999 }),
    app(6, 40, { steamScore: 69 }),
    app(7, null, { regular: null }),
  ];
  s.world.gg = { 1: 36, 7: 9 };
  await s.round();
  assert.deepEqual(s.asked.flat().sort(), [1, 7]);

  s.world.steam[0] = app(1, null, { isFree: true, regular: null });
  await s.round();
  assert.deepEqual(s.list().map((r) => [r.title, r.price, r.cut]), [['Game 1', 0, 100]]);
});

test('the queue takes the waitlist, then probable changes, then the longest unchecked, keeping a share for the rest', () => {
  const { store, config } = service();
  const all = Array.from({ length: 40 }, (_, i) => app(i + 1, 40, i >= 20 ? { steamReviews: 10 } : {}));
  store.saveSteamApps(all, () => true);
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000);
  for (const a of all) store.savePriceCheck(a.appid, null, at(a.appid === 7 ? 9 : 2 + a.appid / 100));
  store.setFlag('steam:30', 'waitlisted', true);
  store.setFlag('steam:20', 'hidden', true);
  store.saveSteamApps([app(3, 20)], () => false);

  const queue = store.priceQueue(11, config.ranking);
  assert.deepEqual(queue.slice(0, 4), [30, 3, 7, 19]);
  assert.equal(queue.length, 11);
  assert.equal(queue.filter((id) => id > 20).length, 2);
  assert.ok(!store.priceQueue(100, config.ranking).includes(20));
});

test('games without a new deal can be listed, searched and waitlisted, at their Steam price until GG.deals has one', async () => {
  const s = service();
  s.world.steam = [app(1, 40), app(2, 30, { steamReviews: 9_000 }), app(3, 40), app(4, 40)];
  s.world.gg = { 1: 36, 3: 36 };
  await s.round();
  s.world.gg[3] = 10;
  await s.round();
  // Scanned but not checked yet; 6 already shows up through CheapShark.
  s.store.saveSteamApps([app(5, 20, { steamReviews: 20_000 }), app(6, 20)], () => true);
  s.store.saveDeal(csDeal(6, 8, recently()));
  s.store.db.prepare("UPDATE games SET same_title = 1 WHERE appid = 6 AND id LIKE 'cs:%'").run();

  const all = (search = '', minDiscount = 0) =>
    s.store.listDeals({
      ranking: s.config.ranking, goodOnly: true, showHidden: false, waitlistOnly: false, allGames: true, search, minDiscount, limit: 50, offset: 0,
    }).rows;
  assert.deepEqual(s.titles().sort(), ['Game 3', 'Game 6']);
  assert.deepEqual(all().slice(2).map((r) => [r.title, r.price, r.cut, r.currency, r.shop_name, r.listed_at]), [
    ['Game 5', 20, 50, 'CAD', 'Steam', null],
    ['Game 2', 30, 25, 'CAD', 'Steam', null],
    ['Game 1', 36, 10, 'CAD', 'GG.deals', null],
    ['Game 4', 40, 0, 'CAD', 'Steam', null],
  ]);
  assert.equal(all().length, 6);
  assert.deepEqual(all('', 25).slice(2).map((r) => r.title), ['Game 5', 'Game 2']);

  const [found] = all('game 5');
  assert.equal(s.store.gameDetails(found!.id)!.row.price, 20);
  s.store.setFlag(found!.id, 'waitlisted', true);
  assert.deepEqual(s.list(true).map((r) => r.title), ['Game 5']);
  assert.equal(s.store.priceQueue(1, s.config.ranking)[0], 5);
});

test('a failing Steam scan does not stop the price checks', async () => {
  const s = service();
  s.world.steam = [app(1, 40)];
  s.world.gg = { 1: 36 };
  await s.round();
  s.world.steamDown = true;
  s.world.gg[1] = 10;
  await s.round();
  assert.deepEqual(s.titles(), ['Game 1']);
});

test('Steam and GG.deals answers are mapped, and the scan pages in a stable order', async () => {
  const urls: URL[] = [];
  const http = (answer: (url: URL) => unknown): PacedFetch => ({
    async json<T>(url: string) {
      urls.push(new URL(url));
      return { body: answer(new URL(url)) as T, headers: new Headers() };
    },
  });
  const item = {
    id: 10,
    success: 1,
    type: 0,
    name: 'Ten',
    platforms: { windows: true },
    release: { steam_release_date: 1577836800 },
    reviews: { summary_filtered: { review_count: 1200, percent_positive: 91 } },
    best_purchase_option: {
      final_price_in_cents: '779',
      original_price_in_cents: '1299',
      active_discounts: [{ discount_end_date: 1799085600 }],
    },
  };
  const catalog = createSteamCatalog('ca', http(() => ({ response: { metadata: { total_matching_records: 1500 }, store_items: [item] } })));
  const pages: SteamApp[][] = [];
  for await (const page of catalog.scan()) pages.push(page);

  const queries = urls.map((u) => JSON.parse(u.searchParams.get('input_json')!));
  assert.deepEqual(queries.map((q) => [q.query.start, q.query.sort, q.context.country_code]), [[0, 1, 'CA'], [1000, 1, 'CA']]);
  assert.deepEqual(pages[0]![0], {
    appid: 10,
    title: 'Ten',
    kind: 'game',
    windows: true,
    earlyAccess: false,
    isFree: false,
    releaseDate: '2020-01-01',
    steamScore: 91,
    steamReviews: 1200,
    price: 7.79,
    regular: 12.99,
    expiry: new Date(1799085600 * 1000).toISOString(),
    image: null,
    header: null,
  });

  const prices = { currentRetail: '23.99', currentKeyshops: '1.00', historicalRetail: '20.00', historicalKeyshops: '0.50', currency: 'CAD' };
  const gg = createGgDeals(
    { apiKey: 'k', region: 'ca', lookupsPerHour: 1000 },
    http(() => ({ success: true, data: { '10': { title: 'Ten', url: 'https://gg.deals/game/ten/', prices }, '11': null } })),
  );
  assert.deepEqual([...(await gg.prices([10, 11]))], [[10, { price: 23.99, low: 20, currency: 'CAD', url: 'https://gg.deals/game/ten/' }]]);
  assert.equal(urls.at(-1)!.searchParams.get('ids'), '10,11');
});
