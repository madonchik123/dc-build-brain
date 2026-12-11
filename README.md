# DC Build Brain

Build stats for Dark Carnival: Midway of Madness, learned from real replays. For every hero and
difficulty it shows what winning runs do: build path, skill order, augments and the items they
sit in, souvenirs, what people pick at each event NPC, how often shop cards get bought, and
which teammates pair well.

## How it works

1. `tools/collect_ids.py` picks a uniform random sample of recent Dark Carnival runs
   (`game_mode` 19) from OpenDota's public match list.
2. `bot/salts.js` asks the Dota game coordinator for each match's replay salt, logged in as a
   bot account with a saved refresh token.
3. `tools/fetch_replays.py` downloads each replay from Valve and runs the parser on it.
4. `parser/` (Rust, `dc_replay extract`) reads one replay into one JSON line. It captures
   difficulty, the round reached, and per player: the skill order, items by round, augments by
   item and socket, souvenirs, lives, shop offers vs buys, and event NPC choices.
5. `tools/aggregate.py` turns the rows into `meta.json`.
6. `site/index.html` shows `meta.json` as a static page.

`.github/workflows/dc-brain.yml` runs all of it on GitHub Actions. Raw rows go to the `dc-brain-rows`
release (30 days). The site files go to the `dc-brain-data` branch, which GitHub Pages can serve.

## Schedule

The workflow is triggered every 3 hours, but a round only runs once the published data is at least
5 hours old (`version.txt` on `dc-brain-data` is the clock). That gives 4 rounds a day and, more
usefully, turns a slot GitHub's scheduler skips into a 3-hour delay instead of a 12-hour hole.
Manual dispatches always run. The site shows how old the data is and when the next round is due,
and turns amber when a round is overdue.

## Setup

- **Bot accounts:** use spare Steam accounts with Dota 2 in their library, not your main one. Run
  `node bot/login_many.js bot/accounts.txt` once; it logs each account in, grants the free Dota 2
  license if needed, and writes refresh tokens to `bot/.refresh_tokens` (they last about 200 days).
  Check which tokens still work with `node bot/audit_tokens.js`.
- **Secrets:** GitHub caps one secret at 48 KB, so both lists are packed into as few numbered
  secrets as the cap allows. From the repo root:
  `pwsh tools/set_steam_secrets.ps1 -Proxies bot/proxies_checked.txt`. It sets
  `STEAM_REFRESH_TOKENS_1..N` and `STEAM_PROXIES_1..N`, and `salts.js` reads and merges them
  (plus the old unsuffixed names if they are still there).
- **Proxies:** the GC rides the Steam CM connection, so the proxy's IP becomes the account's IP.
  A proxy that lets the login through and then blocks MatchDetails is worse than no proxy.
  Test any list first with `node bot/proxy_check.js my_list.txt`; it keeps only proxies that
  actually return a salt. Free public lists are not usable here (about 4 in 2,300 work, and they
  die within hours).
- **Pages:** Settings > Pages > Deploy from branch `dc-brain-data`, folder `/`.

## Rate limits

Both counters live in a ledger on the `dc-brain-data` branch and are enforced, not estimated:

| limit | value | enforced by |
|---|---|---|
| requests per account per UTC day | 100 | `--account-daily` |
| requests per IP per UTC day | 500 | `--ip-daily` |
| accounts behind one IP per day | 4 | `--accounts-per-ip` |

`node bot/capacity.js --accounts N --proxies P` prints what the day holds and which limit binds.
The schedule is 4 runs a day, so each account gets `--per-account 25` per run. Going over these
is how accounts get shadowbanned: 100 requests in one run is fine, 100 four times in a day is not.

`node bot/health_report.js` shows what the runs learned — banned accounts, accounts that are only
throttled until the UTC reset, dead proxies, GC-blocking proxies, and throttled IPs. Verdicts are
decided from evidence, not guesses: a timeout only counts against an account when another account
answered that same match, and an ambiguous lane gets one control request through the other road
(direct → proxy, proxy → direct) to see who is at fault.

Every run starts with a canary: one account, three matches, and if nothing answers it tries the
other road before giving up. When the GC ignores MatchDetails for everyone — a service fault, not
an account one — the run prints why and stops in seconds instead of spending the whole day's
budget proving it. `--no-canary` skips the check.

`--accounts-per-ip` is a comfort setting, not a hard law: with 10 proxies, 4 accounts each covers
40 of the pool, so raise it (or the proxy count) when the account pool is bigger than 4 × proxies.

## Local run

```
cd parser && cargo build --release
python -I tools/collect_ids.py --out ids.txt --count 50 --hours 6
node bot/salts.js ids.txt salts.jsonl
python -I tools/fetch_replays.py --salts salts.jsonl --parser parser/target/release/dc_replay --out rows/rows.jsonl
python -I tools/aggregate.py --rows rows --ids data/item_ids.json --out site/meta.json
cp data/names.json site/   # then serve site/ (python -m http.server -d site)
```

## Things worth knowing

- **Compression:** replay URLs end in `.dem.bz2`, but the files are zstd. A few are damaged on
  Valve's side and get skipped.
- **Vendored parser:** `parser/vendor/source2-demo` is source2-demo 0.6.0 with one change: the
  field-path buffer grows past 8192, which Dark Carnival's big entities need.
- **Shop ids:** they are zigzag-encoded (raw / 2 = item id). The parser also logs `id_pairs`
  (shop id seen with the item that appeared) so a remapped patch shows up in the data.
- **Difficulty:** it's stored from 1 = Clown up to 6 = Insanity, and Insanity can go higher.
- **Ids and names:** `data/item_ids.json` and `data/names.json` come from the game files
  (`tools/gen_names.py`). Regenerate them after a patch that adds items.
