#!/usr/bin/env python3
"""Residents and jobs for the 59 community districts, for per-resident rates on the compare page.

    CENSUS_API_KEY=... python build/population.py            # or the key in the macOS Keychain

Run by hand, not in the daily job: the 2020 census doesn't change, and the jobs file is
published once a year. Writes data/indicators/population.json.

Residents: 2020 census (P.L. 94-171, P1_001N) by census tract, added up to City Planning's
Community District Tabulation Areas with City Planning's own tract equivalency (hm78-6dwm).
Each district's area is City Planning's census-tract approximation of the district.

Jobs: Census Bureau LEHD Origin-Destination Employment Statistics (LODES 8), workplace area
characteristics, all jobs (C000), by 2020 census block, added up to the same areas.
Used only to flag districts with more jobs than residents.
"""
import collections
import csv
import gzip
import io
import json
import os
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "indicators" / "population.json"
COUNTIES = {"005": "2", "047": "3", "061": "1", "081": "4", "085": "5"}  # county FIPS -> borough code
BORO = {"MN": "1", "BX": "2", "BK": "3", "QN": "4", "SI": "5"}
LODES_YEAR = 2024
CENSUS_TOTAL_2020 = 8_804_190  # Census Bureau, 2020 census, New York City


def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "nyc-open-data-explorer build"})
    with urllib.request.urlopen(req, timeout=120) as r:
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


def main():
    key = census_key()
    county = ",".join(COUNTIES)
    rows = json.loads(get(f"https://api.census.gov/data/2020/dec/pl?get=P1_001N&for=tract:*&in=state:36%20county:{county}&key={key}"))
    tract_pop = {r[1] + r[2] + r[3]: int(r[0]) for r in rows[1:]}
    total = sum(tract_pop.values())
    if total != CENSUS_TOTAL_2020:
        raise SystemExit(f"Tract total {total:,} doesn't equal the 2020 census total {CENSUS_TOTAL_2020:,}.")

    eq = json.loads(get("https://data.cityofnewyork.us/resource/hm78-6dwm.json?$limit=5000"))
    tract_area = {e["geoid"]: e for e in eq}
    missing = [g for g in tract_pop if g not in tract_area]
    if missing:
        raise SystemExit(f"{len(missing)} census tracts aren't in the equivalency table: {missing[:5]}")

    def cd_of(cdta):
        return BORO[cdta[:2]] + cdta[2:].zfill(2)

    pop = collections.Counter()
    names = {}
    outside = 0
    for g, p in tract_pop.items():
        e = tract_area[g]
        if e["cdtatype"] != "CD":
            outside += p
            continue
        cd = cd_of(e["cdtacode"])
        pop[cd] += p
        names[cd] = e["cdtaname"]
    if len(pop) != 59:
        raise SystemExit(f"Expected 59 districts, got {len(pop)}.")

    raw = get(f"https://lehd.ces.census.gov/data/lodes/LODES8/ny/wac/ny_wac_S000_JT00_{LODES_YEAR}.csv.gz", binary=True)
    jobs = collections.Counter()
    jobs_total = jobs_outside = 0
    with gzip.open(io.BytesIO(raw), "rt") as f:
        for r in csv.DictReader(f):
            g = r["w_geocode"][:11]
            if g[2:5] not in COUNTIES:
                continue
            n = int(r["C000"])
            jobs_total += n
            e = tract_area.get(g)
            if not e:
                raise SystemExit(f"Jobs block {r['w_geocode']} has no tract in the equivalency table.")
            if e["cdtatype"] != "CD":
                jobs_outside += n
                continue
            jobs[cd_of(e["cdtacode"])] += n
    if jobs_total < 3_000_000:
        raise SystemExit(f"Only {jobs_total:,} jobs counted; the file looks incomplete.")

    doc = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "residents_source": {
            "name": "2020 census, P.L. 94-171 redistricting data (P1_001N, total population)",
            "url": "https://api.census.gov/data/2020/dec/pl",
            "geography": "Census tracts added up to City Planning's Community District Tabulation Areas, using City Planning's 2020 tract equivalency",
            "equivalency": "https://data.cityofnewyork.us/d/hm78-6dwm",
            "city_total": total,
            "in_districts": sum(pop.values()),
            "in_parks_and_airports": outside,
        },
        "jobs_source": {
            "name": f"Census Bureau LEHD Origin-Destination Employment Statistics (LODES 8), {LODES_YEAR}, jobs by workplace",
            "url": f"https://lehd.ces.census.gov/data/lodes/LODES8/ny/wac/ny_wac_S000_JT00_{LODES_YEAR}.csv.gz",
            "year": LODES_YEAR,
            "city_total": jobs_total,
            "in_parks_and_airports": jobs_outside,
            "note": "Jobs covered by unemployment insurance plus federal civilian jobs; excludes most self-employed people.",
        },
        "districts": {
            cd: {"residents": pop[cd], "jobs": jobs[cd], "jobs_per_resident": round(jobs[cd] / pop[cd], 2), "area_name": names[cd]}
            for cd in sorted(pop)
        },
    }
    OUT.write_text(json.dumps(doc, indent=1) + "\n")
    more_jobs = [cd for cd, d in doc["districts"].items() if d["jobs"] > d["residents"]]
    print(f"{len(pop)} districts, {sum(pop.values()):,} residents ({outside:,} in parks and airports), "
          f"{jobs_total:,} jobs; more jobs than residents: {', '.join(more_jobs)}")


if __name__ == "__main__":
    sys.exit(main())
