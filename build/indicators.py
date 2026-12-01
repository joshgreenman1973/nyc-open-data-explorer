#!/usr/bin/env python3
"""Count each indicator in build/indicators.json by month and place (community district, police precinct, council district).

Writes data/indicators/<id>.json, data/indicators/index.json and
data/indicators/districts.json for compare.html.

    python build/indicators.py            # daily: refetch recent months of sources that changed
    python build/indicators.py --full     # rebuild every month of every source
    python build/indicators.py --full-ids a,b   # rebuild every month of these; refresh the rest as usual
    python build/indicators.py --full-part 0/3  # rebuild every month of one third of the tables (Sundays)
    python build/indicators.py --only shootings,evictions

The City's API does the grouping wherever it can. Big tables are fetched one
calendar year at a time (a single all-years query on 311 times out). Daily runs
refetch only the trailing REFRESH_MONTHS of tables whose data changed; a closed
historic table is refetched in full only when the portal says it changed.

Fails loudly: a source that returns nothing for a window it should cover, or a
query that keeps failing, stops that indicator (its old file is kept) and makes
the script exit non-zero.
"""
import argparse
import json
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
ROOT = Path(__file__).resolve().parent.parent
REGISTRY = ROOT / "build" / "indicators.json"
OUT = ROOT / "data" / "indicators"
BASE = "https://data.cityofnewyork.us"
CD_REGION = "f5dn-yrer"          # the portal's Community Districts region (what :@computed_region_f5dn_yrer points at)
CD_NAMES = "xi7c-iiu2"           # New York City Population By Community Districts (has district names)
REFRESH_MONTHS = 3
GEO_VERSION = 2                  # 2: precincts and council districts added; older files are rebuilt in full
PAGE = 50000

BORO_NAME = {"1": "Manhattan", "2": "Bronx", "3": "Brooklyn", "4": "Queens", "5": "Staten Island"}
BORO_CODE = {"MANHATTAN": "1", "BRONX": "2", "BROOKLYN": "3", "QUEENS": "4", "STATEN ISLAND": "5", "STATEN IS": "5"}
CD_COUNT = {"1": 12, "2": 12, "3": 18, "4": 14, "5": 3}
DISTRICTS = [f"{b}{n:02d}" for b, k in CD_COUNT.items() for n in range(1, k + 1)]   # the 59
DISTRICT_SET = set(DISTRICTS)


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# ---------- HTTP ----------
def get_json(url, timeout=900, tries=5):
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "nyc-open-data-explorer indicators build"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:      # keyless 403s are throttling and clear on their own
            last = e
            wait = 20 * (attempt + 1)
            log(f"    retry {attempt + 1}/{tries - 1} in {wait}s ({e})")
            time.sleep(wait)
    raise RuntimeError(f"giving up on {url[:200]}… ({last})")


def soql(dataset, **params):
    q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    return get_json(f"{BASE}/resource/{dataset}.json?{q}")


def view_meta(dataset):
    m = get_json(f"{BASE}/api/views/{dataset}.json", timeout=120)
    return {"name": m.get("name"), "rows_updated": m.get("rowsUpdatedAt")}


# ---------- Months ----------
def month_key(s):
    return s[:7]


def add_months(ym, n):
    y, m = int(ym[:4]), int(ym[5:7])
    m += n
    y += (m - 1) // 12
    m = (m - 1) % 12 + 1
    return f"{y:04d}-{m:02d}"


def month_range(a, b):
    out, cur = [], a
    while cur <= b:
        out.append(cur)
        cur = add_months(cur, 1)
    return out


def year_chunks(lo, hi):
    """[lo, hi) as ISO dates, split at Jan. 1."""
    out, cur = [], lo
    while cur < hi:
        nxt = f"{int(cur[:4]) + 1}-01-01"
        out.append((cur, min(nxt, hi)))
        cur = nxt
    return out


# ---------- Geography ----------
# Community districts: the portal's district column (region), the agency's community-board field
# (board) or the record's location (points); unchanged since the first build, and checked.
# Police precincts and council districts: always the record's location, matched to current
# boundaries in build/geo.py, so every table is placed the same way.
import geo  # noqa: E402  (build/geo.py)

