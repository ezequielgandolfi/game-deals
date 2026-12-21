# game-deals

Pulls new PC deals every hour, stores them in SQLite with each game's Steam score, review count, Metascore, peak
players and historical low, and serves two pages:

- **New deals** (`/`): newest first, with toggles for *Good ranked only* (the `ranking` thresholds) and *Show hidden*
- **Waitlist** (`/waitlist`): the games you flagged

The first sync loads the last `sync.initialLookbackDays` of deals; later ones load only what changed since.

## Sources

`source` picks where deals come from:

- **`cheapshark`** (default, no key): deals from official stores only, no keyshops, via the
  [CheapShark API](https://apidocs.cheapshark.com/). Prices are in USD and shown converted (≈) to `display.currency`
  with daily ECB rates from [Frankfurter](https://frankfurter.dev). Peak players are yesterday's peak from
  [SteamSpy](https://steamspy.com). Store links go through CheapShark's redirect, as its terms require.
- **`itad`**: [IsThereAnyDeal](https://docs.isthereanydeal.com/), with prices in your country's currency and all-time
  peak players. Needs an API key (`itad.apiKey` or `ITAD_API_KEY`).

Hidden and waitlisted games keep their flags when you switch sources, matched by Steam app.

## Run locally

Needs Node 24.

```bash
cp config.example.json config.json
npm start                            # http://localhost:4300
```

`npm run sync` runs one sync and exits; `npm test` runs the tests.

CheapShark asks for a User-Agent that identifies the app. If it answers 403, add a way to reach you to
`cheapshark.userAgent`, e.g. `game-deals/0.1 (you@example.com)`.

## Config

| Key | Default | |
|---|---|---|
| `source` | `cheapshark` | `cheapshark` or `itad` |
| `display.currency` | `CAD` | Prices in another currency are converted to this one |
| `sync.intervalMinutes` | `60` | Time between syncs |
| `sync.initialLookbackDays` | `7` | How far back the first sync goes |
| `sync.statsMaxAgeDays` | `7` | Stats of a game with a new deal are refreshed when older than this |
| `cheapshark.steamworksOnly` | `true` | Only deals that redeem on Steam |
| `cheapshark.storeIds` | `[]` | [Store IDs](https://www.cheapshark.com/api/1.0/stores), empty for all |
| `cheapshark.steamspy` | `true` | Load peak players from SteamSpy |
| `cheapshark.requestsPerMinute` | `20` | CheapShark blocks apps that call it too often |
| `itad.country` | `CA` | Prices and currency |
| `itad.drm` | `[61]` | DRM filter (61 = Steam) |
| `itad.types` | `[1]` | 1 game, 2 DLC, 3 package |
| `itad.shops` | `[]` | Shop IDs, empty for all |
| `ranking.minSteamReviews` | `1000` | |
| `ranking.minSteamScore` | `70` | |
| `ranking.minMetacritic` | `70` | Only applied when the game has a Metascore… |
| `ranking.requireMetacritic` | `false` | …unless this is `true` |
| `ranking.minPeakPlayers` | `0` | |

## Install on Debian/Ubuntu

From a checkout on the machine:

```bash
sudo ./deploy/install.sh
```

It serves on port 4300 (zflow uses 4000 and 4100), keeps its own Node in `/opt/game-deals/node`, the database in
`/var/lib/game-deals` and the config in `/etc/game-deals`. Run it again after a `git pull` to update;
`--api-key <key>` stores an ITAD key, `--uninstall` removes it (`--purge` also deletes the data).

Data: [CheapShark](https://www.cheapshark.com), [SteamSpy](https://steamspy.com), [Frankfurter](https://frankfurter.dev).
