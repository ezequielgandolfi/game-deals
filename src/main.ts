import { loadConfig } from './config.ts';
import { Store } from './db.ts';
import { createApp } from './server.ts';
import { createCheapSharkSource } from './sources/cheapshark.ts';
import { createItadSource } from './sources/itad.ts';
import { startScheduler, syncOnce } from './sync.ts';

const config = loadConfig();
if (config.source === 'itad' && !config.itad.apiKey) {
  console.error('The itad source needs an API key: set itad.apiKey in the config or the ITAD_API_KEY variable');
  process.exit(1);
}

const store = new Store(config.database.path);
const source = config.source === 'itad' ? createItadSource(config.itad) : createCheapSharkSource(config.cheapshark);

if (process.argv.includes('--sync-once')) {
  await syncOnce(config, store, source);
  process.exit(0);
}

const server = createApp(config, store, source);
server.listen(config.server.port, config.server.host, () => {
  console.log(`[http] listening on http://${config.server.host}:${config.server.port} (source: ${source.name})`);
});
startScheduler(config, store, source);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    store.db.close();
    process.exit(0);
  });
}
