"""Parsed replays -> per hero and difficulty stats on what winners do.

    python -I aggregate.py --rows data/rows --ids data/item_ids.json --out site/meta.json
"""
import argparse
import re
import collections
import glob
import gzip
import json
import os
import statistics
import time

AUGMENT_PREFIX = "item_dark_carnival_affix_"
RELIC_PREFIX = "item_dark_carnival_relic_"
CHECKPOINTS = (4, 9)  # rounds that end stage 1 and 2 (their bosses)
SMOOTH = 10  # pseudo-games pulling a win rate toward its bucket's average
MAIN_SLOTS = range(6)

# The upgrade tree, rows in screen order, nodes left to right. Each node is (type id, total):
# the node is taken when the player's value for that type is at least the total. The type ids
# are the replay's own (see parser extract.rs), worked out from which totals show up together.
# None: not identified yet; such a node counts as taken when a later node of the row is.
UPGRADE_TREE = {
    "power": [(64, 3), (64, 6), (80, 2), (32, 1), (64, 9), (39, 1), (80, 5), (39, 2)],
    "resources": [(55, 3), (58, 3), (60, 5), (47, 1), (60, 15), (58, 9), (55, 9), None],
    "attack": [(83, 4), (49, 5), (83, 7), (66, 1), (49, 15), (83, 15), None, None],
    "spells": [(70, 40), (51, 2), (70, 80), (74, 5), (51, 4), None, (51, 6), None],
    "survival": [(46, 2), (61, 4), (44, 2), (84, 4), (61, 8), (46, 6), (61, 12), (48, 5)],
    "shop": [(33, 25), (34, 5), (33, 50), (40, 1), (29, 1), (33, 100), (29, 2), None],
    "discounts": [(35, 1), (38, 1), (35, 2), (52, 15), (38, 3), (35, 5), (38, 5), None],
    "fortune": [(75, 4), (75, 8), (75, 12), (53, 1), (75, 20), (75, 28), (75, 36), None],
}


def upgrade_depths(upgrades):
    """{type id: total} -> {row: how many nodes of it the player took}"""
    values = {int(k): v for k, v in upgrades.items()}
    depths = {}
    for row, nodes in UPGRADE_TREE.items():
        depth = 0
        for i, node in enumerate(nodes):
            if node and values.get(node[0], 0) >= node[1]:
                depth = i + 1
        depths[row] = depth
    return depths


