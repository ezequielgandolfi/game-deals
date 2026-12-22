import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Ranking } from './config.ts';
import { isDrop, judgePrice, SAME_DEAL_DAYS } from './pricing.ts';
import type { GgPrice } from './sources/ggdeals.ts';
import type { SteamApp } from './sources/steamcatalog.ts';
import type { Deal, GameStats } from './sources/types.ts';
import { titleMatches, type SteamInfo, type SteamRequest } from './steam.ts';

// Columns added after the first release; created on databases that predate them.
const ADDED_COLUMNS: Record<string, string> = {
  kind: 'TEXT',
  base_appid: 'INTEGER',
  base_title: 'TEXT',
  steam_checked_at: 'TEXT',
  peak_at: 'TEXT',
  header: 'TEXT',
  same_title: 'INTEGER',
  steam_price: 'REAL',
  steam_regular: 'REAL',
  steam_expiry: 'TEXT',
  gg_price: 'REAL',
  gg_url: 'TEXT',
  gg_checked_at: 'TEXT',
  gg_due: 'INTEGER',
};

// Games priced through GG.deals have one row per Steam app, which stands in for the deal source's own.
export const TRACKED = 'steam:';
const IS_TRACKED = `g.id LIKE '${TRACKED}%'`;
const REPLACED = `(NOT ${IS_TRACKED} AND g.same_title = 1
  AND EXISTS (SELECT 1 FROM deals t WHERE t.game_id = '${TRACKED}' || g.appid))`;
const PRICE_COLUMNS = 'game_id, shop_name, price, regular, currency, cut, voucher, flag, found_at, expiry, url, listed_at';
// Each game's latest price. Tracked games GG.deals hasn't priced yet, and no source has either, get their Steam price.
const LATEST_PRICES = `(
  SELECT ${PRICE_COLUMNS} FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY game_id ORDER BY found_at DESC) AS n FROM deals
  ) WHERE n = 1
  UNION ALL
  SELECT g.id, 'Steam', g.steam_price, COALESCE(g.steam_regular, g.steam_price), ?,
    CASE WHEN g.steam_regular > 0 THEN CAST(ROUND((1 - g.steam_price / g.steam_regular) * 100) AS INTEGER) ELSE 0 END,
    NULL, NULL, g.first_seen_at, g.steam_expiry, 'https://store.steampowered.com/app/' || g.appid || '/', NULL
  FROM games g
  WHERE ${IS_TRACKED} AND g.steam_price IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deals t WHERE t.game_id = g.id)
    AND g.appid NOT IN (SELECT appid FROM games WHERE same_title = 1 AND appid IS NOT NULL AND id NOT LIKE '${TRACKED}%')
)`;
// Shop ids for the prices tracked here, clear of the ones the sources use.
const STEAM_SHOP = -1;
const GG_SHOP = -2;
const WAITLIST_RECHECK_MS = 50 * 60_000;
// The rest of each round goes to well-ranked games.
const UNRANKED_SHARE = 0.1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  slug TEXT,
  title TEXT NOT NULL,
  image TEXT,
  appid INTEGER,
  release_date TEXT,
  early_access INTEGER,
  steam_score INTEGER,
  steam_reviews INTEGER,
  metacritic INTEGER,
  peak_players INTEGER,
  peak_at TEXT,
  history_low REAL,
  history_low_currency TEXT,
  history_low_at TEXT,
  stats_updated_at TEXT,
  kind TEXT,
  base_appid INTEGER,
  base_title TEXT,
  steam_checked_at TEXT,
  header TEXT,
  same_title INTEGER,
  steam_price REAL,
  steam_regular REAL,
  steam_expiry TEXT,
  gg_price REAL,
  gg_url TEXT,
  gg_checked_at TEXT,
  gg_due INTEGER,
  hidden_at TEXT,
  waitlisted_at TEXT,
  first_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS games_appid ON games(appid);

CREATE TABLE IF NOT EXISTS deals (
  game_id TEXT NOT NULL REFERENCES games(id),
  shop_id INTEGER NOT NULL,
  shop_name TEXT NOT NULL,
  price REAL NOT NULL,
  regular REAL NOT NULL,
  currency TEXT NOT NULL,
  cut INTEGER NOT NULL,
  voucher TEXT,
  flag TEXT,
  found_at TEXT NOT NULL,
  expiry TEXT,
  url TEXT NOT NULL,
  listed_at TEXT,
  PRIMARY KEY (game_id, shop_id, found_at)
);
CREATE INDEX IF NOT EXISTS deals_found_at ON deals(found_at);

