# game-deals

Pulls new PC deals every hour, stores them in SQLite with each game's Steam score, review count, Metascore, peak
players and historical low, and serves two pages:

- **New deals** (`/`): newest first, with toggles for *Good ranked only* (the `ranking` thresholds), *Good deals* (at
  least `display.goodDealDiscount` percent off) and *Show hidden*.
  With GG.deals prices on, *Include not on sale* adds the tracked games without a new deal, to find one and wait for it
- **Waitlist** (`/waitlist`): the games you flagged

Both can be searched by title. The search applies on top of the toggles.

Clicking a title opens its details: a larger cover, the price now, the all-time low, the lowest prices recorded over
the last 30 days, 90 days and year, and every store's current price with a link to each, fetched live from the source.
The recent lows come from the deals this service has stored, so they only reach as far back as its first sync.

The gear menu in the header shows the sync progress, step by step, and the service's latest 100 log lines. Both are
kept in memory, so they start over when the service restarts; `journalctl -u game-deals` has the full log.

The first sync loads the last `sync.initialLookbackDays` of deals; later ones load only what changed since.

## Sources

`source` picks where deals come from:

- **`cheapshark`** (default, no key): deals from official stores only, no keyshops, via the
  [CheapShark API](https://apidocs.cheapshark.com/). Prices are in USD and shown converted (≈) to `display.currency`
  with daily ECB rates from [Frankfurter](https://frankfurter.dev). Peak players are the all-time peak and its month
  from [SteamCharts](https://steamcharts.com), or yesterday's peak from [SteamSpy](https://steamspy.com) with
  `cheapshark.players`. Store links go through CheapShark's redirect, as its terms require.
- **`itad`**: [IsThereAnyDeal](https://docs.isthereanydeal.com/), with prices in your country's currency and all-time
  peak players. Needs an API key (`itad.apiKey` or `ITAD_API_KEY`).

### GG.deals prices

With a [GG.deals API key](https://gg.deals/api/) (`GGDEALS_API_KEY`, free for personal use), every sync also:

1. scans Steam's released games and tracks those that pass the review thresholds in `ranking`, run on Windows and aren't
   in Early Access or free to play, plus every game the deal source found on Steam;
2. looks up the best price in official stores, in your region's currency, for up to `ggdeals.lookupsPerHour` games:
   the waitlist first, then games with a new source deal or Steam price, then the ones unchecked for longest. With
   about 6,000 games a full pass takes 6 to 7 hours.

A tracked game shows the GG.deals or Steam price, whichever is lower, instead of the source's converted one. It becomes
a new deal when that price drops by more than 2%, and leaves *New deals* when it goes back up. The source's prices are
never compared with it: a deal there only asks for a price check. A game's first check just records its price, unless
the source had listed it. Editions sold under another title keep the source's price.

GG.deals doesn't say which store has the price, so those link to its page for the game.

Hidden and waitlisted games keep their flags when you switch sources, matched by Steam app.

Each new game is checked once on Steam to tell games from DLCs. DLCs get a *DLC of …* tag and are left out of
*Good ranked only*. A deal without a Steam app is matched by its exact title; editions Steam sells as packages
(e.g. *Deluxe Edition*) stay unknown, and since they have no reviews they don't rank either.

## Run locally

Needs Node 24.

```bash
cp config.example.json config.json
npm start                            # http://localhost:4300
```

For GG.deals prices, put `GGDEALS_API_KEY=<key>` in a `.env` file, which git ignores.

`npm run sync` runs one sync and exits; `npm test` runs the tests.

`npm run sync -- --rescan-days 14` rescans instead: it fetches the deals of the last 14 days and refreshes the stats
and Steam info of every game in them, even ones that are up to date. Useful after an update that collects new data.

CheapShark asks for a User-Agent that identifies the app. If it answers 403, add a way to reach you to
`cheapshark.userAgent`, e.g. `game-deals/0.1 (you@example.com)`.

## Config

| Key | Default | |
|---|---|---|
| `source` | `cheapshark` | `cheapshark` or `itad` |
| `display.currency` | `CAD` | Prices in another currency are converted to this one |
| `display.goodDealDiscount` | `25` | Lowest discount, in percent of the regular price, that *Good deals* shows |
| `sync.intervalMinutes` | `60` | Time between syncs |
| `sync.initialLookbackDays` | `7` | How far back the first sync goes |
| `sync.statsMaxAgeDays` | `7` | Stats of a game with a new deal are refreshed when older than this |
| `cheapshark.steamworksOnly` | `true` | Only deals that redeem on Steam |
| `cheapshark.storeIds` | `[]` | [Store IDs](https://www.cheapshark.com/api/1.0/stores), empty for all |
| `cheapshark.players` | `steamcharts` | Peak players: `steamcharts` (all-time), `steamspy` (yesterday) or `off` |
| `cheapshark.requestsPerMinute` | `20` | CheapShark blocks apps that call it too often |
| `steam.requestsPerMinute` | `40` | Steam allows about 200 per 5 minutes |
| `ggdeals.region` | `ca` | [Region](https://gg.deals/api/prices/) of the GG.deals and Steam prices |
| `ggdeals.lookupsPerHour` | `1000` | GG.deals allows 1000 games an hour |
| `itad.country` | `CA` | Prices and currency |
| `itad.drm` | `[61]` | DRM filter (61 = Steam) |
| `itad.types` | `[1]` | 1 game, 2 DLC, 3 package |
| `itad.shops` | `[]` | Shop IDs, empty for all |
| `ranking.minSteamReviews` | `1000` | |
| `ranking.minSteamScore` | `70` | |
| `ranking.minMetacritic` | `70` | Only applied when the game has a Metascore… |
| `ranking.requireMetacritic` | `false` | …unless this is `true` |
| `ranking.minPeakPlayers` | `0` | Compared with whichever peak `players` loads |

## Install on Debian/Ubuntu

From a checkout on the machine:

```bash
sudo ./deploy/install.sh
```

It serves on port 4300 (zflow uses 4000 and 4100), keeps its own Node in `/opt/game-deals/node`, the database in
`/var/lib/game-deals` and the config in `/etc/game-deals`. Run it again to update:

```bash
# remove any previous download
rm -rf /tmp/game-deals-main

curl -fsSL https://github.com/ezequielgandolfi/game-deals/archive/refs/heads/main.tar.gz | tar -xz -C /tmp && sudo bash /tmp/game-deals-main/deploy/install.sh
```

An update asks whether to rescan recent deals and how many days back (up to 104); the service runs the rescan in
the background after it restarts. `--rescan <days>` or `--no-rescan` answer it up front, `--api-key <key>` stores an
ITAD key, `--ggdeals-key <key>` a GG.deals key, and `--uninstall` removes the service (`--purge` also deletes the data).

Data: [CheapShark](https://www.cheapshark.com), [Steam](https://store.steampowered.com), [SteamCharts](https://steamcharts.com), [SteamSpy](https://steamspy.com),
[GG.deals](https://gg.deals), [Frankfurter](https://frankfurter.dev).
