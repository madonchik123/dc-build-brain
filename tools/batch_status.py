"""Progress of a local batch, redrawn every few seconds. Ctrl+C to stop.

    python -I tools/batch_status.py [--work local_batch] [--every 5]
"""
import argparse
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def lines(path):
    try:
        with open(path, encoding="utf-8") as f:
            return sum(1 for line in f if line.strip())
    except OSError:
        return 0


def bar(done, total, width=40):
    share = done / total if total else 0
    fill = int(width * share)
    return f"[{'#' * fill}{'.' * (width - fill)}] {done}/{total} {share * 100:5.1f}%"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", default=os.path.join(ROOT, "local_batch"))
    ap.add_argument("--every", type=float, default=5)
    args = ap.parse_args()
    w = args.work
    history = []
    while True:
        ids, salts = lines(os.path.join(w, "ids.txt")), lines(os.path.join(w, "salts.jsonl"))
        target, parsed = lines(os.path.join(w, "with_salt.jsonl")), lines(os.path.join(w, "rows.jsonl"))
        packed = [f for f in os.listdir(w) if f.endswith("-local.jsonl.gz")] if os.path.isdir(w) else []
        now = time.time()
        if packed:
            stage, text = "done", f"uploaded {packed[-1]}"
        elif target:
            history.append((now, parsed))
            history[:] = [h for h in history if now - h[0] <= 300]
            eta = ""
            if len(history) > 1 and history[-1][1] > history[0][1]:
                rate = (history[-1][1] - history[0][1]) / (history[-1][0] - history[0][0])
                left = (target - parsed) / rate
                eta = f"  {rate * 60:.0f}/min, about {int(left // 3600)}h {int(left % 3600 // 60):02d}m left"
            stage, text = "replays", bar(parsed, target) + eta
        elif ids:
            stage, text = "salts", bar(salts, ids)
        else:
            stage, text = "ids", "picking matches"
        sys.stdout.write(f"\r{time.strftime('%H:%M:%S')}  {stage:8} {text}\033[K")
        sys.stdout.flush()
        if packed:
            print()
            return
        time.sleep(args.every)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print()