CREATE TABLE IF NOT EXISTS rates (
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  rate REAL NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (base, quote)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  deals INTEGER NOT NULL DEFAULT 0,
  stats INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
`;

export interface DealRow {
  id: string;
  slug: string | null;
  title: string;
  image: string | null;
  appid: number | null;
  release_date: string | null;
  early_access: number | null;
  steam_score: number | null;
  steam_reviews: number | null;
  metacritic: number | null;
  peak_players: number | null;
  peak_at: string | null;
  history_low: number | null;
  history_low_currency: string | null;
  history_low_at: string | null;
  stats_updated_at: string | null;
  kind: string | null;
  base_appid: number | null;
  base_title: string | null;
  header: string | null;
  hidden_at: string | null;
  waitlisted_at: string | null;
  shop_name: string;
  price: number;
  regular: number;
  currency: string;
  cut: number;
  voucher: string | null;
  flag: string | null;
  found_at: string;
  expiry: string | null;
  url: string;
  // When it became a new deal; null when the price isn't one, e.g. after a sale ended.
  listed_at: string | null;
}

export interface RecordedLow {
  price: number;
  currency: string;
  shop_name: string;
  found_at: string;
}

export interface ListOptions {
  ranking: Ranking;
  goodOnly: boolean;
  showHidden: boolean;
  waitlistOnly: boolean;
  // Also games without a new deal.
  allGames?: boolean;
  // In percent of the regular price.
  minDiscount?: number;
  search?: string;
  limit: number;
  offset: number;
}

export interface SyncRun {
  source: string;
  started_at: string;
  finished_at: string | null;
  deals: number;
  stats: number;
  error: string | null;
}

const iso = (value: string | Date) => new Date(value).toISOString();

export function rankingClause(r: Ranking): { sql: string; params: number[] } {
  const metacritic = r.requireMetacritic ? 'g.metacritic >= ?' : '(g.metacritic IS NULL OR g.metacritic >= ?)';
  return {
    sql: `g.steam_reviews >= ? AND g.steam_score >= ? AND ${metacritic} AND COALESCE(g.peak_players, 0) >= ?
      AND (g.kind IS NULL OR g.kind = 'game')`,
    params: [r.minSteamReviews, r.minSteamScore, r.minMetacritic, r.minPeakPlayers],
  };
}

const STATS_COLUMNS: Record<Exclude<keyof GameStats, 'gameId' | 'historyLow'>, string> = {
  appid: 'appid',
  releaseDate: 'release_date',
  earlyAccess: 'early_access',
  steamScore: 'steam_score',
  steamReviews: 'steam_reviews',
  metacritic: 'metacritic',
  peakPlayers: 'peak_players',
  peakAt: 'peak_at',
};

export class Store {
  readonly db: DatabaseSync;
  // Whether tracked prices are kept up to date; when they aren't, only the source's deals are shown.
  tracking = false;
  trackedCurrency = 'CAD';

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.db.function('title_matches', { deterministic: true }, (title, search) =>
      Number(titleMatches(String(title), String(search))),
    );
    const columns = new Set((this.db.prepare('PRAGMA table_info(games)').all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE games ADD COLUMN ${name} ${type}`);
    }
    const dealColumns = this.db.prepare('PRAGMA table_info(deals)').all() as { name: string }[];
    if (!dealColumns.some((c) => c.name === 'listed_at')) {
      this.db.exec('ALTER TABLE deals ADD COLUMN listed_at TEXT; UPDATE deals SET listed_at = found_at;');
    }
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveDeal(deal: Deal, now = new Date()) {
    this.db
      .prepare(
        `INSERT INTO games (id, slug, title, image, first_seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET slug = COALESCE(excluded.slug, games.slug), title = excluded.title,
           image = COALESCE(excluded.image, games.image)`,
      )
      .run(deal.gameId, deal.slug, deal.title, deal.image, iso(now));
    const { appid } = this.db.prepare('SELECT appid FROM games WHERE id = ?').get(deal.gameId) as { appid: number | null };
    this.saveStats(
      {
        gameId: deal.gameId,
        // The Steam check may have corrected the app, so a deal only sets the first one.
        ...(deal.appid && !appid ? { appid: deal.appid } : {}),
        ...(deal.reviews ?? {}),
        ...(deal.releaseDate !== undefined ? { releaseDate: deal.releaseDate } : {}),
        ...(deal.historyLow ? { historyLow: deal.historyLow } : {}),
      },
      false,
    );
    this.db
      .prepare(
        `INSERT INTO deals (game_id, shop_id, shop_name, price, regular, currency, cut, voucher, flag, found_at, expiry, url,
           listed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(game_id, shop_id, found_at) DO UPDATE SET price = excluded.price, regular = excluded.regular,
           cut = excluded.cut, voucher = excluded.voucher, flag = excluded.flag, expiry = excluded.expiry, url = excluded.url`,
      )
      .run(
        deal.gameId,
        deal.shopId,
        deal.shopName,
        deal.price,
        deal.regular,
        deal.currency,
        deal.cut,
        deal.voucher,
        deal.flag,
        deal.foundAt,
        deal.expiry,
        deal.url,
        this.listedAt(deal),
      );
  }

  // Sources also report a deal again when nothing got cheaper; then it keeps its place in the list.
  private listedAt(deal: Deal): string {
    const since = new Date(new Date(deal.foundAt).getTime() - SAME_DEAL_DAYS * 86_400_000);
    const last = this.db
      .prepare(
        `SELECT price, listed_at FROM deals WHERE game_id = ? AND shop_id = ? AND currency = ? AND found_at < ? AND found_at >= ?
         ORDER BY found_at DESC LIMIT 1`,
      )
      .get(deal.gameId, deal.shopId, deal.currency, deal.foundAt, iso(since)) as
      | { price: number; listed_at: string | null }
      | undefined;
    return last?.listed_at && !isDrop(deal.price, last.price) ? last.listed_at : deal.foundAt;
  }

  // Sets only the fields the stats carry. `checked` stamps the game, so it isn't asked for again until it's stale.
  saveStats(stats: GameStats, checked = true, now = new Date()) {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    for (const [key, column] of Object.entries(STATS_COLUMNS)) {
      const value = stats[key as keyof typeof STATS_COLUMNS];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(typeof value === 'boolean' ? Number(value) : value);
    }
    if (stats.historyLow !== undefined) {
      sets.push('history_low = ?', 'history_low_currency = ?', 'history_low_at = ?');
      params.push(stats.historyLow?.price ?? null, stats.historyLow?.currency ?? null, stats.historyLow?.at ?? null);
    }
    if (checked) {
      sets.push('stats_updated_at = ?');
      params.push(iso(now));
    }
    if (sets.length) this.db.prepare(`UPDATE games SET ${sets.join(', ')} WHERE id = ?`).run(...params, stats.gameId);
    if (stats.appid) this.inheritFlags(stats.gameId, stats.appid);
  }

  // Games from another source with the same Steam app pass their hidden/waitlist flags on, so switching sources keeps them.
  private inheritFlags(gameId: string, appid: number) {
    this.db
      .prepare(
        `UPDATE games SET
           hidden_at = COALESCE(hidden_at,
             (SELECT MAX(o.hidden_at) FROM games o WHERE o.appid = ? AND o.id != games.id)),
           waitlisted_at = COALESCE(waitlisted_at,
             (SELECT MAX(o.waitlisted_at) FROM games o WHERE o.appid = ? AND o.id != games.id))
         WHERE id = ?`,
      )
      .run(appid, appid, gameId);
  }

  // A game with its latest deal, and the lowest prices this service recorded over recent windows.
  gameDetails(id: string, now = new Date()) {
    const row = this.db
      .prepare(`SELECT g.*, d.* FROM games g JOIN ${LATEST_PRICES} d ON d.game_id = g.id WHERE g.id = ?`)
      .get(this.trackedCurrency, id) as DealRow | undefined;
    if (!row) return null;
    const low = this.db.prepare(
      `SELECT price, currency, shop_name, found_at FROM deals WHERE game_id = ? AND currency = ? AND found_at >= ?
       ORDER BY price ASC, found_at DESC LIMIT 1`,
    );
    const lows = Object.fromEntries(
      [30, 90, 365].map((days) => [
        days,
        (low.get(id, row.currency, iso(new Date(now.getTime() - days * 86_400_000))) as RecordedLow | undefined) ?? null,
      ]),
    ) as Record<30 | 90 | 365, RecordedLow | null>;
    const { since } = this.db.prepare('SELECT MIN(found_at) AS since FROM deals WHERE game_id = ?').get(id) as {
      since: string | null;
    };
    return { row, lows, trackedSince: since ?? row.found_at };
  }

  // Games never loaded, plus games in this sync's deals whose stats are stale (all of them when `refresh` is set).
  gamesNeedingStats(touchedIds: string[], maxAgeDays: number, refresh = false, now = new Date()) {
    const staleBefore = iso(new Date(now.getTime() - maxAgeDays * 86_400_000));
    const missing = this.db
      .prepare(
        `SELECT g.id, g.appid FROM games g WHERE g.stats_updated_at IS NULL AND NOT ${REPLACED}
           AND EXISTS (SELECT 1 FROM deals d WHERE d.game_id = g.id AND d.listed_at IS NOT NULL)`,
      )
      .all() as {
      id: string;
      appid: number | null;
    }[];
    const seen = new Set(missing.map((g) => g.id));
    const stale = this.db.prepare(
      `SELECT g.id, g.appid FROM games g WHERE g.id = ? AND (? OR g.stats_updated_at < ?) AND NOT ${REPLACED}`,
    );
    const result = missing.map((g) => ({ gameId: g.id, appid: g.appid }));
    for (const id of new Set(touchedIds)) {
      if (seen.has(id)) continue;
      const row = stale.get(id, Number(refresh), staleBefore) as { id: string; appid: number | null } | undefined;
      if (row) result.push({ gameId: row.id, appid: row.appid });
    }
    return result;
  }

  // Only games with a deal in this sync: never checked, checked before covers and titles were saved, or unknown to
  // Steam last time and worth another try
  // (all of them when `recheck` is set). Games with a Steam app come first, since they're looked up in batches.
  gamesNeedingSteamInfo(touchedIds: string[], retryUnknownAfterDays: number, recheck = false, now = new Date()) {
    const retryBefore = iso(new Date(now.getTime() - retryUnknownAfterDays * 86_400_000));
    const query = this.db.prepare(
      `SELECT id AS gameId, title, appid, image, steam_reviews AS reviews FROM games
       WHERE id = ? AND (? OR steam_checked_at IS NULL OR (kind IS NOT NULL AND (header IS NULL OR same_title IS NULL)) OR (kind IS NULL AND steam_checked_at < ?))`,
    );
    const untitled = this.db
      .prepare(`SELECT id FROM games WHERE kind IS NOT NULL AND same_title IS NULL AND id NOT LIKE '${TRACKED}%'`)
      .all() as { id: string }[];
    const games = [...new Set([...touchedIds, ...(this.tracking ? untitled.map((g) => g.id) : [])])]
      .map((id) => query.get(id, Number(recheck), retryBefore) as (SteamRequest & { image: string | null }) | undefined)
      .filter((g) => g !== undefined)
      .map(({ image, ...game }): SteamRequest => {
        const pictured = Number(image?.match(/steam\/apps\/(\d+)\//)?.[1]) || null;
        return { ...game, imageAppid: pictured === game.appid ? null : pictured };
      });
    return games.sort((a, b) => Number(a.appid == null) - Number(b.appid == null));
  }

  saveSteamInfo(info: SteamInfo, now = new Date()) {
    // A corrected app invalidates the peak loaded for the wrong one.
    this.db
      .prepare('UPDATE games SET peak_players = NULL, peak_at = NULL, stats_updated_at = NULL WHERE id = ? AND appid <> ?')
      .run(info.gameId, info.appid);
    this.db
      .prepare(
        `UPDATE games SET appid = COALESCE(?, appid), kind = ?, base_appid = ?, base_title = ?,
           header = COALESCE(?, header), same_title = ?, steam_checked_at = ?
         WHERE id = ?`,
      )
      .run(info.appid, info.kind, info.baseAppid, info.baseTitle, info.header, Number(info.sameTitle), iso(now), info.gameId);
    if (info.appid) this.inheritFlags(info.gameId, info.appid);
  }

  setFlag(id: string, flag: 'hidden' | 'waitlisted', on: boolean) {
    const column = flag === 'hidden' ? 'hidden_at' : 'waitlisted_at';
    const value = on ? iso(new Date()) : null;
    const game = this.db.prepare('SELECT appid FROM games WHERE id = ?').get(id) as { appid: number | null } | undefined;
    if (game?.appid) this.db.prepare(`UPDATE games SET ${column} = ? WHERE appid = ?`).run(value, game.appid);
    this.db.prepare(`UPDATE games SET ${column} = ? WHERE id = ?`).run(value, id);
  }

  listDeals(o: ListOptions): { rows: DealRow[]; total: number } {
    const where: string[] = [];
    const params: (string | number)[] = [this.trackedCurrency];
    where.push(this.tracking ? `NOT ${REPLACED}` : `NOT ${IS_TRACKED}`);
    if (!o.showHidden) where.push('g.hidden_at IS NULL');
    if (o.waitlistOnly) where.push('g.waitlisted_at IS NOT NULL');
    else if (!o.allGames) where.push('d.listed_at IS NOT NULL');
    if (o.minDiscount) {
      where.push('d.cut >= ?');
      params.push(o.minDiscount);
    }
    if (o.goodOnly) {
      const ranking = rankingClause(o.ranking);
      where.push(ranking.sql);
      params.push(...ranking.params);
    }
    if (o.search) {
      where.push('title_matches(g.title, ?)');
      params.push(o.search);
    }
    const from = `
      FROM games g
      JOIN ${LATEST_PRICES} d ON d.game_id = g.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const order = o.waitlistOnly ? 'COALESCE(d.listed_at, d.found_at) DESC' : 'd.listed_at DESC, g.steam_reviews DESC';
    const total = (this.db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...params) as { total: number }).total;
    const rows = this.db
      .prepare(`SELECT g.*, d.* ${from} ORDER BY ${order}, g.id LIMIT ? OFFSET ?`)
      .all(...params, o.limit, o.offset) as unknown as DealRow[];
    return { rows, total };
  }

  // Gives every game the deal source found on Steam a tracked row, and passes on what only the source knows.
  trackSourceGames(now = new Date()) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO games (id, title, image, header, appid, release_date, early_access, steam_score,
           steam_reviews, kind, base_appid, base_title, first_seen_at)
         SELECT '${TRACKED}' || g.appid, g.title, g.image, g.header, g.appid, g.release_date, g.early_access, g.steam_score,
           g.steam_reviews, g.kind, g.base_appid, g.base_title, ?
         FROM games g WHERE g.same_title = 1 AND g.appid IS NOT NULL AND NOT ${IS_TRACKED}`,
      )
      .run(iso(now));
    this.db.exec(
      `UPDATE games AS g SET metacritic = s.metacritic
       FROM (SELECT appid, MAX(metacritic) AS metacritic FROM games
             WHERE same_title = 1 AND metacritic IS NOT NULL AND id NOT LIKE '${TRACKED}%' GROUP BY appid) s
       WHERE ${IS_TRACKED} AND g.appid = s.appid`,
    );
    this.inheritTrackedFlags();
  }

  private inheritTrackedFlags() {
    for (const column of ['hidden_at', 'waitlisted_at']) {
      this.db.exec(
        `UPDATE games AS g SET ${column} = o.at
         FROM (SELECT appid, MAX(${column}) AS at FROM games WHERE ${column} IS NOT NULL AND appid IS NOT NULL GROUP BY appid) o
         WHERE ${IS_TRACKED} AND g.appid = o.appid AND g.${column} IS NULL`,
      );
    }
  }

  // Updates the tracked games among these apps, and starts tracking the ones `wanted` picks. A paid game Steam gives
  // away for a while can look free, so one that had a price is kept at 0.
  saveSteamApps(apps: SteamApp[], wanted: (app: SteamApp) => boolean, now = new Date()) {
    const find = this.db.prepare('SELECT steam_price, steam_regular FROM games WHERE id = ?');
    const insert = this.db.prepare(
      'INSERT INTO games (id, title, appid, kind, early_access, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const update = this.db.prepare(
      `UPDATE games SET kind = COALESCE(?, kind), early_access = ?, release_date = COALESCE(?, release_date),
         steam_score = COALESCE(?, steam_score), steam_reviews = COALESCE(?, steam_reviews),
         image = COALESCE(?, image), header = COALESCE(?, header),
         steam_price = ?, steam_regular = ?, steam_expiry = ?, gg_due = CASE WHEN ? THEN 1 ELSE gg_due END
       WHERE id = ?`,
    );
    this.transaction(() => {
      for (const app of apps) {
        const id = TRACKED + app.appid;
        let known = find.get(id) as { steam_price: number | null; steam_regular: number | null } | undefined;
        if (!known) {
          if (!wanted(app)) continue;
          insert.run(id, app.title, app.appid, app.kind, Number(app.earlyAccess), iso(now));
          known = { steam_price: null, steam_regular: null };
        }
        const givenAway = app.isFree && app.price == null && !!known.steam_regular;
        const price = givenAway ? 0 : app.price;
        const regular = givenAway ? known.steam_regular : app.regular;
        const changed = known.steam_price != null && price !== known.steam_price;
        update.run(
          app.kind, Number(app.earlyAccess), app.releaseDate, app.steamScore, app.steamReviews, app.image, app.header,
          price, regular, app.expiry, Number(changed), id,
        );
        if (changed) this.recordPrice(id, now);
      }
      this.inheritTrackedFlags();
    });
  }

  // A deal the source reports asks for a price check, not for a listing: its price can't be compared with GG.deals'.
  // One seen shortly before the last check asks again, since GG.deals may not have caught up yet.
  requestPriceCheck(deals: Deal[]) {
    const request = this.db.prepare(
      `UPDATE games SET gg_due = 1 WHERE id = (SELECT '${TRACKED}' || appid FROM games WHERE id = ? AND same_title = 1)
         AND (gg_checked_at IS NULL OR gg_checked_at < ?)`,
    );
    for (const deal of deals) request.run(deal.gameId, iso(new Date(new Date(deal.foundAt).getTime() + 2 * 3_600_000)));
  }

  // Waitlist first, then the games whose price probably changed, then whichever went longest without a check.
  priceQueue(limit: number, ranking: Ranking, now = new Date()): number[] {
    const ranked = rankingClause(ranking);
    const games = this.db
      .prepare(
        `SELECT g.appid, g.waitlisted_at IS NOT NULL AND (g.gg_checked_at IS NULL OR g.gg_checked_at < ?) AS waiting,
           COALESCE(${ranked.sql}, 0) AS ranked
         FROM games g WHERE ${IS_TRACKED} AND g.hidden_at IS NULL
         ORDER BY COALESCE(g.gg_due, 0) DESC, g.gg_checked_at, g.steam_reviews DESC`,
      )
      .all(iso(new Date(now.getTime() - WAITLIST_RECHECK_MS)), ...ranked.params) as {
      appid: number;
      waiting: number;
      ranked: number;
    }[];
    const waiting = games.filter((g) => g.waiting).slice(0, limit);
    const good = games.filter((g) => !g.waiting && g.ranked);
    const rest = games.filter((g) => !g.waiting && !g.ranked);
    const left = limit - waiting.length;
    const restCount = Math.min(rest.length, Math.max(Math.ceil(left * UNRANKED_SHARE), left - good.length));
    return [...waiting, ...good.slice(0, left - restCount), ...rest.slice(0, restCount)].map((g) => g.appid);
  }

  savePriceCheck(appid: number, gg: GgPrice | null, now = new Date()) {
    const id = TRACKED + appid;
    this.db
      .prepare('UPDATE games SET gg_price = ?, gg_url = COALESCE(?, gg_url), gg_checked_at = ?, gg_due = NULL WHERE id = ?')
      .run(gg?.price ?? null, gg?.url ?? null, iso(now), id);
    if (gg?.low != null) {
      this.db
        .prepare('UPDATE games SET history_low = ?, history_low_currency = ?, history_low_at = NULL WHERE id = ?')
        .run(gg.low, gg.currency, id);
    }
    return this.recordPrice(id, now);
  }

  // Records the best of the GG.deals and Steam prices. Starts at the first GG.deals check, so a game's first price is
  // never mistaken for a drop. Resolves to whether it became a new deal.
  private recordPrice(id: string, now: Date): boolean {
    const g = this.db
      .prepare('SELECT appid, steam_price, steam_regular, steam_expiry, gg_price, gg_url, gg_checked_at FROM games WHERE id = ?')
      .get(id) as {
      appid: number;
      steam_price: number | null;
      steam_regular: number | null;
      steam_expiry: string | null;
      gg_price: number | null;
      gg_url: string | null;
      gg_checked_at: string | null;
    };
    if (!g.gg_checked_at || !g.gg_url) return false;
    const onSteam = g.steam_price != null && (g.gg_price == null || g.steam_price <= g.gg_price);
    const price = onSteam ? g.steam_price : g.gg_price;
    if (price == null) return false;

    const history = this.db
      .prepare(
        `SELECT shop_id, shop_name AS shopName, price, regular, found_at AS foundAt, listed_at AS listedAt FROM deals
         WHERE game_id = ? AND currency = ? ORDER BY found_at DESC LIMIT 20`,
      )
      .all(id, this.trackedCurrency) as {
      shop_id: number;
      shopName: string;
      price: number;
      regular: number;
      foundAt: string;
      listedAt: string | null;
    }[];
    const { reportedAt } = this.db
      .prepare(
        `SELECT MAX(d.listed_at) AS reportedAt FROM deals d JOIN games g ON g.id = d.game_id
         WHERE g.appid = ? AND g.same_title = 1 AND NOT ${IS_TRACKED}`,
      )
      .get(g.appid) as { reportedAt: string | null };
    // Without a Steam price the highest one seen stands in for the regular price.
    const regular = Math.max(g.steam_regular ?? history[0]?.regular ?? price, price);
    const cut = regular > 0 ? Math.round((1 - price / regular) * 100) : 0;
    const shopName = onSteam ? 'Steam' : 'GG.deals';
    const outcome = judgePrice({ price, cut, shopName }, history, reportedAt, now);
    const last = history[0];
    if (outcome.write === 'update' && last) {
      this.db.prepare('DELETE FROM deals WHERE game_id = ? AND shop_id = ? AND found_at = ?').run(id, last.shop_id, last.foundAt);
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO deals (game_id, shop_id, shop_name, price, regular, currency, cut, found_at, expiry, url, listed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        onSteam ? STEAM_SHOP : GG_SHOP,
        shopName,
        price,
        regular,
        this.trackedCurrency,
        cut,
        outcome.write === 'update' && last ? last.foundAt : iso(now),
        onSteam ? g.steam_expiry : null,
        onSteam ? `https://store.steampowered.com/app/${g.appid}/` : g.gg_url,
        outcome.listedAt,
      );
    return outcome.write === 'insert' && !!last && outcome.listedAt === iso(now);
  }

  trackedIds(sourceIds: string[]): string[] {
    const find = this.db.prepare('SELECT appid FROM games WHERE id = ? AND same_title = 1 AND appid IS NOT NULL');
    return sourceIds.flatMap((id) => {
      const game = find.get(id) as { appid: number } | undefined;
      return game ? [TRACKED + game.appid] : [];
    });
  }

  saveRate(base: string, quote: string, rate: number, now = new Date()) {
    this.db
      .prepare('INSERT OR REPLACE INTO rates (base, quote, rate, fetched_at) VALUES (?, ?, ?, ?)')
      .run(base, quote, rate, iso(now));
  }

  rates(): { base: string; quote: string; rate: number; fetched_at: string }[] {
    return this.db.prepare('SELECT * FROM rates').all() as never;
  }

  lastSuccessfulSync(source: string): string | null {
    const row = this.db
      .prepare(
        `SELECT started_at FROM sync_runs WHERE source = ? AND finished_at IS NOT NULL AND error IS NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(source) as { started_at: string } | undefined;
    return row?.started_at ?? null;
  }

  lastSync(): SyncRun | null {
    return (this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as SyncRun | undefined) ?? null;
  }

  startSync(source: string, now = new Date()): number {
    return Number(
      this.db.prepare('INSERT INTO sync_runs (source, started_at) VALUES (?, ?)').run(source, iso(now)).lastInsertRowid,
    );
  }

  finishSync(id: number, deals: number, stats: number, error: string | null) {
    this.db
      .prepare('UPDATE sync_runs SET finished_at = ?, deals = ?, stats = ?, error = ? WHERE id = ?')
      .run(iso(new Date()), deals, stats, error, id);
  }
}
