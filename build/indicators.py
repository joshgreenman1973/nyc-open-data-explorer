#!/usr/bin/env python3
"""Count each indicator in build/indicators.json by month and community district.

Writes data/indicators/<id>.json, data/indicators/index.json and
data/indicators/districts.json for compare.html.

    python build/indicators.py            # daily: refetch recent months of sources that changed
    python build/indicators.py --full     # rebuild every month of every source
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

ROOT = Path(__file__).resolve().parent.parent
REGISTRY = ROOT / "build" / "indicators.json"
OUT = ROOT / "data" / "indicators"
BASE = "https://data.cityofnewyork.us"
CD_REGION = "f5dn-yrer"          # the portal's Community Districts region (what :@computed_region_f5dn_yrer points at)
CD_NAMES = "xi7c-iiu2"           # New York City Population By Community Districts (has district names)
REFRESH_MONTHS = 3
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
_region_map = None
_shapes = None


def region_map():
    """feature id of the portal's district region -> borocd"""
    global _region_map
    if _region_map is None:
        rows = soql(CD_REGION, **{"$select": "_feature_id, borocd", "$limit": 500})
        _region_map = {str(r["_feature_id"]): str(int(float(r["borocd"]))) for r in rows if r.get("borocd")}
        if len(_region_map) < 59:
            raise RuntimeError(f"district region lookup returned only {len(_region_map)} rows")
    return _region_map


def shapes():
    global _shapes
    if _shapes is None:
        from shapely.geometry import shape
        from shapely.strtree import STRtree
        rows = soql(CD_REGION, **{"$select": "borocd, the_geom", "$limit": 500})
        geoms, codes = [], []
        for r in rows:
            if r.get("the_geom"):
                geoms.append(shape(r["the_geom"]))
                codes.append(str(int(float(r["borocd"]))))
        _shapes = (STRtree(geoms), geoms, codes)
    return _shapes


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
    try:
        n = int(float(str(board_raw).strip()))
    except (TypeError, ValueError):
        n = None
    if b and n and 1 <= n <= CD_COUNT[b]:
        return f"{b}{n:02d}"
    return cd_bucket(None, b)


# ---------- Fetchers: return {(month, bucket, split_value): n} ----------
def where_join(*parts):
    return " and ".join(f"({p})" for p in parts if p)


def fetch_grouped(src, lo, hi, split_values):
    """Region or board sources: the API groups by month and district."""
    d = src["date"]
    win = f"{d} >= '{lo}T00:00:00' and {d} < '{hi}T00:00:00'"
    sp = src.get("split")
    split_where = None
    if sp:
        vals = ",".join("'" + v.replace("'", "''") + "'" for v in sorted(split_values))
        split_where = f"{sp['field']} in ({vals})"
    geo = src["geo"]
    if geo["kind"] == "region":
        geo_sel, geo_grp = ":@computed_region_f5dn_yrer as g", "g"
    else:
        geo_sel, geo_grp = f"{geo['boro']} as gb, {geo['board']} as gc", "gb, gc"
    sel = f"date_trunc_ym({d}) as m, {geo_sel}" + (f", {sp['field']} as k" if sp else "") + ", count(*) as n"
    grp = f"m, {geo_grp}" + (", k" if sp else "")
    rows = soql(src["dataset"], **{"$select": sel, "$where": where_join(win, src.get("where"), split_where),
                                   "$group": grp, "$limit": 500000})
    out = defaultdict(int)
    rmap = region_map() if geo["kind"] == "region" else None
    for r in rows:
        if not r.get("m"):
            continue
        if rmap is not None:
            b = cd_bucket(rmap.get(str(r.get("g")))) if r.get("g") is not None else "none"
        else:
            b = board_to_cd(r.get("gb"), r.get("gc"))
        out[(month_key(r["m"]), b, r.get("k") if sp else None)] += int(r["n"])
    return out


