// Decides what a freshly checked price means for a game. Only prices from the same series (GG.deals and Steam, in the
// region's currency) are ever compared: a source like CheapShark lists USD prices that would look like changes.

// Smaller moves are noise, e.g. stores that convert their prices daily.
const MIN_CHANGE = 0.02;
const DAY_MS = 86_400_000;
// A price that comes back within this time is the same deal, e.g. a store that was briefly out of stock.
export const SAME_DEAL_DAYS = 7;

export interface PricePoint {
  shopName: string;
  price: number;
  foundAt: string;
  // When the game was listed as a new deal at this price; null when it wasn't.
  listedAt: string | null;
}

export type Outcome = { write: 'insert' | 'update'; listedAt: string | null };

export const isDrop = (price: number, from: number) => price < from * (1 - MIN_CHANGE);

export function judgePrice(
  next: { price: number; cut: number; shopName: string },
  // The recorded prices, latest first.
  history: PricePoint[],
  // When the deal source last reported this game, used the first time a game is priced.
  reportedAt: string | null,
  now: Date,
): Outcome {
  const last = history[0];
  if (!last) return { write: 'insert', listedAt: next.cut > 0 ? reportedAt : null };
  if (!isDrop(next.price, last.price)) {
    const rose = isDrop(last.price, next.price);
    return rose ? { write: 'insert', listedAt: null } : { write: 'update', listedAt: last.listedAt };
  }
  if (next.cut <= 0) return { write: 'insert', listedAt: null };

  // Steam's sale shows up first; a slightly better price at another store right after is the same news.
  const age = now.getTime() - new Date(last.foundAt).getTime();
  if (last.listedAt && last.shopName === 'Steam' && next.shopName !== 'Steam' && age < DAY_MS) {
    return { write: 'update', listedAt: last.listedAt };
  }
  const since = now.getTime() - SAME_DEAL_DAYS * DAY_MS;
  // A price held until the next one was recorded.
  const same = history.find(
    (p, i) => i > 0 && p.listedAt && new Date(history[i - 1]!.foundAt).getTime() >= since && !isDrop(next.price, p.price),
  );
  return { write: 'insert', listedAt: same?.listedAt ?? now.toISOString() };
}
