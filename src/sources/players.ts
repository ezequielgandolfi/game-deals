import { pacedFetch, type PacedFetch } from './http.ts';
import type { Credit } from './types.ts';

export type PlayersOption = 'steamcharts' | 'steamspy' | 'off';

export interface Peak {
  players: number | null;
  // When the peak happened, if the source knows.
  at: string | null;
}

export interface PlayerSource {
  label: string;
  credit: Credit;
  peak(appid: number): Promise<Peak>;
}

// SteamCharts has no documented API; its charts load this monthly series, whose highest point is the all-time peak.
export function steamCharts(http: PacedFetch): PlayerSource {
  return {
    label: 'All-time peak players (SteamCharts)',
    credit: { name: 'SteamCharts', url: 'https://steamcharts.com' },
    async peak(appid) {
      const series = (await http.json<[number, number | null][]>(`https://steamcharts.com/app/${appid}/chart-data.json`))
        ?.body;
      let best: [number, number] | null = null;
      for (const [time, players] of series ?? []) {
        if (players != null && (!best || players > best[1])) best = [time, players];
      }
      return best ? { players: best[1], at: new Date(best[0]).toISOString() } : { players: null, at: null };
    },
  };
}

export function steamSpy(http: PacedFetch): PlayerSource {
  return {
    label: "Yesterday's peak players (SteamSpy)",
    credit: { name: 'SteamSpy', url: 'https://steamspy.com' },
    async peak(appid) {
      const app = (
        await http.json<{ appid: number; ccu?: number }>(`https://steamspy.com/api.php?request=appdetails&appid=${appid}`)
      )?.body;
      return { players: app?.appid === appid ? (app.ccu ?? null) : null, at: null };
    },
  };
}

// Both sites are free and unmetered, so they get one request per second.
export function createPlayerSource(option: PlayersOption, userAgent: string, http?: PacedFetch): PlayerSource | null {
  if (option === 'off') return null;
  const fetcher = http ?? pacedFetch(option, 60, { 'User-Agent': userAgent });
  return option === 'steamspy' ? steamSpy(fetcher) : steamCharts(fetcher);
}
