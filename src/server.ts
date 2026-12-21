import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { converter } from './rates.ts';
import type { DealSource } from './sources/types.ts';
import { renderPage } from './views.ts';

const PAGE_SIZE = 50;
const ACTION = /^\/games\/((?:cs|itad):[0-9a-f-]+)\/(hide|unhide|waitlist|unwaitlist)$/;

function send(res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

export function createApp(config: Config, store: Store, source: DealSource) {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/waitlist')) {
        const waitlist = url.pathname === '/waitlist';
        const pageNumber = Math.max(Number(url.searchParams.get('page')) || 1, 1);
        const goodOnly = !waitlist && url.searchParams.get('good') !== '0';
        const showHidden = waitlist || url.searchParams.get('hidden') === '1';
        const { rows, total } = store.listDeals({
          ranking: config.ranking,
          goodOnly,
          showHidden,
          waitlistOnly: waitlist,
          limit: PAGE_SIZE,
          offset: (pageNumber - 1) * PAGE_SIZE,
        });
        return send(
          res,
          200,
          renderPage({
            page: waitlist ? 'waitlist' : 'deals',
            rows,
            total,
            pageNumber,
            pageSize: PAGE_SIZE,
            goodOnly,
            showHidden,
            ranking: config.ranking,
            lastSync: store.lastSync(),
            convert: converter(store, config.display.currency),
            peakLabel: source.peakLabel,
            credits: source.credits,
          }),
        );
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
