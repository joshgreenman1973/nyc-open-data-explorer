#!/usr/bin/env python3
"""Residents and jobs for community districts, police precincts and council districts,
for per-resident rates on the compare page.

    CENSUS_API_KEY=... python build/population.py            # or the key in the macOS Keychain

Run by hand, not in the daily job: the 2020 census doesn't change, and the jobs file is
published once a year. Writes data/indicators/population.json.

Residents: 2020 census (P.L. 94-171, P1_001N) for every census block in the five boroughs.
Each block is placed by a point inside it (shapely's representative point, which is always
inside the block) into the same boundaries the build uses for records (build/geo.py). Blocks
are small enough that almost every one sits wholly inside one district, precinct and council
district; council districts are drawn from census blocks.

Jobs: Census Bureau LEHD Origin-Destination Employment Statistics (LODES 8), workplace area
characteristics, all jobs (C000), by 2020 census block, placed the same way. Used only to flag
places with more jobs than residents.

Check: community district totals are also added up from census tracts with City Planning's tract
equivalency (hm78-6dwm) and printed beside the block totals.
"""
import collections
import csv
import gzip
import io
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import geo  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "indicators" / "population.json"
COUNTIES = ["005", "047", "061", "081", "085"]
BORO_CODE = {"MN": "1", "BX": "2", "BK": "3", "QN": "4", "SI": "5"}
LODES_YEAR = 2024
CENSUS_TOTAL_2020 = 8_804_190  # Census Bureau, 2020 census, New York City
BLOCKS = "wmsu-5muw"           # City Planning, 2020 Census Blocks (clipped to the shoreline)


def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "nyc-open-data-explorer build"})
    with urllib.request.urlopen(req, timeout=300) as r:
        if r.status != 200:
            raise SystemExit(f"{url.split('?')[0]}: HTTP {r.status}")
        return r.read() if binary else r.read().decode()


