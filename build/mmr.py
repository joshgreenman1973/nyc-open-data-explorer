#!/usr/bin/env python3
"""Citywide yearly lines from the Mayor's Management Report for the compare page.

    python build/mmr.py

Reads build/mmr.json and the report's indicator table (rbed-zzin). Values in that table are
fiscal-year-to-date, one row per month, so the row dated June 1 of a fiscal year carries the
full-year figure. Only those June rows are used; a fiscal year still in progress is left out.
Writes data/indicators/<id>.json and data/indicators/mmr-index.json. Fails loudly if an
indicator comes back empty.
"""
import json
import sys
import urllib.parse
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import indicators as B  # noqa: E402  (shared HTTP helpers)

ROOT = Path(__file__).resolve().parent.parent
REG = ROOT / "build" / "mmr.json"
OUT = ROOT / "data" / "indicators"
DATASET = "rbed-zzin"
TOPIC = "Mayor's Management Report (citywide, by fiscal year)"


def main():
    reg = json.loads(REG.read_text())
    today = date.today().isoformat()
    meta = B.view_meta(DATASET)
    index, errors = [], []
    for ind in reg["indicators"]:
        rows = B.soql(DATASET, **{
            "$select": "fiscalyear, valuedate, acceptedvalueytd, indicator, description, agency_name, desireddirection",
            "$where": f"id = '{ind['mmr_id']}' and date_extract_m(valuedate) = 6",
            "$order": "valuedate", "$limit": 100})
        vals = {}
        for r in rows:
            if r.get("acceptedvalueytd") in (None, ""):
                continue
            fy = int(r["fiscalyear"])
            if r["valuedate"][:7] != f"{fy}-06":
                continue
            vals[fy] = float(r["acceptedvalueytd"])
        if len(vals) < 3:
            errors.append(f"{ind['id']}: only {len(vals)} fiscal years")
            continue
        last = rows[-1]
        fys = sorted(vals)
        months = B.month_range(f"{fys[0]}-06", f"{fys[-1]}-06")
        city = [vals.get(int(m[:4])) if m.endswith("-06") else None for m in months]
        doc = {
            "id": ind["id"], "label": last["indicator"].strip(), "short": ind["short"], "unit": ind["unit"], "topic": TOPIC,
            "what": (last.get("description") or "").strip(),
            "caveats": [f"Reported by {last.get('agency_name') or ind['agency']} in the Mayor's Management Report. Each point is a full fiscal year, July through June, plotted at June.",
                        "Citywide only: the report doesn't break this line down by district here.",
                        "The open data can lag the printed report by several months, and the report sometimes restates earlier years."],
            "annual": True, "fy": fys, "desired_direction": last.get("desireddirection"),
            "start": months[0], "end": months[-1], "latest_date": None, "gaps": [],
            "share_in_districts": None, "share_in_precincts": None, "share_in_council": None, "share_no_location": None,
            "total": None,
            "sources": [{"dataset": DATASET, "name": meta["name"], "mmr_id": ind["mmr_id"], "rows_updated": meta["rows_updated"],
                         "url": "https://data.cityofnewyork.us/d/" + DATASET + "?" + urllib.parse.urlencode({"id": ind["mmr_id"]})}],
            "updated": today,
            "series": {"city": city},
        }
        (OUT / f"{ind['id']}.json").write_text(json.dumps(doc, separators=(",", ":")))
        index.append({k: v for k, v in doc.items() if k != "series"})
        B.log(f"{ind['id']}: fiscal {fys[0]}–{fys[-1]}, latest {vals[fys[-1]]:,}")
    if index:
        (OUT / "mmr-index.json").write_text(json.dumps({"generated": today, "indicators": index}, indent=1))
    if errors:
        B.log("ERRORS:\n  " + "\n  ".join(errors))
        sys.exit(1)


if __name__ == "__main__":
    main()
