import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PlayersOption } from './sources/players.ts';

export interface Ranking {
  minSteamReviews: number;
  minSteamScore: number;
  minMetacritic: number;
  requireMetacritic: boolean;
  minPeakPlayers: number;
}

export interface Config {
  source: 'cheapshark' | 'itad';
  server: { host: string; port: number };
  display: { currency: string; goodDealDiscount: number };
  sync: { intervalMinutes: number; initialLookbackDays: number; statsMaxAgeDays: number };
  cheapshark: {
    userAgent: string;
    steamworksOnly: boolean;
    storeIds: number[];
    players: PlayersOption;
    requestsPerMinute: number;
  };
  steam: { requestsPerMinute: number };
  // Off without a key.
  ggdeals: { apiKey: string; region: string; lookupsPerHour: number };
  itad: {
    apiKey: string;
    country: string;
    drm: number[];
    types: number[];
    shops: number[];
    mature: boolean;
    requestsPerMinute: number;
  };
  ranking: Ranking;
  database: { path: string };
}

export const defaults: Config = {
  source: 'cheapshark',
  server: { host: '0.0.0.0', port: 4300 },
  display: { currency: 'CAD', goodDealDiscount: 25 },
  sync: { intervalMinutes: 60, initialLookbackDays: 7, statsMaxAgeDays: 7 },
  cheapshark: { userAgent: 'game-deals/0.1', steamworksOnly: true, storeIds: [], players: 'steamcharts', requestsPerMinute: 20 },
  steam: { requestsPerMinute: 40 },
  ggdeals: { apiKey: '', region: 'ca', lookupsPerHour: 1000 },
  itad: { apiKey: '', country: 'CA', drm: [61], types: [1], shops: [], mature: false, requestsPerMinute: 120 },
  ranking: { minSteamReviews: 1000, minSteamScore: 70, minMetacritic: 70, requireMetacritic: false, minPeakPlayers: 0 },
  database: { path: './data/game-deals.db' },
};

// Environment variables win over the file, so the installer can keep the API keys out of the config.
export function loadConfig(path = process.env.GAME_DEALS_CONFIG ?? 'config.json'): Config {
  const file = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const config: Config = {
    source: file.source ?? defaults.source,
    server: { ...defaults.server, ...file.server },
    display: { ...defaults.display, ...file.display },
    sync: { ...defaults.sync, ...file.sync },
    cheapshark: { ...defaults.cheapshark, ...file.cheapshark },
    steam: { ...defaults.steam, ...file.steam },
    ggdeals: { ...defaults.ggdeals, ...file.ggdeals },
    itad: { ...defaults.itad, ...file.itad },
    ranking: { ...defaults.ranking, ...file.ranking },
    database: { ...defaults.database, ...file.database },
  };
  const env = process.env;
  if (env.ITAD_API_KEY) config.itad.apiKey = env.ITAD_API_KEY;
  if (env.GGDEALS_API_KEY) config.ggdeals.apiKey = env.GGDEALS_API_KEY;
  if (env.HOST) config.server.host = env.HOST;
  if (env.PORT) config.server.port = Number(env.PORT);
  if (env.DB_PATH) config.database.path = env.DB_PATH;
  if (config.source !== 'cheapshark' && config.source !== 'itad') {
    throw new Error(`Unknown source "${config.source}": use "cheapshark" or "itad"`);
  }
  if (!['steamcharts', 'steamspy', 'off'].includes(config.cheapshark.players)) {
    throw new Error(`Unknown cheapshark.players "${config.cheapshark.players}": use "steamcharts", "steamspy" or "off"`);
  }
  config.database.path = resolve(config.database.path);
  return config;
}