def census_key():
    k = os.environ.get("CENSUS_API_KEY", "").strip()
    if not k:
        try:
            k = subprocess.run(["security", "find-generic-password", "-s", "CENSUS_API_KEY", "-w"],
                               capture_output=True, text=True).stdout.strip()
        except FileNotFoundError:
            k = ""
    if not k:
        raise SystemExit("Set CENSUS_API_KEY (the Census API refuses requests without one).")
    return k


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def main():
    from shapely.geometry import shape
    key = census_key()

    # Residents by block
    block_pop = {}
    for c in COUNTIES:
        rows = json.loads(get(f"https://api.census.gov/data/2020/dec/pl?get=P1_001N&for=block:*&in=state:36&in=county:{c}&in=tract:*&key={key}"))
        for r in rows[1:]:
            block_pop["".join(r[1:5])] = int(r[0])
    total = sum(block_pop.values())
    log(f"{len(block_pop):,} blocks, {total:,} residents")
    if total != CENSUS_TOTAL_2020:
        raise SystemExit(f"Block total {total:,} doesn't equal the 2020 census total {CENSUS_TOTAL_2020:,}.")

    # A point inside each block
    pts = {}
    off = 0
    while True:
        q = urllib.parse.urlencode({"$select": "geoid, the_geom", "$order": "geoid", "$limit": 5000, "$offset": off})
        rows = json.loads(get(f"https://data.cityofnewyork.us/resource/{BLOCKS}.json?{q}"))
        for r in rows:
            if r.get("the_geom"):
                p = shape(r["the_geom"]).representative_point()
                pts[r["geoid"]] = (p.x, p.y)
        if len(rows) < 5000:
            break
        off += 5000
    log(f"{len(pts):,} block shapes")

    # Place each block
    place = {}
    unplaced_pop = collections.Counter()
    for g in set(block_pop) | set(pts):
        if g not in pts:
            continue
        x, y = pts[g]
        place[g] = {k: geo.locate(k, x, y) for k in ("cd", "pct", "cc")}
    for g, n in block_pop.items():
        if n and g not in place:
            unplaced_pop["no shape"] += n
    if unplaced_pop["no shape"] > 1000:
        raise SystemExit(f"{unplaced_pop['no shape']:,} residents live in blocks with no shape.")

    def tally(weights):
        out = {k: collections.Counter() for k in ("cd", "pct", "cc")}
        miss = collections.Counter()
        for g, n in weights.items():
            if not n:
                continue
            pl = place.get(g)
            for k in out:
                code = pl and pl[k]
                if code:
                    out[k][code] += n
                else:
                    miss[k] += n
        return out, miss

    res, res_miss = tally(block_pop)

    # Jobs by block
    raw = get(f"https://lehd.ces.census.gov/data/lodes/LODES8/ny/wac/ny_wac_S000_JT00_{LODES_YEAR}.csv.gz", binary=True)
    block_jobs = {}
    with gzip.open(io.BytesIO(raw), "rt") as f:
        for r in csv.DictReader(f):
            if r["w_geocode"][2:5] in COUNTIES:
                block_jobs[r["w_geocode"]] = int(r["C000"])
    jobs_total = sum(block_jobs.values())
    if jobs_total < 3_000_000:
        raise SystemExit(f"Only {jobs_total:,} jobs counted; the file looks incomplete.")
    jobs, jobs_miss = tally(block_jobs)

    # Check against City Planning's tract method for community districts
    tract_pop = collections.Counter()
    for g, n in block_pop.items():
        tract_pop[g[:11]] += n
    eq = json.loads(get("https://data.cityofnewyork.us/resource/hm78-6dwm.json?$limit=5000"))
    cdta = collections.Counter()
    for e in eq:
        if e["cdtatype"] == "CD":
            cdta[BORO_CODE[e["cdtacode"][:2]] + e["cdtacode"][2:].zfill(2)] += tract_pop.get(e["geoid"], 0)
    worst = sorted(((abs(res["cd"][c] - cdta[c]) / cdta[c], c) for c in cdta), reverse=True)[:5]
    log("community districts, blocks vs City Planning tracts, biggest gaps: " +
        ", ".join(f"{c} {res['cd'][c]:,} vs {cdta[c]:,} ({d:.1%})" for d, c in worst))

    def section(kind, keys):
        return {k: {"residents": res[kind][k], "jobs": jobs[kind][k]} for k in keys}

    CD_COUNT = {"1": 12, "2": 12, "3": 18, "4": 14, "5": 3}
    cds = sorted(c for c in res["cd"] if len(c) == 3 and c[0] in CD_COUNT and 1 <= int(c[1:]) <= CD_COUNT[c[0]])
    pcts = sorted(res["pct"], key=int)
    ccs = sorted(set(res["cc"]) | set(jobs["cc"]), key=int)
    for name, keys, n in (("districts", cds, 59), ("precincts", pcts, 77), ("council districts", ccs, 51)):
        if len(keys) < n:
            raise SystemExit(f"Only {len(keys)} {name} have residents.")
    doc = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "residents_source": {
            "name": "2020 census, P.L. 94-171 redistricting data (P1_001N, total population), by census block",
            "url": "https://api.census.gov/data/2020/dec/pl",
            "blocks": f"https://data.cityofnewyork.us/d/{BLOCKS}",
            "method": "Each block placed by a point inside it into the same boundaries used for records",
            "city_total": total,
            "outside": {k: res_miss[k] + sum(v for c, v in res[k].items() if k == "cd" and c not in cds) for k in res},
        },
        "jobs_source": {
            "name": f"Census Bureau LEHD Origin-Destination Employment Statistics (LODES 8), {LODES_YEAR}, jobs by workplace",
            "url": f"https://lehd.ces.census.gov/data/lodes/LODES8/ny/wac/ny_wac_S000_JT00_{LODES_YEAR}.csv.gz",
            "year": LODES_YEAR,
            "city_total": jobs_total,
            "note": "Jobs covered by unemployment insurance plus federal civilian jobs; excludes most self-employed people.",
        },
        "check_cd_tracts": {c: cdta[c] for c in sorted(cdta)},
        "districts": section("cd", cds),
        "precincts": section("pct", pcts),
        "council": section("cc", ccs),
    }
    OUT.write_text(json.dumps(doc, indent=1) + "\n")
    for kind, label in (("districts", "districts"), ("precincts", "precincts"), ("council", "council districts")):
        d = doc[kind]
        more = [k for k, v in d.items() if v["jobs"] > v["residents"]]
        log(f"{len(d)} {label}: {sum(v['residents'] for v in d.values()):,} residents; more jobs than residents: {', '.join(more)}")
    log(f"outside: {doc['residents_source']['outside']}")


if __name__ == "__main__":
    sys.exit(main())
