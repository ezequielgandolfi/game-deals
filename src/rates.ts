import type { Store } from './db.ts';

const MAX_AGE_MS = 12 * 3_600_000;

// ECB reference rates from Frankfurter: free, keyless, updated once a working day.
export async function refreshRates(store: Store, bases: string[], quote: string, now = new Date()) {
  const known = new Map(store.rates().map((r) => [`${r.base}:${r.quote}`, r.fetched_at]));
  for (const base of new Set(bases)) {
    if (base === quote) continue;
    const fetchedAt = known.get(`${base}:${quote}`);
    if (fetchedAt && now.getTime() - new Date(fetchedAt).getTime() < MAX_AGE_MS) continue;
    try {
      const res = await fetch(`https://api.frankfurter.dev/v1/latest?base=${base}&symbols=${quote}`);
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const body = (await res.json()) as { rates: Record<string, number> };
      const rate = body.rates[quote];
      if (rate) store.saveRate(base, quote, rate, now);
    } catch (err) {
      console.warn(`[rates] couldn't load ${base}→${quote}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

export type Converter = (amount: number, currency: string) => { amount: number; currency: string; converted: boolean };

export function converter(store: Store, quote: string): Converter {
  const rates = new Map(store.rates().filter((r) => r.quote === quote).map((r) => [r.base, r.rate]));
  return (amount, currency) => {
    const rate = currency === quote ? null : rates.get(currency);
    return rate ? { amount: amount * rate, currency: quote, converted: true } : { amount, currency, converted: false };
  };
}
