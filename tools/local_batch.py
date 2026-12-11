"""One batch on this machine, the same way the workflow does it, then a publish-only workflow run.

    python -I tools/local_batch.py [--count 2500] [--hours 24] [--workers 8] [--resume]

--resume picks a stopped batch up at the replay downloads: the salts it already has and the
rows already parsed are kept. Uses bot/.refresh_tokens and bot/.proxies, and shares the daily
budget/health ledgers (bot/.budget.json, bot/.health.json) with the CI runs. The rows go to the
dc-brain-rows release as rows-<date>-local.jsonl.gz and the batch is noted in BATCHES.md.
"""
import argparse
import datetime
import gzip
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(cmd, **kw):
    print(">", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True, cwd=kw.pop("cwd", ROOT), **kw)


def count_lines(path):
    if not os.path.exists(path):
        return 0
    with open(path, encoding="utf-8") as f:
        return sum(1 for line in f if line.strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", type=int, default=2500)
    ap.add_argument("--hours", type=float, default=24)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--work", default=os.path.join(ROOT, "local_batch"))
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args()

    os.makedirs(args.work, exist_ok=True)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M")
    seen = os.path.join(args.work, "seen_ids.txt")
    ids = os.path.join(args.work, "ids.txt")
    salts = os.path.join(args.work, "salts.jsonl")
    rows = os.path.join(args.work, "rows.jsonl")

    with_salt = os.path.join(args.work, "with_salt.jsonl")
    if args.resume and count_lines(with_salt):
        print(f"resuming: {count_lines(with_salt)} salts, {count_lines(rows)} rows parsed")
    else:
        # skip what the daily runs already asked
        run(["git", "fetch", "--depth", "1", "origin", "dc-brain-data"])
        with open(seen, "w", encoding="utf-8") as f:
            subprocess.run(["git", "show", "FETCH_HEAD:seen_ids.txt"], cwd=ROOT, stdout=f, check=False)

        run([sys.executable, "-I", "tools/collect_ids.py", "--out", ids, "--count", str(args.count),
             "--hours", str(args.hours), "--skip", seen])
        # Same daily budget and health ledger as CI, so a local batch cannot push an
        # account past its per-day ceiling or re-use a proxy that was proven dead.
        run(["node", "salts.js", ids, salts,
             "--state", ".budget.json", "--health", ".health.json",
             "--concurrency", "20", "--inflight", "4", "--per-account", "25",
             "--account-daily", "100", "--ip-daily", "500", "--accounts-per-ip", "4",
             "--account-rate", "5", "--login-rate", "2",
             "--timeout", "8", "--silent-after", "5"],
            cwd=os.path.join(ROOT, "bot"))
        with open(salts, encoding="utf-8") as src, open(with_salt, "w", encoding="utf-8") as dst:
            dst.writelines(line for line in src if line.strip() and json.loads(line).get("salt"))

    parser = os.path.join(ROOT, "parser", "target", "release", "dc_replay" + (".exe" if os.name == "nt" else ""))
    if not os.path.exists(parser):
        run(["cargo", "build", "--release", "--locked"], cwd=os.path.join(ROOT, "parser"))
    run([sys.executable, "-I", "tools/fetch_replays.py", "--salts", with_salt, "--dir", os.path.join(args.work, "replays"),
         "--parser", parser, "--out", rows, "--workers", str(args.workers)])

    parsed = count_lines(rows)
    if parsed == 0:
        sys.exit("nothing parsed, nothing to upload")
    packed = os.path.join(args.work, f"rows-{stamp}-local.jsonl.gz")
    with open(rows, "rb") as src, gzip.open(packed, "wb", compresslevel=9) as dst:
        shutil.copyfileobj(src, dst)
    if subprocess.run(["gh", "release", "view", "dc-brain-rows"], cwd=ROOT, capture_output=True).returncode != 0:
        run(["gh", "release", "create", "dc-brain-rows", "--title", "DC Build Brain rows",
             "--notes", "Parsed Dark Carnival replays.", "--prerelease"])
    run(["gh", "release", "upload", "dc-brain-rows", packed, "--clobber"])
    run(["gh", "workflow", "run", "dc-brain.yml", "-f", "publish_only=true"])

    with open(os.path.join(ROOT, "BATCHES.md"), "a", encoding="utf-8") as f:
        f.write(f"| {stamp} UTC | local | {count_lines(ids)} | {count_lines(with_salt)} | {parsed} |\n")
    print(f"done: {count_lines(ids)} ids, {count_lines(with_salt)} salts, {parsed} parsed -> {os.path.basename(packed)}")


if __name__ == "__main__":
    main()
