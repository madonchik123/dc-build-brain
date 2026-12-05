"""Download replays for the salts the bot found and run the parser on each.

    python -I fetch_replays.py --salts salts.jsonl --dir replays --parser ../parser/target/release/dc_replay
        --out rows.jsonl [--keep] [--workers 8]

Output is appended to --out; matches already there are skipped.
"""
import argparse
import concurrent.futures as cf
import json
import os
import subprocess
import sys
import threading
import urllib.request

lock = threading.Lock()


def replay_url(row):
    return f"http://replay{row['cluster']}.valve.net/570/{row['match_id']}_{row['salt']}.dem.bz2"


def download(row, folder):
    path = os.path.join(folder, f"{row['match_id']}.dem.bz2")
    if os.path.exists(path):
        return path
    req = urllib.request.Request(replay_url(row), headers={"User-Agent": "dc-brain/0.1"})
    tmp = path + ".part"
    # the replay servers sometimes stop sending halfway; a fresh request usually goes through
    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=45) as r, open(tmp, "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            break
        except Exception:
            if os.path.exists(tmp):
                os.remove(tmp)
            if attempt == 1:
                raise
    os.replace(tmp, path)
    return path


def handle(row, args, out):
    try:
        path = download(row, args.dir)
    except Exception as err:
        return f"{row['match_id']}: download failed: {err}"
    try:
        result = subprocess.run(
            [args.parser, "extract", path, str(row["match_id"])],
            capture_output=True, text=True, timeout=300,
        )
        if result.returncode != 0:
            return f"{row['match_id']}: parse failed: {result.stderr.strip()[-300:]}"
        with lock:
            out.write(result.stdout if result.stdout.endswith("\n") else result.stdout + "\n")
            out.flush()
        return None
    finally:
        if not args.keep and os.path.exists(path):
            os.remove(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--salts", required=True)
    ap.add_argument("--dir", default="replays")
    ap.add_argument("--parser", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(args.dir, exist_ok=True)

    done = set()
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    done.add(str(json.loads(line)["match_id"]))

    rows = []
    with open(args.salts, encoding="utf-8") as f:
        for line in f:
            row = json.loads(line)
            # replay_state 0 = available; no salt means the GC didn't know the match
            if row.get("salt") and row.get("replay_state", 0) == 0 and str(row["match_id"]) not in done:
                rows.append(row)
    print(f"{len(rows)} replays to fetch, {len(done)} already parsed")

    failed = 0
    with open(args.out, "a", encoding="utf-8") as out, cf.ThreadPoolExecutor(args.workers) as pool:
        for n, err in enumerate(pool.map(lambda r: handle(r, args, out), rows), 1):
            if err:
                failed += 1
                print(err, file=sys.stderr)
            if n % 50 == 0:
                print(f"{n}/{len(rows)} ({failed} failed)")
    print(f"done: {len(rows) - failed} parsed, {failed} failed")


if __name__ == "__main__":
    main()