_region_map = None
_place_cache = {}
PCT_SET = set()          # filled from the precinct layer at first use
LIMIT = 500000


def region_map():
    """feature id of the portal's district region -> borocd"""
    global _region_map
    if _region_map is None:
        rows = soql(CD_REGION, **{"$select": "_feature_id, borocd", "$limit": 500})
        _region_map = {str(r["_feature_id"]): str(int(float(r["borocd"]))) for r in rows if r.get("borocd")}
        if len(_region_map) < 59:
            raise RuntimeError(f"district region lookup returned only {len(_region_map)} rows")
    return _region_map


def cd_bucket(borocd, boro=None):
    """'101'..'503' for the 59; 'b<boro>' for parks/airports areas or unknown district in a known borough; 'none' otherwise."""
    if borocd in DISTRICT_SET:
        return borocd
    if borocd and borocd[0] in BORO_NAME:
        return "b" + borocd[0]
    if boro in BORO_NAME:
        return "b" + boro
    return "none"


def board_to_cd(boro_raw, board_raw):
    b = str(boro_raw or "").strip().upper()
    b = BORO_CODE.get(b, b if b in BORO_NAME else None)
    raw = str(board_raw or "").strip()
    if "-" in raw:                  # 'QN-08' (HPD's housing production table)
        raw = raw.rsplit("-", 1)[1]
    try:
        n = int(float(raw))
    except (TypeError, ValueError):
        n = None
    if b and n and 1 <= n <= CD_COUNT[b]:
        return f"{b}{n:02d}"
    return cd_bucket(None, b)


def coords(la, lo):
    """(lat, lon) floats inside the city's bounding box, fixing swapped columns, else None."""
    try:
        la, lo = float(la), float(lo)
    except (TypeError, ValueError):
        return None
    if la < 0 < lo:              # swapped columns (the shootings table)
        la, lo = lo, la
    if not (40.4 < la < 41.0 and -74.3 < lo < -73.6):
        return None
    return la, lo


def place(la, lo):
    """(district from location, precinct key, council key) for raw lat/lon strings."""
    key = (la, lo)
    hit = _place_cache.get(key)
    if hit is None:
        c = coords(la, lo)
        if c is None:
            hit = ("none", "p_none", "c_none")
        else:
            cd = geo.locate("cd", c[1], c[0], near=False)
            pct = geo.locate("pct", c[1], c[0])
            cc = geo.locate("cc", c[1], c[0])
            hit = (cd_bucket(cd) if cd else "none", "p" + pct if pct else "p_none", "c" + cc if cc else "c_none")
        _place_cache[key] = hit
    return hit


# ---------- Fetcher: returns {(month, bucket, split_value): n} ----------
def where_join(*parts):
    return " and ".join(f"({p})" for p in parts if p)


def split_where_for(sp, values):
    if not sp:
        return None
    return f"{sp['field']} in (" + ",".join("'" + v.replace("'", "''") + "'" for v in sorted(values)) + ")"


