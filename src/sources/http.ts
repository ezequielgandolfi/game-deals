const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export interface PacedFetch {
  // Resolves to null on 404.
  json<T>(url: string, headers?: Record<string, string>): Promise<{ body: T; headers: Headers } | null>;
}

// Spaces requests out to the given rate and waits out 429s, as every source asks clients to.
export function pacedFetch(name: string, requestsPerMinute: number, baseHeaders: Record<string, string> = {}): PacedFetch {
  const gap = 60_000 / requestsPerMinute;
  let nextSlot = 0;

  return {
    async json<T>(url: string, headers: Record<string, string> = {}) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const wait = nextSlot - Date.now();
        nextSlot = Math.max(nextSlot, Date.now()) + gap;
        if (wait > 0) await sleep(wait);

        const res = await fetch(url, { headers: { Accept: 'application/json', ...baseHeaders, ...headers } });
        if (res.status === 429) {
          const retryAfter = Number(res.headers.get('retry-after')) || 60;
          console.warn(`[${name}] rate limited, waiting ${retryAfter}s`);
          await sleep(retryAfter * 1000);
          continue;
        }
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`${name} answered ${res.status} for ${new URL(url).pathname}`);
        return { body: (await res.json()) as T, headers: res.headers };
      }
      throw new Error(`${name} kept rate limiting`);
    },
  };
}
