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

`.github/workflows/dc-brain.yml` runs all of it daily on GitHub Actions. Raw rows go to the `dc-brain-rows`
release (30 days). The site files go to the `dc-brain-data` branch, which GitHub Pages can serve.

## Setup

- **Bot account:** use a spare Steam account with Dota 2 in its library, not your main one. Run
  `node bot/login.js` once and enter the name, password and Steam Guard code yourself. It saves
  `bot/.refresh_token`, which lasts about 200 days. Add it to the repo:
  `gh secret set STEAM_REFRESH_TOKENS < bot/.refresh_token`
- **Pages:** Settings > Pages > Deploy from branch `dc-brain-data`, folder `/`.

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