def fetch_points(src, lo, hi):
    """Points sources: page through raw rows and match each to a district shape here."""
    from shapely.geometry import Point
    tree, geoms, codes = shapes()
    d, g = src["date"], src["geo"]
    win = f"{d} >= '{lo}T00:00:00' and {d} < '{hi}T00:00:00'"
    out = defaultdict(int)
    cache = {}
    offset = 0
    while True:
        rows = soql(src["dataset"], **{"$select": f"{d} as dt, {g['lat']} as la, {g['lon']} as lo",
                                       "$where": where_join(win, src.get("where")),
                                       "$order": ":id", "$limit": PAGE, "$offset": offset})
        for r in rows:
            if not r.get("dt"):
                continue
            m = month_key(r["dt"])
            try:
                la, lo_ = float(r["la"]), float(r["lo"])
            except (KeyError, TypeError, ValueError):
                out[(m, "none", None)] += 1
                continue
            if la < 0 < lo_:              # swapped columns (the shootings table)
                la, lo_ = lo_, la
            if not (40.4 < la < 41.0 and -74.3 < lo_ < -73.6):
                out[(m, "none", None)] += 1
                continue
            key = (round(la, 5), round(lo_, 5))
            b = cache.get(key)
            if b is None:
                p = Point(lo_, la)
                b = "none"
                for i in tree.query(p):
                    if geoms[i].covers(p):
                        b = cd_bucket(codes[i])
                        break
                cache[key] = b
            out[(m, b, None)] += 1
        if len(rows) < PAGE:
            break
        offset += PAGE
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
    series = {}
    for b in buckets:
        series[b] = [counts.get((m, b), 0) if m in covered else None for m in months]
    for code in BORO_NAME:
        cds = [c for c in DISTRICTS if c[0] == code] + [f"b{code}"]
        series[f"boro{code}"] = [None if m not in covered else sum(series[c][i] for c in cds) for i, m in enumerate(months)]
    series["city"] = [None if m not in covered else sum(series[b][i] for b in buckets) for i, m in enumerate(months)]
    total = sum(v for v in series["city"] if v)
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
        "total": total,
        "sources": sources_meta,
        "updated": today,
        "series": series,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--full", action="store_true", help="refetch every month of every source")
    ap.add_argument("--only", help="comma-separated indicator ids")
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
    plans = []   # (ind, src_index, lo, hi, full_window)
    existing = {ind["id"]: load_existing(ind["id"]) for ind in inds}
    for ind in inds:
        old = existing[ind["id"]]
        old_src = {s["dataset"]: s for s in (old or {}).get("sources", [])}
        for si, s in enumerate(ind["sources"]):
            lo, hi = source_window(s, today)
            prev = old_src.get(s["dataset"])
            changed = not prev or prev.get("rows_updated") != metas[s["dataset"]]["rows_updated"]
            if args.full or not old or not prev or prev.get("from") != lo or (s.get("_to_auto") and prev.get("to") != s["_to_auto"]):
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
        split_vals = set()
        for ind, si, *_ in group:
            split_vals.update((ind["sources"][si].get("split") or {}).get("values", []))
        try:
            agg = defaultdict(int)
            chunks = year_chunks(lo, hi)
            for clo, chi in chunks:
                t = time.time()
                part = fetch_points(s0, clo, chi) if s0["geo"]["kind"] == "points" else fetch_grouped(s0, clo, chi, split_vals)
                n = sum(part.values())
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
            mine = defaultdict(int)
            for (m, b, k), v in agg.items():
                if not vals or k in vals:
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
            f"{doc['share_in_districts']:.1%} in the 59 districts, {doc['share_no_location']:.1%} without a location")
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
    if not dpath.exists() or args.full:
        try:
            rows = soql(CD_NAMES, **{"$limit": 100})
            names = {}
            for r in rows:
                b = BORO_CODE.get(str(r.get("borough", "")).upper())
                if b and r.get("cd_number"):
                    names[f"{b}{int(r['cd_number']):02d}"] = r.get("cd_name", "").strip()
            dist = [{"cd": c, "boro": BORO_NAME[c[0]], "num": int(c[1:]), "name": names.get(c, "")} for c in DISTRICTS]
            dpath.write_text(json.dumps({"districts": dist, "boroughs": BORO_NAME}, indent=1))
        except Exception as e:
            errors.append(f"district names: {e}")

    if errors:
        log("\nERRORS:\n  " + "\n  ".join(errors))
        sys.exit(1)


if __name__ == "__main__":
    main()
