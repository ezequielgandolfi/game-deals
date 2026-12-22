import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from './config.ts';
import { Store } from './db.ts';
import { createApp } from './server.ts';
import { createCheapSharkSource } from './sources/cheapshark.ts';
import { createGgDeals } from './sources/ggdeals.ts';
import { createItadSource } from './sources/itad.ts';
import { createPlayerSource } from './sources/players.ts';
import { createSteamCatalog } from './sources/steamcatalog.ts';
import { captureLogs } from './status.ts';
import { createSteamLookup } from './steam.ts';
import { createTracker } from './tracker.ts';
import { startScheduler, syncOnce, type RescanRequest } from './sync.ts';

captureLogs();
const config = loadConfig();
if (config.source === 'itad' && !config.itad.apiKey) {
  console.error('The itad source needs an API key: set itad.apiKey in the config or the ITAD_API_KEY variable');
  process.exit(1);
}

// A rescan is asked for with --rescan-days, or by the installer leaving a `rescan-days` file next to the database,
// which is removed once the rescan succeeds.
function rescanRequest(): RescanRequest | null {
  const flag = process.argv.indexOf('--rescan-days');
  const file = join(dirname(config.database.path), 'rescan-days');
  const fromFile = flag < 0 && existsSync(file);
  const value = flag >= 0 ? process.argv[flag + 1] : fromFile ? readFileSync(file, 'utf8').trim() : null;
  if (value == null) return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1) {
    console.error(`A rescan needs a whole number of days, got "${value}"${fromFile ? `; ignoring ${file}` : ''}`);
    if (!fromFile) process.exit(1);
    rmSync(file, { force: true });
    return null;
  }
  console.log(`[sync] rescan of the last ${days} days requested`);
  return { days, done: () => fromFile && rmSync(file, { force: true }) };
}

const store = new Store(config.database.path);
const source = config.source === 'itad' ? createItadSource(config.itad) : createCheapSharkSource(config.cheapshark);
const steam = createSteamLookup(config.steam);
const rescan = rescanRequest();

function startTracking() {
  if (!config.ggdeals.apiKey) return null;
  const catalog = createSteamCatalog(config.ggdeals.region);
  store.tracking = true;
  store.trackedCurrency = catalog.currency;
  const players = createPlayerSource(config.cheapshark.players, config.cheapshark.userAgent);
  return createTracker(config, store, { steam: catalog, gg: createGgDeals(config.ggdeals), players });
}
const tracker = startTracking();

if (process.argv.includes('--sync-once')) {
  const ok = await syncOnce(config, store, source, steam, { rescanDays: rescan?.days, tracker });
  if (ok) rescan?.done();
  process.exit(ok ? 0 : 1);
}

const server = createApp(config, store, source);
server.listen(config.server.port, config.server.host, () => {
  console.log(`[http] listening on http://${config.server.host}:${config.server.port} (source: ${source.name}${tracker ? ' + gg.deals' : ''})`);
});
startScheduler(config, store, source, steam, rescan, tracker);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    store.db.close();
    process.exit(0);
  });
}
