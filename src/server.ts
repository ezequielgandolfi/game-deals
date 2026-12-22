import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { converter } from './rates.ts';
import type { DealSource } from './sources/types.ts';
import { recentLogs, syncProgress } from './status.ts';
import { renderDetails, renderLogs, renderPage, renderRows, renderSyncProgress } from './views.ts';

const PAGE_SIZE = 50;
const ACTION = /^\/games\/((?:cs|itad):[0-9a-f-]+)\/(hide|unhide|waitlist|unwaitlist)$/;
const DETAILS = /^\/games\/((?:cs|itad):[0-9a-f-]+)$/;
const LOG_LINES = 100;
const STORE_PRICES_TIMEOUT_MS = 8_000;

function send(res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

// Live store prices are a nice-to-have in the details: a slow or failing lookup falls back to the stored deal.
async function storePrices(source: DealSource, id: string) {
  if (!source.storePrices) return null;
  const timeout = new Promise<null>((done) => setTimeout(done, STORE_PRICES_TIMEOUT_MS, null).unref());
  try {
    return await Promise.race([source.storePrices(id), timeout]);
  } catch (err) {
    console.warn(`[http] store prices for ${id} failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

export function createApp(config: Config, store: Store, source: DealSource) {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/waitlist')) {
        const waitlist = url.pathname === '/waitlist';
        const offset = Math.max(Math.floor(Number(url.searchParams.get('offset'))) || 0, 0);
        const goodOnly = !waitlist && url.searchParams.get('good') !== '0';
        const showHidden = waitlist || url.searchParams.get('hidden') === '1';
        const { rows, total } = store.listDeals({
          ranking: config.ranking,
          goodOnly,
          showHidden,
          waitlistOnly: waitlist,
          limit: PAGE_SIZE,
          offset,
        });
        const model = {
          page: waitlist ? ('waitlist' as const) : ('deals' as const),
          rows,
          total,
          hasMore: offset + rows.length < total,
          goodOnly,
          showHidden,
          ranking: config.ranking,
          lastSync: store.lastSync(),
          convert: converter(store, config.display.currency),
          peakLabel: source.peakLabel,
          credits: source.credits,
        };
        // The infinite scroller asks for just the next rows.
        if (url.searchParams.get('rows') === '1') {
          res.setHeader('X-Has-More', model.hasMore ? '1' : '0');
          return send(res, 200, renderRows(model));
        }
        return send(res, 200, renderPage(model));
      }

      const details = req.method === 'GET' ? DETAILS.exec(decodeURIComponent(url.pathname)) : null;
      if (details) {
        const found = store.gameDetails(details[1]!);
        if (!found) return send(res, 404, 'Not found', 'text/plain');
        return send(
          res,
          200,
          renderDetails({
            ...found,
            stores: await storePrices(source, details[1]!),
            convert: converter(store, config.display.currency),
            ranking: config.ranking,
            peakLabel: source.peakLabel,
          }),
        );
      }

      if (req.method === 'GET' && url.pathname === '/status/sync') {
        return send(res, 200, renderSyncProgress(syncProgress.snapshot(), store.lastSync()));
      }

      if (req.method === 'GET' && url.pathname === '/status/logs') {
        return send(res, 200, renderLogs(recentLogs(LOG_LINES)));
      }

      const action = req.method === 'POST' ? ACTION.exec(url.pathname) : null;
      if (action) {
        const [, id, verb] = action;
        if (verb === 'hide' || verb === 'unhide') store.setFlag(id!, 'hidden', verb === 'hide');
        else store.setFlag(id!, 'waitlisted', verb === 'waitlist');
        if (req.headers.accept?.includes('application/json')) return send(res, 200, '{"ok":true}', 'application/json');
        res.writeHead(303, { Location: req.headers.referer ?? '/' });
        return res.end();
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, JSON.stringify({ ok: true, lastSync: store.lastSync() }), 'application/json');
      }

      send(res, 404, 'Not found', 'text/plain');
    } catch (err) {
      console.error('[http]', err);
      send(res, 500, 'Something went wrong', 'text/plain');
    }
  });
}