def quarter_chunks(lo, hi):
    out, cur = [], lo
    while cur < hi:
        y, m = int(cur[:4]), int(cur[5:7])
        qm = ((m - 1) // 3 + 1) * 3 + 1
        nxt = f"{y + (qm > 12):04d}-{(qm - 1) % 12 + 1:02d}-01"
        out.append((cur, min(nxt, hi)))
        cur = nxt
    return out


def fetch(src, lo, hi, split_values, sums=()):
    """The API groups by month, district fields and exact coordinates; places are matched here.
    Counts rows, and in the same pass totals each column in sums. Keys: (month, place, split value, measure),
    where measure is None for the row count or the summed column's name."""
    if not PCT_SET:
        PCT_SET.update(geo.layer("pct")[2])
    d, g = src["date"], src["geo"]
    la_col, lo_col = g.get("lat", "latitude"), g.get("lon", "longitude")
    sp = src.get("split")
    sums = sorted(sums)
    measures = ["count(*) as n"] + [f"sum({c}) as s{i}" for i, c in enumerate(sums)]
    if g["kind"] == "region":
        geo_sel, geo_grp = [":@computed_region_f5dn_yrer as g"], ["g"]
    elif g["kind"] == "board":
        geo_sel, geo_grp = [f"{g['boro']} as gb", f"{g['board']} as gc"], ["gb", "gc"]
    else:
        geo_sel, geo_grp = [], []
    if g.get("precinct"):          # NYPD tables: the precinct NYPD recorded
        geo_sel, geo_grp = geo_sel + [f"{g['precinct']} as gp"], geo_grp + ["gp"]
    sel = ", ".join([f"date_trunc_ym({d}) as m"] + geo_sel + [f"{la_col} as la", f"{lo_col} as lo"]
                    + ([f"{sp['field']} as k"] if sp else []) + measures)
    grp = ", ".join(["m"] + geo_grp + ["la", "lo"] + (["k"] if sp else []))
    out = defaultdict(int)
    rmap = region_map() if g["kind"] == "region" else None

    def run(clo, chi, depth=0):
        win = f"{d} >= '{clo}T00:00:00' and {d} < '{chi}T00:00:00'"
        rows = soql(src["dataset"], **{"$select": sel, "$where": where_join(win, src.get("where"), split_where_for(sp, split_values)),
                                       "$group": grp, "$limit": LIMIT})
        if len(rows) >= LIMIT:
            months = month_range(clo[:7], add_months(chi[:7], -1))
            if len(months) < 2 or depth > 3:
                raise RuntimeError(f"{src['dataset']} {clo}: more than {LIMIT:,} groups")
            mid = months[len(months) // 2] + "-01"
            run(clo, mid, depth + 1)
            run(mid, chi, depth + 1)
            return
        for r in rows:
            if not r.get("m") or r.get("n") in (None, ""):
                continue
            vals = [(None, int(float(r["n"])))] + [(c, int(float(r.get(f"s{i}") or 0))) for i, c in enumerate(sums)]
            vals = [(c, n) for c, n in vals if n]
            if not vals:
                continue
            m = month_key(r["m"])
            cd_loc, pk, ck = place(r.get("la"), r.get("lo"))
            if rmap is not None:
                cd = cd_bucket(rmap.get(str(r.get("g")))) if r.get("g") is not None else "none"
            elif g["kind"] == "board":
                cd = board_to_cd(r.get("gb"), r.get("gc"))
            else:
                cd = cd_loc
            if g.get("precinct"):
                try:
                    pk = "p" + str(int(float(r.get("gp"))))
                    if pk[1:] not in PCT_SET:
                        pk = "p_none"
                except (TypeError, ValueError):
                    pk = "p_none"
            k = r.get("k") if sp else None
            for c, n in vals:
                out[(m, cd, k, c)] += n
                out[(m, pk, k, c)] += n
                out[(m, ck, k, c)] += n

    for clo, chi in quarter_chunks(lo, hi):
        run(clo, chi)
    return out


def latest_date(src, lo, hi):
    d = src["date"]
    sp = src.get("split")
    split_where = None
    if sp:
        split_where = f"{sp['field']} in (" + ",".join("'" + v.replace("'", "''") + "'" for v in sp["values"]) + ")"
    rows = soql(src["dataset"], **{"$select": f"max({d}) as mx",
                                   "$where": where_join(f"{d} >= '{lo}T00:00:00' and {d} < '{hi}T00:00:00'", src.get("where"), split_where)})
    return rows[0]["mx"][:10] if rows and rows[0].get("mx") else None


# ---------- Build ----------
def first_date(dataset, date_col):
    rows = soql(dataset, **{"$select": f"min({date_col}) as mn"})
    return rows[0]["mn"][:10]


def source_window(src, today):
    lo = src.get("from")
    if not lo:
        lo = src["_from_auto"]
    hi = src.get("_to_auto") or add_months(today[:7], 1) + "-01"
    return lo, hi


def load_existing(iid):
    p = OUT / f"{iid}.json"
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text())
    except Exception:
        return None


def series_to_dict(doc):
    """existing file -> {(month, bucket): n}"""
    out = {}
    if not doc:
        return out
    months = month_range(doc["start"], doc["end"])
    for b, arr in doc["series"].items():
        if b in ("city",) or b.startswith("boro"):
            continue
        for i, v in enumerate(arr):
            if v is not None:
                out[(months[i], b)] = v
    return out


def assemble(ind, counts, covered, latest, sources_meta, today):
    """counts {(month, bucket): n}; covered = set of months some source covers."""
    months_with = sorted(covered)
    start, end = months_with[0], months_with[-1]
    months = month_range(start, end)
    buckets = DISTRICTS + [f"b{b}" for b in BORO_NAME] + ["none"]
    pcts = ["p" + c for c in sorted(set(geo.layer("pct")[2]), key=int)] + ["p_none"]
    ccs = ["c" + c for c in sorted(set(geo.layer("cc")[2]), key=int)] + ["c_none"]
    series = {}
    for b in buckets + pcts + ccs:
        series[b] = [counts.get((m, b), 0) if m in covered else None for m in months]
    for code in BORO_NAME:
        cds = [c for c in DISTRICTS if c[0] == code] + [f"b{code}"]
        series[f"boro{code}"] = [None if m not in covered else sum(series[c][i] for c in cds) for i, m in enumerate(months)]
    series["city"] = [None if m not in covered else sum(series[b][i] for b in buckets) for i, m in enumerate(months)]
    total = sum(v for v in series["city"] if v)
    in_pct = sum(sum(v for v in series[c] if v) for c in pcts[:-1])
    in_cc = sum(sum(v for v in series[c] if v) for c in ccs[:-1])
    in_cd = sum(sum(v for v in series[c] if v) for c in DISTRICTS)
    no_loc = sum(v for v in series["none"] if v)
    # trim empty leading months (a source can start before its first row)
    lead = 0
    while lead < len(months) - 1 and not series["city"][lead]:
        lead += 1
    if lead:
        months = months[lead:]
        start = months[0]
        series = {k: v[lead:] for k, v in series.items()}
    gaps = [m for m in months if m not in covered]
    return {
        "id": ind["id"], "label": ind["label"], "short": ind["short"], "unit": ind["unit"], "topic": ind["topic"],
        "what": ind["what"], "caveats": ind.get("caveats", []),
        "start": start, "end": end, "latest_date": latest, "gaps": gaps,
        "share_in_districts": round(in_cd / total, 4) if total else None,
        "share_no_location": round(no_loc / total, 4) if total else None,
        "share_in_precincts": round(in_pct / total, 4) if total else None,
        "share_in_council": round(in_cc / total, 4) if total else None,
        "geo_version": GEO_VERSION,
        "total": total,
        "sources": sources_meta,
        "updated": today,
        "series": series,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--full", action="store_true", help="refetch every month of every source")
    ap.add_argument("--only", help="comma-separated indicator ids")
    ap.add_argument("--full-ids", help="comma-separated indicator ids to refetch whole; the rest refresh as usual")
    ap.add_argument("--full-part", help="K/N: refetch whole the indicators in part K of N (by table); the rest refresh as usual")
    args = ap.parse_args()

    reg = json.loads(REGISTRY.read_text())
    inds = reg["indicators"]
    if args.only:
        keep = set(args.only.split(","))
        inds = [i for i in inds if i["id"] in keep]
    OUT.mkdir(parents=True, exist_ok=True)
    today = date.today().isoformat()
    errors = []

    # Stitch points (historic table ends where the current-year table starts) and portal metadata
    metas, firsts = {}, {}
    for ind in inds:
        for s in ind["sources"]:
            metas.setdefault(s["dataset"], None)
            if s.get("stitch_to"):
                firsts.setdefault((s["stitch_to"], s["date"]), None)
    for ds in metas:
        metas[ds] = view_meta(ds)
    for (ds, col) in firsts:
        firsts[(ds, col)] = first_date(ds, col)
        log(f"stitch: {ds} starts {firsts[(ds, col)]}")
    for ind in inds:
        for s in ind["sources"]:
            if s.get("stitch_to"):
                s["_to_auto"] = firsts[(s["stitch_to"], s["date"])][:7] + "-01"
        for s in ind["sources"]:
            for other in ind["sources"]:
                if other.get("stitch_to") == s["dataset"]:
                    s["_from_auto"] = other["_to_auto"]

    # Plan each (indicator, source): which window to (re)fetch
    full_ids = set((args.full_ids or "").split(",")) - {""}
    if args.full_part:
        # Each indicator's first table goes in one part, round-robin by table id, so a weekly run
        # rebuilding one part covers every table every N weeks without hitting the job's time limit.
        k, n = (int(x) for x in args.full_part.split("/"))
        tables = sorted({i["sources"][0]["dataset"] for i in inds})
        part = {t: j % n for j, t in enumerate(tables)}
        full_ids |= {i["id"] for i in inds if part[i["sources"][0]["dataset"]] == k}
        log(f"full rebuild, part {k} of {n}: {', '.join(sorted(full_ids))}")
    plans = []   # (ind, src_index, lo, hi, full_window)
    existing = {ind["id"]: load_existing(ind["id"]) for ind in inds}
    for ind in inds:
        old = existing[ind["id"]]
        old_src = {s["dataset"]: s for s in (old or {}).get("sources", [])}
        for si, s in enumerate(ind["sources"]):
            lo, hi = source_window(s, today)
            prev = old_src.get(s["dataset"])
            changed = not prev or prev.get("rows_updated") != metas[s["dataset"]]["rows_updated"]
            if args.full or ind["id"] in full_ids or not old or old.get("geo_version") != GEO_VERSION or not prev or prev.get("from") != lo or (s.get("_to_auto") and prev.get("to") != s["_to_auto"]):
                plans.append((ind, si, lo, hi, True))
            elif changed:
                if s.get("_to_auto"):          # closed historic table changed: refetch it whole
                    plans.append((ind, si, lo, hi, True))
                else:
                    start = max(lo, add_months(old["end"], -REFRESH_MONTHS) + "-01")
                    plans.append((ind, si, start, hi, False))
            # unchanged: nothing to fetch

    # Batch sources that hit the same table the same way (all the 311 indicators share one pass)
    batches = defaultdict(list)
    for p in plans:
        ind, si, lo, hi, full = p
        s = ind["sources"][si]
        # counts and sums of the same rows share a pass (crashes, crash injuries and crash deaths)
        key = (s["dataset"], s["date"], json.dumps(s["geo"], sort_keys=True), s.get("where"),
               (s.get("split") or {}).get("field"), lo, hi)
        batches[key].append(p)

    fetched = defaultdict(dict)   # ind id -> {si: {(m,b): n}}
    windows = defaultdict(dict)   # ind id -> {si: (lo, hi)}
    latest_by = defaultdict(dict)
    failed = set()
    for key, group in batches.items():
        ind0, si0, lo, hi, _ = group[0]
        s0 = ind0["sources"][si0]
        ids = ", ".join(g[0]["id"] for g in group)
        log(f"{s0['dataset']} {lo}→{hi} for {ids}")
        split_vals, sums = set(), set()
        for ind, si, *_ in group:
            split_vals.update((ind["sources"][si].get("split") or {}).get("values", []))
            if ind["sources"][si].get("sum"):
                sums.add(ind["sources"][si]["sum"])
        try:
            agg = defaultdict(int)
            chunks = year_chunks(lo, hi)
            for clo, chi in chunks:
                t = time.time()
                part = fetch(s0, clo, chi, split_vals, sums)
                n = sum(v for (m_, b, k, c), v in part.items() if c is None and not b.startswith(("p", "c")))
                log(f"   {clo[:4]}: {n:,} rows counted in {time.time() - t:.0f}s")
                for k, v in part.items():
                    agg[k] += v
            mx = latest_date(s0, lo, hi)
        except Exception as e:
            for ind, *_ in group:
                failed.add(ind["id"])
            errors.append(f"{ids}: {e}")
            log(f"   FAILED: {e}")
            continue
        for ind, si, *_ in group:
            vals = set((ind["sources"][si].get("split") or {}).get("values", []))
            meas = ind["sources"][si].get("sum")
            mine = defaultdict(int)
            for (m, b, k, c), v in agg.items():
                if c == meas and (not vals or k in vals):
                    mine[(m, b)] += v
            if sum(mine.values()) == 0:
                failed.add(ind["id"])
                errors.append(f"{ind['id']}: {s0['dataset']} returned nothing for {lo}→{hi}")
                continue
            fetched[ind["id"]][si] = mine
            windows[ind["id"]][si] = (lo, hi)
            latest_by[ind["id"]][si] = mx

    # Merge with what's on disk and write
    index = []
    for ind in inds:
        iid = ind["id"]
        old = existing[iid]
        if iid in failed:
            log(f"{iid}: keeping the previous file")
            if old:
                index.append({k: v for k, v in old.items() if k != "series"})
            continue
        if not fetched.get(iid) and old:
            log(f"{iid}: no source changed")
            index.append({k: v for k, v in old.items() if k != "series"})
            continue
        counts = series_to_dict(old)
        old_src = {s["dataset"]: s for s in (old or {}).get("sources", [])}
        covered, sources_meta, latest = set(), [], None
        for si, s in enumerate(ind["sources"]):
            lo, hi = source_window(s, today)
            if si in fetched[iid]:
                flo, fhi = windows[iid][si]
                wipe = set(month_range(flo[:7], add_months(fhi[:7], -1)))
                counts = {k: v for k, v in counts.items() if k[0] not in wipe}
                for k, v in fetched[iid][si].items():
                    counts[k] = counts.get(k, 0) + v
                mx = latest_by[iid][si] or (old_src.get(s["dataset"]) or {}).get("latest")
            else:
                mx = (old_src.get(s["dataset"]) or {}).get("latest")
            src_end = month_key(mx) if mx else add_months(hi[:7], -1)
            src_end = min(src_end, add_months(hi[:7], -1))
            covered.update(month_range(lo[:7], src_end))
            if mx and (latest is None or mx > latest):
                latest = mx
            sources_meta.append({"dataset": s["dataset"], "name": metas[s["dataset"]]["name"],
                                 "date": s["date"], "from": lo, "to": hi[:10] if s.get("_to_auto") else None,
                                 "latest": mx, "rows_updated": metas[s["dataset"]]["rows_updated"],
                                 "geo": s["geo"]["kind"]})
        doc = assemble(ind, counts, covered, latest, sources_meta, today)
        (OUT / f"{iid}.json").write_text(json.dumps(doc, separators=(",", ":")))
        log(f"{iid}: {doc['start']}→{doc['end']}, {doc['total']:,} total, "
            f"{doc['share_in_districts']:.1%} in the 59 districts, {doc['share_in_precincts']:.1%} in a precinct, "
            f"{doc['share_in_council']:.1%} in a council district, {doc['share_no_location']:.1%} without a location")
        index.append({k: v for k, v in doc.items() if k != "series"})

    # Index keeps registry order and any indicators not rebuilt this run
    if args.only and (OUT / "index.json").exists():
        prev = {i["id"]: i for i in json.loads((OUT / "index.json").read_text()).get("indicators", [])}
        for i in index:
            prev[i["id"]] = i
        order = [i["id"] for i in reg["indicators"]]
        index = [prev[i] for i in order if i in prev]
    (OUT / "index.json").write_text(json.dumps({"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                                                "indicators": index}, indent=1))

    # District names (once; they don't change)
    dpath = OUT / "districts.json"
    have = json.loads(dpath.read_text()) if dpath.exists() else {}
    if not have.get("precincts") or args.full:
        try:
            rows = soql(CD_NAMES, **{"$limit": 100})
            names = {}
            for r in rows:
                b = BORO_CODE.get(str(r.get("borough", "")).upper())
                if b and r.get("cd_number"):
                    names[f"{b}{int(r['cd_number']):02d}"] = r.get("cd_name", "").strip()
            dist = [{"cd": c, "boro": BORO_NAME[c[0]], "num": int(c[1:]), "name": names.get(c, "")} for c in DISTRICTS]
            pcts = [{"key": "p" + c, "num": int(c), "boro": BORO_NAME.get(geo.precinct_boro(c), "")}
                    for c in sorted(set(geo.layer("pct")[2]), key=int)]
            ccs = [{"key": "c" + c, "num": int(c)} for c in sorted(set(geo.layer("cc")[2]), key=int)]
            dpath.write_text(json.dumps({"districts": dist, "boroughs": BORO_NAME, "precincts": pcts, "council": ccs}, indent=1))
        except Exception as e:
            errors.append(f"district names: {e}")

    if errors:
        log("\nERRORS:\n  " + "\n  ".join(errors))
        sys.exit(1)


if __name__ == "__main__":
    main()
