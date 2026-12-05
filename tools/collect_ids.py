"""Pick Dark Carnival match ids to fetch replays for.

Reads OpenDota's public match feed: game_mode 19 (event) is Dark Carnival while Act 2 runs. Takes a
uniform random sample of the last `--hours` of runs that lasted at least --min-duration, and
writes one id per line. Ids already in `--skip` files are left out.

    python -I collect_ids.py --out ids.txt --count 2000 --skip data/seen_ids.txt
"""
import argparse
import json
import sys
import time
import urllib.parse
import urllib.request

API = "https://api.opendota.com/api"
# match ids grow by about 1.9M a day across all modes (measured 2026-12-05)
IDS_PER_HOUR = 80_000


def get(url, tries=4):
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "dc-brain/0.1"})
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except Exception as err:  # OpenDota times out now and then; wait and retry
            if attempt == tries - 1:
                raise
            print(f"retry after {err}", file=sys.stderr)
            time.sleep(10 * (attempt + 1))


def explorer(sql):
    return get(f"{API}/explorer?sql={urllib.parse.quote(sql)}")["rows"]


def newest_match_id():
    return max(m["match_id"] for m in get(f"{API}/publicMatches"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--hours", type=float, default=24)
    ap.add_argument("--count", type=int, default=2000)
    ap.add_argument("--min-duration", type=int, default=600, help="seconds; wipes in the first rooms teach little")
    ap.add_argument("--skip", action="append", default=[])
    args = ap.parse_args()

    skip = set()
    for path in args.skip:
        try:
            with open(path, encoding="utf-8") as f:
                skip.update(line.strip() for line in f if line.strip())
        except FileNotFoundError:
            pass

    top = newest_match_id()
    # replays take a few minutes to show up, so stay an hour behind the newest match
    hi = top - IDS_PER_HOUR
    lo = hi - int(args.hours * IDS_PER_HOUR)
    # One uniform sample: picking wins and losses separately would skew every win rate.
    # random() spreads it over the whole window instead of the oldest hours.
    rows = explorer(
        f"select match_id from public_matches where match_id between {lo} and {hi} "
        f"and game_mode = 19 and duration >= {args.min_duration} order by random() limit {args.count * 2}"
    )
    picked = [str(r["match_id"]) for r in rows if str(r["match_id"]) not in skip][: args.count]
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("\n".join(picked) + "\n")
    print(f"window {lo}..{hi}: {len(picked)} ids")


if __name__ == "__main__":
    main()
