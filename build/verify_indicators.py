#!/usr/bin/env python3
"""Re-count each indicator's citywide yearly totals straight from the City's tables
and compare them with data/indicators/<id>.json.

    python build/verify_indicators.py 2024 2025

Exit code 1 if any year differs. Run it after changing build/indicators.json.
"""
import json
import re
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import indicators as B  # noqa: E402


def direct_count(src, year, lo_bound, hi_bound):
    lo = max(f"{year}-01-01", lo_bound)
    hi = min(f"{int(year) + 1}-01-01", hi_bound)
    if lo >= hi:
        return 0
    d = src["date"]
    sp = src.get("split")
    split_where = None
    if sp:
        split_where = f"{sp['field']} in (" + ",".join("'" + v.replace("'", "''") + "'" for v in sp["values"]) + ")"
    measure = f"sum({src['sum']})" if src.get("sum") else "count(*)"
    rows = B.soql(src["dataset"], **{"$select": f"{measure} as n",
                                     "$where": B.where_join(f"{d} >= '{lo}T00:00:00' and {d} < '{hi}T00:00:00'", src.get("where"), split_where)})
    return int(float(rows[0].get("n") or 0))


def main():
    years = sys.argv[1:] or ["2024", "2025"]
    reg = json.loads(B.REGISTRY.read_text())
    bad = 0
    for ind in reg["indicators"]:
        p = B.OUT / f"{ind['id']}.json"
        if not p.exists():
            print(f"{ind['id']}: no file")
            bad += 1
            continue
        doc = json.loads(p.read_text())
        months = B.month_range(doc["start"], doc["end"])
        by_src = {s["dataset"]: s for s in doc["sources"]}
        for y in years:
            built = sum(v for m, v in zip(months, doc["series"]["city"]) if m.startswith(y) and v)
            direct = 0
            for s in ind["sources"]:
                meta = by_src[s["dataset"]]
                direct += direct_count(s, y, meta["from"], meta["to"] or "9999-12-31")
            idx = [i for i, m in enumerate(months) if m.startswith(y)]
            geo_ok = all(sum(sum(doc["series"][k][i] or 0 for i in idx) for k in doc["series"] if re.fullmatch(pre + r"(\d+|_none)", k)) == built
                         for pre in ("p", "c"))
            ok = built == direct and geo_ok
            bad += not ok
            print(f"{'OK  ' if ok else 'DIFF'} {ind['id']:22} {y}: built {built:>9,}  direct {direct:>9,}"
                  f"{'' if geo_ok else '  (precinct or council totals don’t add up)'}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
