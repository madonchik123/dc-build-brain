"""Builds data/names.json (display names for items, abilities and souvenirs) from the game's
English localization, as extracted to research/dark_carnival/raw. Rerun after a patch:

    python -I gen_names.py C:/Scripts/research/dark_carnival/raw/resource/localization ../data/names.json
"""
import json
import re
import sys

SKIP_SUFFIX = re.compile(r"_(Description|Lore|Note\d*|Facet.*|abilityvariant|scepter_description|shard_description)$", re.I)


def main():
    src, out = sys.argv[1], sys.argv[2]
    names = {}
    for f in ("abilities_english.txt", "dark_carnival_game_mode_english.txt"):
        with open(f"{src}/{f}", encoding="utf-8", errors="replace") as fh:
            for key, value in re.findall(r'"DOTA_Tooltip_[Aa]bility_([A-Za-z0-9_]+)"\s+"([^"]*)"', fh.read()):
                # ability values ("DAMAGE BONUS:") share the key prefix but aren't names
                if SKIP_SUFFIX.search(key) or not value or "%" in value or "<" in value or len(value) > 48:
                    continue
                if value.rstrip().endswith(":") or value.startswith(("+", "-")) or value.isupper():
                    continue
                names.setdefault(key, value)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(dict(sorted(names.items())), fh, ensure_ascii=False, indent=0)
    print(f"{len(names)} names -> {out}")


if __name__ == "__main__":
    main()
