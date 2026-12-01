"""Boundaries for the compare page: community districts, police precincts and council districts.

Community districts use the portal's own region layer (the one behind :@computed_region_f5dn_yrer),
so a point matched here lands where the portal's district column would put it.
Precincts and council districts use the current boundaries the City publishes (78 precincts,
including the 116th created in 2024; council districts as redrawn in 2023). The portal's own
precinct and council columns use 2015-era layers, so they aren't used.
"""
import json
import time
import urllib.parse
import urllib.request

BASE = "https://data.cityofnewyork.us"
LAYERS = {
    "cd": ("f5dn-yrer", "borocd"),
    "pct": ("y76i-bdw7", "precinct"),
    "cc": ("872g-cjhh", "coundist"),
}
# A point outside every shape but this close to one (in degrees, about 150 meters) goes to the
# nearest: piers, shoreline addresses and points geocoded to the middle of a boundary street.
NEAR = 0.0015

_loaded = {}


def _get(url, tries=4):
    last = None
    for a in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "nyc-open-data-explorer build"})
            with urllib.request.urlopen(req, timeout=300) as r:
                return json.load(r)
        except Exception as e:
            last = e
            time.sleep(15 * (a + 1))
    raise RuntimeError(f"{url[:120]}: {last}")


def layer(kind):
    """(STRtree, geoms, codes) for 'cd', 'pct' or 'cc'. Codes: '101'..'503', '1'..'123', '1'..'51'."""
    if kind not in _loaded:
        from shapely.geometry import shape
        from shapely.strtree import STRtree
        ds, field = LAYERS[kind]
        q = urllib.parse.urlencode({"$select": f"{field}, the_geom", "$limit": 500})
        rows = _get(f"{BASE}/resource/{ds}.json?{q}")
        geoms, codes = [], []
        for r in rows:
            if r.get("the_geom") and r.get(field) not in (None, ""):
                geoms.append(shape(r["the_geom"]))
                codes.append(str(int(float(r[field]))))
        expect = {"cd": 59, "pct": 77, "cc": 51}[kind]
        if len(geoms) < expect:
            raise RuntimeError(f"{ds}: only {len(geoms)} shapes")
        _loaded[kind] = (STRtree(geoms), geoms, codes)
    return _loaded[kind]


def locate(kind, lon, lat, near=True):
    """Code of the shape covering (lon, lat), else the nearest within NEAR, else None."""
    from shapely.geometry import Point
    tree, geoms, codes = layer(kind)
    p = Point(lon, lat)
    for i in tree.query(p):
        if geoms[i].covers(p):
            return codes[i]
    if near:
        i = tree.nearest(p)
        if i is not None and geoms[i].distance(p) <= NEAR:
            return codes[i]
    return None


PCT_BORO = [(1, 34, "1"), (40, 52, "2"), (60, 94, "3"), (100, 116, "4"), (120, 123, "5")]


def precinct_boro(n):
    n = int(n)
    for lo, hi, b in PCT_BORO:
        if lo <= n <= hi:
            return b
    return None
