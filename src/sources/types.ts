export interface Deal {
  gameId: string;
  title: string;
  slug: string | null;
  image: string | null;
  appid: number | null;
  shopId: number;
  shopName: string;
  price: number;
  regular: number;
  currency: string;
  cut: number;
  voucher: string | null;
  flag: 'H' | 'N' | 'S' | null;
  foundAt: string;
  expiry: string | null;
  url: string;
  // Sources that list review data with the deal fill these, so a game ranks before its stats load.
  reviews?: { steamScore: number | null; steamReviews: number | null; metacritic: number | null };
  releaseDate?: string | null;
  historyLow?: HistoryLow | null;
}

export interface HistoryLow {
  price: number;
  currency: string;
  at: string | null;
}

// Only the fields a source knows are set; the rest keep what's stored.
export interface GameStats {
  gameId: string;
  appid?: number | null;
  releaseDate?: string | null;
  earlyAccess?: boolean;
  steamScore?: number | null;
  steamReviews?: number | null;
  metacritic?: number | null;
  peakPlayers?: number | null;
  peakAt?: string | null;
  historyLow?: HistoryLow | null;
}

export interface StatsRequest {
  gameId: string;
  appid: number | null;
}

export interface Credit {
  name: string;
  url: string;
}

export interface StorePrice {
  shopName: string;
  price: number;
  regular: number;
  currency: string;
  cut: number;
  url: string;
}

export interface DealSource {
  name: 'itad' | 'cheapshark';
  // What the peak players number means for this source, shown in the pages.
  peakLabel: string;
  // Sites the data comes from, credited in the pages.
  credits: Credit[];
  // onPage reports each page fetched, and how many there are when the source says.
  fetchDeals(hours: number, onPage?: (page: number, pages: number | null) => void): Promise<Deal[]>;
  loadStats(games: StatsRequest[]): AsyncIterable<GameStats>;
  // Every store's current price for a game, cheapest first; null when the source can't tell. Games from elsewhere are
  // found by their Steam app.
  storePrices?(gameId: string, appid: number | null): Promise<StorePrice[] | null>;
}
