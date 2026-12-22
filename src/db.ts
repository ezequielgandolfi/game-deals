import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Ranking } from './config.ts';
import type { Deal, GameStats } from './sources/types.ts';
import type { SteamInfo, SteamRequest } from './steam.ts';

// Columns added after the first release; created on databases that predate them.
const ADDED_COLUMNS: Record<string, string> = {
  kind: 'TEXT',
  base_appid: 'INTEGER',
  base_title: 'TEXT',
  steam_checked_at: 'TEXT',
  peak_at: 'TEXT',
  header: 'TEXT',
};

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

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    const columns = new Set((this.db.prepare('PRAGMA table_info(games)').all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE games ADD COLUMN ${name} ${type}`);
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
        `INSERT INTO deals (game_id, shop_id, shop_name, price, regular, currency, cut, voucher, flag, found_at, expiry, url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      );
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
      .prepare(
        `SELECT g.*, d.* FROM games g JOIN deals d ON d.game_id = g.id WHERE g.id = ? ORDER BY d.found_at DESC LIMIT 1`,
      )
      .get(id) as DealRow | undefined;
    if (!row) return null;
    const low = this.db.prepare(
      `SELECT price, currency, shop_name, found_at FROM deals WHERE game_id = ? AND found_at >= ?
       ORDER BY price ASC, found_at DESC LIMIT 1`,
    );
    const lows = Object.fromEntries(
      [30, 90, 365].map((days) => [
        days,
        (low.get(id, iso(new Date(now.getTime() - days * 86_400_000))) as RecordedLow | undefined) ?? null,
      ]),
    ) as Record<30 | 90 | 365, RecordedLow | null>;
    const { since } = this.db.prepare('SELECT MIN(found_at) AS since FROM deals WHERE game_id = ?').get(id) as {
      since: string;
    };
    return { row, lows, trackedSince: since };
  }

  // Games never loaded, plus games in this sync's deals whose stats are stale (all of them when `refresh` is set).
  gamesNeedingStats(touchedIds: string[], maxAgeDays: number, refresh = false, now = new Date()) {
    const staleBefore = iso(new Date(now.getTime() - maxAgeDays * 86_400_000));
    const missing = this.db.prepare('SELECT id, appid FROM games WHERE stats_updated_at IS NULL').all() as {
      id: string;
      appid: number | null;
    }[];
    const seen = new Set(missing.map((g) => g.id));
    const stale = this.db.prepare('SELECT id, appid FROM games WHERE id = ? AND (? OR stats_updated_at < ?)');
    const result = missing.map((g) => ({ gameId: g.id, appid: g.appid }));
    for (const id of new Set(touchedIds)) {
      if (seen.has(id)) continue;
      const row = stale.get(id, Number(refresh), staleBefore) as { id: string; appid: number | null } | undefined;
      if (row) result.push({ gameId: row.id, appid: row.appid });
    }
    return result;
  }

  // Only games with a deal in this sync: never checked, checked before covers were saved, or unknown to Steam last
  // time and worth another try
  // (all of them when `recheck` is set). Games with a Steam app come first, since they're looked up in batches.
  gamesNeedingSteamInfo(touchedIds: string[], retryUnknownAfterDays: number, recheck = false, now = new Date()) {
    const retryBefore = iso(new Date(now.getTime() - retryUnknownAfterDays * 86_400_000));
    const query = this.db.prepare(
      `SELECT id AS gameId, title, appid, image, steam_reviews AS reviews FROM games
       WHERE id = ? AND (? OR steam_checked_at IS NULL OR (kind IS NOT NULL AND header IS NULL) OR (kind IS NULL AND steam_checked_at < ?))`,
    );
    const games = [...new Set(touchedIds)]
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
           header = COALESCE(?, header), steam_checked_at = ?
         WHERE id = ?`,
      )
      .run(info.appid, info.kind, info.baseAppid, info.baseTitle, info.header, iso(now), info.gameId);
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
    const params: (string | number)[] = [];
    if (!o.showHidden) where.push('g.hidden_at IS NULL');
    if (o.waitlistOnly) where.push('g.waitlisted_at IS NOT NULL');
    if (o.goodOnly) {
      const ranking = rankingClause(o.ranking);
      where.push(ranking.sql);
      params.push(...ranking.params);
    }
    const from = `
      FROM games g
      JOIN (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY game_id ORDER BY found_at DESC) AS n FROM deals
      ) d ON d.game_id = g.id AND d.n = 1
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...params) as { total: number }).total;
    const rows = this.db
      .prepare(`SELECT g.*, d.* ${from} ORDER BY d.found_at DESC LIMIT ? OFFSET ?`)
      .all(...params, o.limit, o.offset) as unknown as DealRow[];
    return { rows, total };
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