def read_rows(folder):
    # a match parsed twice (a local batch and the daily run) counts once
    seen = set()
    for path in sorted(glob.glob(os.path.join(folder, "**", "*.jsonl*"), recursive=True)):
        opener = gzip.open if path.endswith(".gz") else open
        with opener(path, "rt", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    row = json.loads(line)
                    key = row.get("match_id")
                    if key in seen:
                        continue
                    seen.add(key)
                    yield row


def short(name, prefix):
    return name[len(prefix):] if name and name.startswith(prefix) else name


class Tally:
    """games and wins for one thing, plus anything else worth averaging"""

    __slots__ = ("n", "w", "extra")

    def __init__(self):
        self.n = 0
        self.w = 0
        self.extra = collections.Counter()

    def add(self, win, **extra):
        self.n += 1
        self.w += win
        self.extra.update(extra)

    def out(self, prior, total=None):
        d = {"n": self.n, "wr": round((self.w + SMOOTH * prior) / (self.n + SMOOTH), 4)}
        if total:
            d["rate"] = round(self.n / total, 4)
        for k, v in self.extra.items():
            d[k] = round(v / self.n, 2) if self.n else 0
        return d


def new_bucket():
    return {
        "games": Tally(),
        "items": collections.defaultdict(Tally),
        "checkpoint": {r: collections.defaultdict(Tally) for r in CHECKPOINTS},
        "checkpoint_n": collections.Counter(),
        "first_round": collections.defaultdict(list),  # winners only, items they still had at the end
        "skills": collections.defaultdict(collections.Counter),  # winners only, by point index
        "skill_seqs": collections.Counter(),  # winners only, first 10 points
        "augments": collections.defaultdict(Tally),
        "augment_hosts": collections.defaultdict(collections.Counter),
        "souvenirs": collections.defaultdict(Tally),
        "dialogs": collections.defaultdict(lambda: collections.defaultdict(lambda: {"offered": 0, "picked": Tally()})),
        "shop": collections.defaultdict(lambda: {"offered": 0, "bought": Tally()}),
        "scrolls": collections.defaultdict(lambda: {"offered": 0, "bought": Tally()}),
        "lto": collections.defaultdict(lambda: {"offered": 0, "bought": Tally()}),
        "lives": Tally(),
        "teammates": collections.defaultdict(Tally),
        "upgrades": {row: [Tally() for _ in nodes] for row, nodes in UPGRADE_TREE.items()},
        "upgrades_n": Tally(),
    }


def player_items(state):
    return [i["item"] for i in state.get("items", []) if i.get("slot") in MAIN_SLOTS and i.get("item")]


def add_player(b, p, win, team, ids):
    final = p.get("final") or {}
    b["games"].add(win)
    b["lives"].add(win, bought=final.get("lives_bought") or 0)

    for item in set(player_items(final)):
        b["items"][item].add(win)

    for r in CHECKPOINTS:
        state = p.get("rounds", {}).get(str(r))
        if state:
            b["checkpoint_n"][r] += 1
            for item in set(player_items(state)):
                b["checkpoint"][r][item].add(win)

    if win:
        # only items still held at the end, at the round they first showed up
        kept = set(player_items(final))
        seen = {}
        for r, state in sorted(p.get("rounds", {}).items(), key=lambda kv: int(kv[0])):
            for item in player_items(state):
                if item in kept:
                    seen.setdefault(item, int(r))
        for item in kept:
            b["first_round"][item].append(seen.get(item, 99))
        order = [a for a in p.get("skill_order", []) if not a.startswith("dark_carnival_")]
        for i, a in enumerate(order[:30]):
            b["skills"][i][a] += 1
        b["skill_seqs"][tuple(order[:10])] += 1

    # one count per player even if the augment sits in several sockets; best level wins
    best_level = {}
    for item in final.get("items", []):
        for s in item.get("sockets", []):
            aug = s.get("augment")
            if not aug:
                continue
            name = short(aug, AUGMENT_PREFIX)
            best_level[name] = max(best_level.get(name, 0), s.get("level") or 0)
            b["augment_hosts"][name][item["item"]] += 1
    for name, level in best_level.items():
        b["augments"][name].add(win, level=level)

    for relic in final.get("relics", []):
        if relic.get("relic"):
            b["souvenirs"][short(relic["relic"], RELIC_PREFIX)].add(win)

    for d in p.get("dialogs", []):
        npc = b["dialogs"][d["npc"]]
        for o in d.get("offered", []):
            npc[short(o["option"], RELIC_PREFIX)]["offered"] += 1
        npc[short(d["picked"]["option"], RELIC_PREFIX)]["picked"].add(win)

    for r in p.get("shop", []):
        for x in r.get("offered", []):
            b["shop"][ids.get(str(x), f"#{x}")]["offered"] += 1
        for x in r.get("bought", []):
            b["shop"][ids.get(str(x), f"#{x}")]["bought"].add(win)
        for x, _level in r.get("scrolls_offered", []):
            b["scrolls"][short(ids.get(str(x), f"#{x}"), AUGMENT_PREFIX)]["offered"] += 1
        for x, _level in r.get("scrolls_bought", []):
            b["scrolls"][short(ids.get(str(x), f"#{x}"), AUGMENT_PREFIX)]["bought"].add(win)
        for x in r.get("lto_offered", []):
            b["lto"][ids.get(str(x), f"#{x}")]["offered"] += 1
        for x in r.get("lto_bought", []):
            b["lto"][ids.get(str(x), f"#{x}")]["bought"].add(win)

    for mate in team:
        if mate != p["hero"]:
            b["teammates"][mate].add(win)

    # older rows were parsed before upgrades were read
    if p.get("upgrades") is not None:
        b["upgrades_n"].add(win)
        for row, depth in upgrade_depths(p["upgrades"]).items():
            for i in range(depth):
                b["upgrades"][row][i].add(win)


def finish_bucket(b, prior):
    g = b["games"]
    if g.n == 0:
        return None
    wins = g.w
    out = {"games": g.n, "wins": wins, "wr": g.out(prior)["wr"], "lives_bought": b["lives"].out(prior).get("bought", 0)}

    # per node of the upgrade tree: how many of this hero's players took it and how they did;
    # nodes nobody can be seen taking yet stay null
    seen = b["upgrades_n"].n
    out["upgrades"] = {"players": seen, "rows": {
        row: [{"n": t.n, "rate": round(t.n / seen, 3), "wr": t.out(out["wr"])["wr"]} if seen and node else None
              for t, node in zip(tallies, UPGRADE_TREE[row])]
        for row, tallies in b["upgrades"].items()
    }}

    out["items"] = sorted(
        ({"item": k, **t.out(out["wr"], g.n)} for k, t in b["items"].items() if t.n >= 2),
        key=lambda x: -x["n"],
    )[:60]

    out["checkpoints"] = {}
    for r in CHECKPOINTS:
        total = b["checkpoint_n"][r]
        if not total:
            continue
        rows = [{"item": k, **t.out(out["wr"], total)} for k, t in b["checkpoint"][r].items() if t.n >= 2]
        out["checkpoints"][str(r)] = {"players": total, "items": sorted(rows, key=lambda x: -x["n"])[:40]}

    # build path: up to 8 items at least a third of winners (and 2+) finish with, in pickup order
    core = [
        {"item": k, "share": round(len(v) / max(wins, 1), 3), "round": statistics.median(v)}
        for k, v in b["first_round"].items()
        if wins and len(v) >= 2 and len(v) / wins >= 0.3
    ]
    core = sorted(core, key=lambda x: -x["share"])[:8]
    out["build_path"] = sorted(core, key=lambda x: (x["round"], -x["share"]))

    consensus = []
    for i in sorted(b["skills"]):
        a, n = b["skills"][i].most_common(1)[0]
        consensus.append({"ability": a, "share": round(n / sum(b["skills"][i].values()), 2)})
    out["skill_order"] = consensus
    out["skill_builds"] = [{"order": list(k), "n": n} for k, n in b["skill_seqs"].most_common(3)]

    out["augments"] = sorted(
        (
            {"augment": k, **t.out(out["wr"], g.n), "hosts": [h for h, _ in b["augment_hosts"][k].most_common(3)]}
            for k, t in b["augments"].items()
        ),
        key=lambda x: -x["n"],
    )[:50]
    out["souvenirs"] = sorted(
        ({"souvenir": k, **t.out(out["wr"], g.n)} for k, t in b["souvenirs"].items()), key=lambda x: -x["n"]
    )

    out["dialogs"] = {}
    for npc, opts in b["dialogs"].items():
        out["dialogs"][npc] = sorted(
            (
                {
                    "option": k,
                    "offered": v["offered"],
                    "picked": v["picked"].n,
                    "pick_rate": round(v["picked"].n / v["offered"], 3) if v["offered"] else None,
                    "wr": v["picked"].out(out["wr"])["wr"] if v["picked"].n else None,
                }
                for k, v in opts.items()
            ),
            key=lambda x: -x["offered"],
        )

    def offers(table, key, limit):
        rows = (
            {
                key: k,
                "offered": v["offered"],
                "bought": v["bought"].n,
                "take_rate": round(v["bought"].n / v["offered"], 3) if v["offered"] else None,
                "wr": v["bought"].out(out["wr"])["wr"] if v["bought"].n else None,
            }
            for k, v in table.items()
            if v["offered"] >= 2
        )
        return sorted(rows, key=lambda x: -(x["take_rate"] or 0))[:limit]

    out["shop"] = offers(b["shop"], "item", 60)
    out["scrolls"] = offers(b["scrolls"], "augment", 60)
    out["lto"] = offers(b["lto"], "item", 40)

    out["teammates"] = sorted(
        ({"hero": k, **t.out(out["wr"])} for k, t in b["teammates"].items() if t.n >= 2), key=lambda x: -x["wr"]
    )
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", required=True)
    ap.add_argument("--ids", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--game-dir", help="also write per-hero files for the in-game helper here")
    ap.add_argument("--names", help="names.json, so the game files carry display names")
    args = ap.parse_args()
    with open(args.ids, encoding="utf-8") as f:
        ids = json.load(f)

    buckets = collections.defaultdict(new_bucket)  # (hero, difficulty or "all")
    overall = collections.defaultdict(Tally)  # difficulty -> matches
    rounds = collections.defaultdict(list)
    matches = 0
    newest = 0
    for m in read_rows(args.rows):
        diff = m.get("difficulty")
        if diff is None or not m.get("players"):
            continue
        matches += 1
        newest = max(newest, int(m["match_id"]))
        win = 1 if m.get("winner") == 2 else 0
        overall[diff].add(win)
        overall["all"].add(win)
        rounds[diff].append(m.get("max_round") or 0)
        rounds["all"].append(m.get("max_round") or 0)
        team = [p["hero"] for p in m["players"]]
        for p in m["players"]:
            for key in (diff, "all"):
                add_player(buckets[(p["hero"], key)], p, win, team, ids)

    priors = {k: (t.w + 1) / (t.n + 2) for k, t in overall.items()}
    heroes = collections.defaultdict(dict)
    for (hero, diff), b in buckets.items():
        done = finish_bucket(b, priors[diff])
        if done:
            heroes[hero][str(diff)] = done

    difficulties = {
        str(k): {
            "matches": t.n,
            "wr": round(t.w / t.n, 4) if t.n else 0,
            "avg_round": round(statistics.mean(rounds[k]), 2) if k in rounds else None,
        }
        for k, t in overall.items()
    }
    tiers = {}
    for diff in difficulties:
        # pick = share of runs with the hero in them (four heroes a run, so these add up to 4)
        rows = [
            {"hero": h, "games": d[diff]["games"], "wr": d[diff]["wr"],
             "pick": round(d[diff]["games"] / max(difficulties[diff]["matches"], 1), 4)}
            for h, d in heroes.items()
            if diff in d
        ]
        tiers[diff] = sorted(rows, key=lambda x: -x["wr"])

    out = {
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "matches": matches,
        "newest_match": newest,
        "difficulties": difficulties,
        "tiers": tiers,
        "heroes": heroes,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    print(f"{matches} matches, {len(heroes)} heroes -> {args.out}")
    if args.game_dir:
        names = {}
        if args.names:
            with open(args.names, encoding="utf-8") as f:
                names = json.load(f)
        write_game_files(out, args.game_dir, names)


def augment_label(augment, names):
    """kunkka_ghostship_AbilityDamage -> "Ghostship: damage", using the longest known ability name."""
    best = ""
    for i in range(len(augment)):
        if augment[i] == "_" and augment[:i] in names and not augment.startswith("item_"):
            best = augment[:i]
    stat = augment[len(best) + 1:] if best else augment
    stat = (stat.replace("AbilityCooldown", "cooldown").replace("AbilityManaCost", "mana cost")
            .replace("AbilityDamage", "damage").replace("relic_", "souvenir ").replace("_", " "))
    return (names[best] + ": " + stat) if best else stat, best


def write_game_files(out, folder, names):
    """Small files the game script fetches: an index, and one file per hero with every difficulty."""
    os.makedirs(os.path.join(folder, "heroes"), exist_ok=True)
    index = {k: out[k] for k in ("generated", "matches", "newest_match", "difficulties", "tiers")}
    # pick screen synergy, all difficulties together
    index["synergy"] = {
        hero: {m["hero"]: [m["n"], m["wr"]] for m in by_diff["all"].get("teammates", [])}
        for hero, by_diff in out["heroes"].items()
        if "all" in by_diff
    }
    with open(os.path.join(folder, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, separators=(",", ":"))
    for hero, by_diff in out["heroes"].items():
        trimmed = {}
        for diff, d in by_diff.items():
            trimmed[diff] = {
                "games": d["games"], "wr": d["wr"], "lives_bought": d["lives_bought"],
                "build_path": d["build_path"],
                "skill_order": [s["ability"] for s in d["skill_order"]],
                "items": d["items"][:30],
                "augments": [dict(a, label=augment_label(a["augment"], names)[0], ability=augment_label(a["augment"], names)[1])
                             for a in d["augments"][:30]],
                "souvenirs": d["souvenirs"],
                "dialogs": d["dialogs"],
                "shop": d["shop"],
                "scrolls": d.get("scrolls", []),
                "lto": d.get("lto", []),
                "upgrades": d.get("upgrades"),
            }
        # only the names this file uses
        used = {}
        text = json.dumps(trimmed)
        for key in set(re.findall(r'"((?:item_)?[a-z0-9_]+)"', text)):
            for k in (key, "item_dark_carnival_relic_" + key):
                if k in names:
                    used[k] = names[k]
        name = hero.replace("npc_dota_hero_", "")
        with open(os.path.join(folder, "heroes", name + ".json"), "w", encoding="utf-8") as f:
            json.dump({"hero": hero, "generated": out["generated"], "names": used, "by_difficulty": trimmed}, f,
                      separators=(",", ":"))


if __name__ == "__main__":
    main()
