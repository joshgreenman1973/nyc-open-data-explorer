/* Compare: up to three indicators over time for the city, a borough or a community district.
 * Data: data/indicators/*.json, built daily by build/indicators.py.
 */
(function () {
  "use strict";

  const COLORS = ["var(--s1)", "var(--s2)", "var(--s3)"];
  const HEX = ["#2a78d6", "#eb6834", "#1baf7a"];
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const AP_MON = ["Jan.", "Feb.", "March", "April", "May", "June", "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec."];
  const DEFAULT = { ids: ["major-felonies", "arrests", null], place: "city", view: "sep", roll: true, since: "all", zero: true, base: null,
    mode: "time", period: "last", rate: true, jobs: true, geo: "cd" };

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (n == null || !isFinite(n) ? "–" : Math.round(n).toLocaleString("en-US"));
  const fmt1 = (n) => (n == null || !isFinite(n) ? "–" : n.toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: 1 }));
  function compact(n) {
    const a = Math.abs(n);
    if (a >= 1e6) return +(n / 1e6).toFixed(1) + "M";
    if (a >= 1e4) return +(n / 1e3).toFixed(0) + "K";
    if (a >= 1e3) return +(n / 1e3).toFixed(1) + "K";
    return String(+n.toFixed(a < 10 && !Number.isInteger(n) ? 1 : 0));
  }
  // "Class C violations" -> "class C violations"; leaves "HPD ..." alone
  const lowerFirst = (t) => (/^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t);
  const monthLabel = (k) => `${MONTHS[+k.slice(5, 7) - 1]} ${k.slice(0, 4)}`;
  const dayLabel = (iso) => `${AP_MON[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}, ${iso.slice(0, 4)}`;
  function addMonths(ym, n) {
    let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + n;
    y += Math.floor((m - 1) / 12); m = ((m - 1) % 12 + 12) % 12 + 1;
    return `${y}-${String(m).padStart(2, "0")}`;
  }
  // MMR lines: one value per fiscal year (July to June), stored at June
  const isAnnual = (d) => !!(d && d.annual);
  const fyOf = (m) => +m.slice(0, 4) + (+m.slice(5, 7) >= 7 ? 1 : 0);
  const fyLabel = (fy) => `Fiscal ${fy} (July ${fy - 1} to June ${fy})`;
  const fmtA = (v) => (v != null && !Number.isInteger(v) ? fmt1(v) : fmt(v));
  function monthRange(a, b) { const out = []; for (let c = a; c <= b; c = addMonths(c, 1)) out.push(c); return out; }

  const st = Object.assign({}, DEFAULT, { ids: DEFAULT.ids.slice() });
  let INDEX = null, DIST = null, POP = null;
  const cache = new Map();
  const $ = (id) => document.getElementById(id);

  // ---------- URL ----------
  function readURL() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get("i") != null) { const ids = p.get("i").split(",").filter(Boolean).slice(0, 3); st.ids = [ids[0] || null, ids[1] || null, ids[2] || null]; }
    if (p.get("p")) st.place = p.get("p");
    if (p.get("v") === "idx") st.view = "idx";
    if (p.get("r") === "1") st.roll = false;
    if (p.get("s")) st.since = p.get("s");
    if (p.get("z") === "0") st.zero = false;
    if (p.get("b")) st.base = p.get("b");
    if (p.get("m") === "d") st.mode = "dist";
    if (p.get("y")) st.period = p.get("y");
    if (p.get("n") === "0") st.rate = false;
    if (p.get("j") === "0") st.jobs = false;
    if (p.get("g") === "p") st.geo = "pct";
    if (p.get("g") === "c") st.geo = "cc";
  }
  function writeURL() {
    const p = new URLSearchParams();
    p.set("i", st.ids.filter(Boolean).join(","));
    if (st.place !== "city") p.set("p", st.place);
    if (st.view === "idx") p.set("v", "idx");
    if (!st.roll) p.set("r", "1");
    if (st.since !== "all") p.set("s", st.since);
    if (!st.zero) p.set("z", "0");
    if (st.base) p.set("b", st.base);
    if (st.mode === "dist") {
      p.set("m", "d");
      if (st.period !== "last") p.set("y", st.period);
      if (!st.rate) p.set("n", "0");
      if (!st.jobs) p.set("j", "0");
      if (st.geo !== "cd") p.set("g", st.geo === "pct" ? "p" : "c");
      ["v", "r", "s", "z", "b"].forEach((k) => p.delete(k));
    }
    history.replaceState(null, "", "#" + p.toString());
  }

  // ---------- Places ----------
  const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  const BORO_OF = (name) => Object.keys(DIST.boroughs).find((c) => DIST.boroughs[c] === name) || null;
  const pctBoro = (n) => (n <= 34 ? "1" : n <= 52 ? "2" : n <= 94 ? "3" : n <= 116 ? "4" : "5");
  // Every kind of place as {cd: series key, label, name, full, boro, popKey}
  function unitsFor(geo) {
    if (geo === "pct") return (DIST.precincts || []).map((p) => ({ cd: p.key, num: p.num, label: `${ordinal(p.num)} Precinct`, name: p.boro, full: `${ordinal(p.num)} Precinct (${p.boro})`, boro: pctBoro(p.num), popKey: String(p.num) }));
    if (geo === "cc") return (DIST.council || []).map((c) => ({ cd: c.key, num: c.num, label: `Council ${c.num}`, name: "", full: `Council District ${c.num}`, boro: null, popKey: String(c.num) }));
    return DIST.districts.map((d) => ({ cd: d.cd, num: d.num, label: `${d.boro} ${d.num}`, name: d.name, full: `${d.boro} Community District ${d.num}`, boro: d.cd[0], popKey: d.cd }));
  }
  const geoOf = (key) => (/^p\d+$/.test(key) ? "pct" : /^c\d+$/.test(key) ? "cc" : "cd");
  function placeName(key) {
    if (key === "city") return "New York City";
    if (key.startsWith("boro")) return DIST.boroughs[key.slice(4)];
    if (geoOf(key) !== "cd") { const u = unitsFor(geoOf(key)).find((x) => x.cd === key); return u ? u.full : key; }
    const d = DIST.districts.find((x) => x.cd === key);
    return d ? `${d.boro} Community District ${d.num}` : key;
  }
  function placeShort(key) {
    if (key === "city" || key.startsWith("boro")) return placeName(key);
    const d = DIST.districts.find((x) => x.cd === key);
    return d ? `${d.boro} ${d.num} (${d.name})` : key;
  }

  // ---------- Controls ----------
  function drawControls() {
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const dist = st.mode === "dist";
    const LIST = dist ? INDEX.indicators.filter((i) => !i.annual) : INDEX.indicators;
    const topics = [...new Set(LIST.map((i) => i.topic))];
    const DLAB = ["Across", "Up", "Dot size"];
    const indSelect = (slot) => {
      const cur = st.ids[slot];
      const taken = st.ids.filter((x, j) => x && j !== slot);
      return `<label>${dist ? DLAB[slot] : `Indicator ${slot + 1}`}<span class="cp-ind">${dist ? "" : `<span class="sw" style="background:${COLORS[slot]}"></span>`}<select data-slot="${slot}">
        ${slot > 0 ? opt("", "None", cur || "") : ""}
        ${topics.map((t) => `<optgroup label="${esc(t)}">${LIST.filter((i) => i.topic === t).map((i) => `<option value="${esc(i.id)}"${i.id === cur ? " selected" : ""}${taken.includes(i.id) ? " disabled" : ""}>${esc(i.short)}</option>`).join("")}</optgroup>`).join("")}
      </select></span></label>`;
    };
    const boros = Object.entries(DIST.boroughs);
    const placeSel = `<label>${dist ? "Highlight" : "Place"}<select id="cp-place">
      ${opt("city", dist ? "Nothing" : "New York City", st.place)}
      ${dist && st.geo === "cc" ? "" : `<optgroup label="Boroughs">${boros.map(([c, n]) => opt("boro" + c, n, st.place)).join("")}</optgroup>`}
      ${!dist || st.geo === "cd" ? boros.map(([c, n]) => `<optgroup label="${esc(n)} community districts">${DIST.districts.filter((d) => d.cd[0] === c).map((d) => opt(d.cd, `${n} ${d.num}: ${d.name}`, st.place)).join("")}</optgroup>`).join("") : ""}
      ${!dist || st.geo === "pct" ? boros.map(([c, n]) => `<optgroup label="${esc(n)} police precincts">${unitsFor("pct").filter((u) => u.boro === c).map((u) => opt(u.cd, u.label, st.place)).join("")}</optgroup>`).join("") : ""}
      ${!dist || st.geo === "cc" ? `<optgroup label="Council districts">${unitsFor("cc").map((u) => opt(u.cd, `Council District ${u.num}`, st.place)).join("")}</optgroup>` : ""}
    </select></label>`;
    const years = [];
    for (let y = 2006; y <= new Date().getFullYear() - 1; y++) years.push(String(y));
    const modeSeg = `<label>View<span class="cp-seg" role="group" aria-label="View">
        <button type="button" data-mode="time" aria-pressed="${!dist}">Over time</button>
        <button type="button" data-mode="dist" aria-pressed="${dist}">Across places</button>
      </span></label>`;
    if (dist) {
      $("cp-controls").innerHTML = `${modeSeg}
        <label>Places<select id="cp-geo">${opt("cd", "Community districts", st.geo)}${opt("pct", "Police precincts", st.geo)}${opt("cc", "Council districts", st.geo)}</select></label>
        ${[0, 1, 2].map(indSelect).join("")}
        ${placeSel}
        <label>Measure<span class="cp-seg" role="group" aria-label="Per resident or total">
          <button type="button" data-rate="1" aria-pressed="${st.rate}">Per resident</button>
          <button type="button" data-rate="0" aria-pressed="${!st.rate}">Total count</button>
        </span></label>
        <label>Period<select id="cp-period">${(DPERIODS || []).map((p) => opt(p.key, p.label, st.period)).join("")}</select></label>`;
    } else $("cp-controls").innerHTML = `${modeSeg}
      ${[0, 1, 2].map(indSelect).join("")}
      ${placeSel}
      <label>Show<span class="cp-seg" role="group" aria-label="Chart layout">
        <button type="button" data-view="sep" aria-pressed="${st.view === "sep"}">Separate charts</button>
        <button type="button" data-view="idx" aria-pressed="${st.view === "idx"}">On one scale</button>
      </span></label>
      <label>Count<span class="cp-seg" role="group" aria-label="Monthly or 12-month">
        <button type="button" data-roll="1" aria-pressed="${st.roll}">12-month total</button>
        <button type="button" data-roll="0" aria-pressed="${!st.roll}">Each month</button>
      </span></label>
      <label>Since<select id="cp-since">${opt("all", "All years", st.since)}${years.map((y) => opt(y, y, st.since)).join("")}</select></label>`;
    $("cp-controls").querySelectorAll("select[data-slot]").forEach((s) => s.addEventListener("change", () => {
      st.ids[+s.dataset.slot] = s.value || null;
      if (!st.ids[0]) st.ids[0] = INDEX.indicators[0].id;
      st.base = null; update();
    }));
    $("cp-place").addEventListener("change", (e) => { st.place = e.target.value; update(); });
    $("cp-controls").querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { st.mode = b.dataset.mode; update(); }));
    if (dist) {
      $("cp-period").addEventListener("change", (e) => { st.period = e.target.value; update(); });
      $("cp-geo").addEventListener("change", (e) => { st.geo = e.target.value; if (st.place !== "city" && !(st.place.startsWith("boro") && st.geo !== "cc") && geoOf(st.place) !== st.geo) st.place = "city"; update(); });
      $("cp-controls").querySelectorAll("[data-rate]").forEach((b) => b.addEventListener("click", () => { st.rate = b.dataset.rate === "1"; update(); }));
      return;
    }
    $("cp-since").addEventListener("change", (e) => { st.since = e.target.value; st.base = null; update(); });
    $("cp-controls").querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => { st.view = b.dataset.view; update(); }));
    $("cp-controls").querySelectorAll("[data-roll]").forEach((b) => b.addEventListener("click", () => { st.roll = b.dataset.roll === "1"; update(); }));
  }

  // ---------- Data ----------
  async function getInd(id) {
    if (!cache.has(id)) cache.set(id, fetch(`data/indicators/${id}.json`).then((r) => { if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`); return r.json(); }));
    return cache.get(id);
  }

  function partialInfo(doc) {
    // last month is partial when the latest date falls before that month's last day
    if (!doc.latest_date) return false;
    const last = doc.end;
    const lastDay = new Date(Date.UTC(+last.slice(0, 4), +last.slice(5, 7), 0)).toISOString().slice(0, 10);
    return doc.latest_date.slice(0, 7) === last && doc.latest_date < lastDay;
  }

  function seriesFor(doc, months) {
    if (isAnnual(doc)) {
      const own = monthRange(doc.start, doc.end), arr = doc.series.city, fyv = new Map();
      own.forEach((m, i) => { if (arr[i] != null) fyv.set(fyOf(m), arr[i]); });
      return { vals: months.map((m) => (m.endsWith("-06") && fyv.has(fyOf(m)) ? fyv.get(fyOf(m)) : null)), partialIdx: -1, fyv };
    }
    const own = monthRange(doc.start, doc.end);
    const arr = doc.series[st.place] || doc.series.city;
    const at = new Map(own.map((m, i) => [m, arr[i]]));
    const partial = partialInfo(doc);
    let vals = months.map((m) => (at.has(m) ? at.get(m) : null));
    if (st.roll) {
      const raw = vals;
      vals = raw.map((_, i) => {
        if (i < 11) return null;
        let s = 0;
        for (let j = i - 11; j <= i; j++) { if (raw[j] == null) return null; s += raw[j]; }
        return s;
      });
    }
    const lastIdx = months.indexOf(doc.end);
    return { vals, partialIdx: partial && lastIdx >= 0 ? lastIdx : -1 };
  }

  // ---------- Update ----------
  let DPERIODS = null;
  async function update() {
    if (st.mode === "dist") {
      const annual = new Set(INDEX.indicators.filter((i) => i.annual).map((i) => i.id));
      st.ids = st.ids.map((id) => (annual.has(id) ? null : id));
      if (!st.ids[0]) st.ids[0] = st.ids[1] || st.ids[2] || INDEX.indicators.find((i) => !i.annual).id;
      if (st.ids[1] === st.ids[0]) st.ids[1] = null;
      if (st.ids[2] === st.ids[0]) st.ids[2] = null;
    }
    if (st.mode === "dist" && !st.ids[1] && st.ids[2]) { st.ids[1] = st.ids[2]; st.ids[2] = null; }
    const ids = st.ids.filter(Boolean);
    $("cp-status").textContent = "Loading…";
    let docs;
    try {
      docs = await Promise.all(ids.map(getInd));
      if (st.mode === "dist" && !POP) POP = await fetch("data/indicators/population.json").then((r) => { if (!r.ok) throw new Error(`population: HTTP ${r.status}`); return r.json(); });
    } catch (e) { writeURL(); drawControls(); $("cp-status").textContent = `Couldn't load the data (${e.message}).`; return; }
    const slots = st.ids.map((id) => (id ? docs[ids.indexOf(id)] : null));
    const active = slots.map((d, i) => d && { doc: d, slot: i }).filter(Boolean);
    if (st.mode === "dist") {
      DPERIODS = distPeriods(active.map((a) => a.doc));
      if (!DPERIODS.some((p) => p.key === st.period)) st.period = "last";
      writeURL(); drawControls();
      $("cp-zero-wrap").innerHTML = "";
      return drawDistricts(active);
    }
    writeURL();
    drawControls();

    // time domain: union for separate charts, overlap for one scale
    const starts = active.map((a) => a.doc.start), ends = active.map((a) => a.doc.end);
    let lo = st.view === "idx" ? starts.sort().slice(-1)[0] : starts.sort()[0];
    let hi = st.view === "idx" ? ends.sort()[0] : ends.sort().slice(-1)[0];
    if (st.since !== "all") {
      const want = st.since + "-01";
      const sinceLo = st.roll ? addMonths(want, -11) : want;
      if (sinceLo > lo) lo = sinceLo;
    }
    if (lo > hi) { $("cp-status").textContent = "These indicators don't overlap in time."; $("cp-charts").innerHTML = ""; return; }
    const months = monthRange(lo, hi);
    const series = active.map((a) => Object.assign({ doc: a.doc, slot: a.slot }, seriesFor(a.doc, months)));
    // drop leading months where nothing has a value (the rolling window warm-up, or "since")
    let first = 0;
    const showFrom = st.since !== "all" ? st.since + "-01" : null;
    while (first < months.length - 1 && (series.every((s) => s.vals[first] == null) || (showFrom && months[first] < showFrom))) first++;
    const M = months.slice(first);
    series.forEach((s) => { s.vals = s.vals.slice(first); s.partialIdx = s.partialIdx >= first ? s.partialIdx - first : -1; });

    const placeTxt = placeName(st.place);
    $("cp-status").textContent = `${placeTxt}, ${monthLabel(M[0])} to ${monthLabel(M[M.length - 1])}. ${series.every((s) => isAnnual(s.doc)) ? "Each point is one fiscal year." : st.roll ? "Each point is the total for the 12 months ending that month." : "Each point is one month."}`;
    drawNotes(series, M);
    if (st.view === "idx") drawIndexed(series, M); else drawSeparate(series, M);
    drawTools(series, M);
    drawDefs(series);
  }

  function drawNotes(series, M) {
    const notes = [];
    const monthly = series.filter((s) => !isAnnual(s.doc));
    const starts = monthly.map((s) => s.doc.start);
    if (st.view === "sep" && new Set(starts).size > 1) {
      const first = starts.slice().sort()[0];
      const byStart = new Map();
      monthly.forEach((s) => { if (!byStart.has(s.doc.start)) byStart.set(s.doc.start, []); byStart.get(s.doc.start).push(esc(s.doc.short)); });
      const parts = [...byStart.entries()].sort().map(([start, names]) => `${names.join(" and ")} data ${start === first ? "goes back to" : (names.length > 1 ? "start in" : "starts in")} ${monthLabel(start)}`);
      notes.push(parts.join("; ") + ".");
    }
    const ann = series.filter((s) => isAnnual(s.doc));
    if (ann.length) {
      const names = listWords(ann.map((s) => esc(s.doc.short)));
      notes.push(`${names} ${ann.length === 1 ? "comes" : "come"} from the Mayor's Management Report: one point per fiscal year, July to June, drawn at June.${ann.length < series.length ? (st.roll ? " The 12-month totals at each June cover the same months, so they line up with those points." : " Monthly counts are on a different footing; switch to “12-month total” to line them up with the fiscal years.") : ""}`);
      if (st.place !== "city") notes.push(`The report gives ${names} only for the whole city, so ${ann.length === 1 ? "that line shows" : "those lines show"} New York City, not ${geoOf(st.place) === "pct" ? "the " : ""}${esc(placeName(st.place))}.`);
    }
    if (st.view === "idx") notes.push(`“On one scale” sets each indicator's average in the base year to 100, so the lines show change, not size. 120 means 20% above that indicator's own base-year level. Only the months all ${series.length > 1 ? "selected indicators" : "of it"} cover are shown.`);
    if (st.place !== "city" && !st.place.startsWith("boro")) {
      const g = geoOf(st.place), noun = { cd: "district", pct: "precinct", cc: "council district" }[g];
      const key = { cd: "share_in_districts", pct: "share_in_precincts", cc: "share_in_council" }[g];
      const low = series.filter((s) => s.doc[key] != null && s.doc[key] < 0.97);
      if (low.length) notes.push(`For a single ${noun}: ${low.map((s) => `${Math.round(100 * (1 - s.doc[key]))}% of ${esc(lowerFirst(s.doc.short))} records have no ${noun} (no location, or a place outside them)`).join("; ")}, so ${noun} counts run slightly low.`);
      if (g === "cc") notes.push("Council districts are the lines drawn in 2023, applied to every year.");
      const NYPD = new Set(["qgea-i56i", "5uac-w243", "8h9b-rp9u", "uip8-fykc", "5ucz-vwe8"]);
      if ((st.place === "p105" || st.place === "p116") && series.some((s) => s.doc.sources.some((x) => NYPD.has(x.dataset))))
        notes.push("The 116th Precinct was carved out of the 105th in southeast Queens. NYPD files records by the precinct it recorded, so NYPD lines for these two precincts break in December 2024, when the 116th opened in NYPD's records; other lines use today's boundaries throughout.");
    }
    $("cp-notes").innerHTML = notes.map((n) => `<p>${n}</p>`).join("");
  }

  // ---------- Charts ----------
  function niceTicks(lo, hi, n) {
    if (hi === lo) hi = lo + (Math.abs(lo) || 1);
    const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw);
    const ticks = [];
    for (let v = Math.floor(lo / step) * step; v <= Math.ceil(hi / step) * step + step / 2; v += step) ticks.push(+v.toFixed(10));
    return ticks;
  }
  function xLabels(M, iw) {
    const out = [];
    const years = M.length / 12;
    if (M.length <= 15) { M.forEach((m, i) => { if (i % 2 === 0) out.push([i, MON[+m.slice(5, 7) - 1] + (m.endsWith("-01") || i === 0 ? " ’" + m.slice(2, 4) : "")]); }); return out; }
    const every = Math.max(1, Math.ceil(years / Math.max(2, Math.floor(iw / 58))));
    M.forEach((m, i) => { const y = +m.slice(0, 4); if (m.endsWith("-01") && y % every === 0) out.push([i, String(y)]); });
    return out;
  }
  function linePaths(vals, X, Y, partialIdx, connect) {
    const segs = []; let cur = [];
    vals.forEach((v, i) => { if (v == null) { if (cur.length && !connect) { segs.push(cur); cur = []; } } else cur.push(i); });
    if (cur.length) segs.push(cur);
    let dashed = "";
    const n = vals.length;
    if (partialIdx === n - 1 && n > 1 && vals[n - 1] != null && vals[n - 2] != null) {
      segs[segs.length - 1].pop();
      dashed = `M${X(n - 2).toFixed(1)},${Y(vals[n - 2]).toFixed(1)}L${X(n - 1).toFixed(1)},${Y(vals[n - 1]).toFixed(1)}`;
    }
    const solid = segs.map((sg) => sg.map((i, j) => (j ? "L" : "M") + X(i).toFixed(1) + "," + Y(vals[i]).toFixed(1)).join("")).join("");
    const lone = segs.filter((sg) => sg.length === 1).map((sg) => sg[0]);
    return { solid, dashed, lone };
  }

  const charts = [];   // {svg, X, iw, m, H, setHover}
  function attachHover(host, svg, W, m, iw, ih, n, onMove, onLeave) {
    const hit = svg.querySelector(".cp-hit");
    const idxAt = (ev) => { const r = svg.getBoundingClientRect(); const x = ((ev.clientX - r.left) / r.width) * W; return Math.max(0, Math.min(n - 1, Math.round(((x - m.l) / iw) * (n - 1)))); };
    hit.addEventListener("mousemove", (e) => onMove(idxAt(e)));
    hit.addEventListener("mouseleave", onLeave);
    hit.addEventListener("touchstart", (e) => onMove(idxAt(e.touches[0])), { passive: true });
    hit.addEventListener("touchmove", (e) => onMove(idxAt(e.touches[0])), { passive: true });
  }

  function drawSeparate(series, M) {
    const host = $("cp-charts");
    host.innerHTML = series.map((s) => `<div class="cp-chart" data-slot="${s.slot}">
      <div class="cp-chart-head"><h3><span class="sw" style="background:${COLORS[s.slot]}"></span>${esc(s.doc.label)}</h3><span class="cp-read"></span></div>
      <div class="cp-sub">${isAnnual(s.doc) ? `New York City${st.place !== "city" ? " (reported citywide only)" : ""} · ${esc(s.doc.unit)}, by fiscal year` : `${esc(placeName(st.place))} · ${st.roll ? `${esc(s.doc.unit)} in the 12 months ending each month` : `${esc(s.doc.unit)} per month`}`}</div>
      <div class="cp-plot"></div>
      ${smallWarn(s)}
    </div>`).join("");
    const parts = [];
    series.forEach((s, k) => {
      const plot = host.querySelectorAll(".cp-plot")[k];
      const W = Math.max(300, Math.round(plot.clientWidth) || 800), H = series.length > 2 ? 170 : 200;
      const m = { l: 50, r: 14, t: 8, b: 22 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
      const vals = s.vals.filter((v) => v != null);
      let lo = Math.min(...vals), hi = Math.max(...vals);
      if (st.zero) lo = Math.min(0, lo); else { const pad = (hi - lo) * 0.08 || 1; lo -= pad; hi += pad; }
      const ticks = niceTicks(lo, hi, 3), y0 = ticks[0], y1 = ticks[ticks.length - 1];
      const X = (i) => m.l + (M.length === 1 ? iw / 2 : (i / (M.length - 1)) * iw);
      const Y = (v) => m.t + ih - ((v - y0) / (y1 - y0 || 1)) * ih;
      const ann = isAnnual(s.doc);
      const p = linePaths(s.vals, X, Y, s.partialIdx, ann);
      if (ann) p.lone = s.vals.map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0);
      plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${esc(s.doc.label)} over time; the numbers are in the table below">
        ${ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}" class="${t === 0 ? "cp-base" : "cp-grid"}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" class="cp-ylab">${compact(t)}</text>`).join("")}
        ${xLabels(M, iw).map(([i, l]) => `<text x="${X(i)}" y="${H - 5}" class="cp-xlab">${l}</text>`).join("")}
        <path d="${p.solid}" fill="none" stroke="${HEX[s.slot]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${p.dashed ? `<path d="${p.dashed}" fill="none" stroke="${HEX[s.slot]}" stroke-width="2" stroke-dasharray="2 4" stroke-linecap="round"/>` : ""}
        ${p.lone.map((i) => `<circle cx="${X(i)}" cy="${Y(s.vals[i])}" r="${ann ? 3.5 : 2.5}" fill="${HEX[s.slot]}"${ann ? ' stroke="var(--surface)" stroke-width="1.5"' : ""}/>`).join("")}
        <line class="cp-cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
        <circle class="cp-dot" r="4.5" fill="${HEX[s.slot]}" stroke="#fff" stroke-width="2" visibility="hidden"/>
        <rect class="cp-hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
      </svg>`;
      parts.push({ s, svg: plot.querySelector("svg"), X, Y, read: host.querySelectorAll(".cp-read")[k], W, m, iw, ih });
    });
    // for a fiscal-year line, a month reads as its fiscal year, and the dot sits at that year's June
    const atIdx = (pt, i) => {
      if (!pt.s.fyv) return i;
      const j = M.indexOf(`${fyOf(M[i])}-06`);
      return j >= 0 ? j : -1;
    };
    const readout = (pt, i) => {
      if (pt.s.fyv) {
        const fy = fyOf(M[i]), v = pt.s.fyv.get(fy);
        pt.read.innerHTML = `${esc(fyLabel(fy))}: <b>${v == null ? "not reported yet" : fmtA(v)}</b>`;
        return;
      }
      const v = pt.s.vals[i];
      const partial = i === pt.s.partialIdx;
      pt.read.innerHTML = `${esc(monthLabel(M[i]))}: <b>${v == null ? "no data" : fmt(v)}</b>${partial ? " (incomplete month)" : ""}`;
    };
    const lastIdx = (pt) => { for (let i = M.length - 1; i >= 0; i--) if (pt.s.vals[i] != null) return i; return M.length - 1; };
    const rest = () => parts.forEach((pt) => {
      readout(pt, lastIdx(pt));
      pt.svg.querySelector(".cp-cross").setAttribute("visibility", "hidden");
      pt.svg.querySelector(".cp-dot").setAttribute("visibility", "hidden");
    });
    const hover = (i) => parts.forEach((pt) => {
      readout(pt, i);
      const c = pt.svg.querySelector(".cp-cross"), d = pt.svg.querySelector(".cp-dot");
      c.setAttribute("x1", pt.X(i)); c.setAttribute("x2", pt.X(i)); c.setAttribute("visibility", "visible");
      const j = atIdx(pt, i);
      if (j >= 0 && pt.s.vals[j] != null) { d.setAttribute("cx", pt.X(j)); d.setAttribute("cy", pt.Y(pt.s.vals[j])); d.setAttribute("visibility", "visible"); }
      else d.setAttribute("visibility", "hidden");
    });
    parts.forEach((pt) => attachHover(null, pt.svg, pt.W, pt.m, pt.iw, pt.ih, M.length, hover, rest));
    rest();
    $("cp-zero-wrap").innerHTML = `<label class="cp-zero"><input type="checkbox" ${st.zero ? "checked" : ""}> Start y-axes at zero${st.zero ? "" : " <span>(off: each axis is fitted to its data, which makes changes look bigger)</span>"}</label>`;
    $("cp-zero-wrap").querySelector("input").addEventListener("change", (e) => { st.zero = e.target.checked; update(); });
  }

  function smallWarn(s) {
    if (st.roll || isAnnual(s.doc)) return "";
    const v = s.vals.filter((x) => x != null).slice().sort((a, b) => a - b);
    const med = v.length ? v[Math.floor(v.length / 2)] : 0;
    return med < 10 ? `<p class="cp-warn">Fewer than 10 a month here in a typical month, so single months bounce around. The 12-month total is steadier.</p>` : "";
  }

  function drawIndexed(series, M) {
    // base year: the first full calendar year every line covers, unless chosen
    const years = [...new Set(M.map((m) => m.slice(0, 4)))].filter((y) => M.includes(y + "-01") && M.includes(y + "-12"))
      .filter((y) => series.every((s) => (isAnnual(s.doc) ? s.fyv.has(+y) : M.map((m, i) => [m, i]).filter(([m]) => m.startsWith(y)).every(([, i]) => s.vals[i] != null))));
    if (!years.length) { $("cp-charts").innerHTML = `<p class="cp-status">There isn't a full calendar year that all these lines cover. Try “Separate charts” or fewer indicators.</p>`; $("cp-zero-wrap").innerHTML = ""; return; }
    const base = years.includes(st.base) ? st.base : years[0];
    const rows = series.map((s) => {
      const bvals = isAnnual(s.doc) ? [s.fyv.get(+base)] : M.map((m, i) => [m, i]).filter(([m]) => m.startsWith(base)).map(([, i]) => s.vals[i]);
      const mean = bvals.reduce((a, b) => a + b, 0) / bvals.length;
      return Object.assign({}, s, { mean, idx: s.vals.map((v) => (v == null || !mean ? null : (100 * v) / mean)) });
    });
    const bad = rows.filter((r) => !r.mean);
    if (bad.length) { $("cp-charts").innerHTML = `<p class="cp-status">${bad.map((r) => esc(r.doc.short)).join(" and ")} had none here in ${base}, so there's no base to index to. Pick another base year or use “Separate charts.”</p>`; return; }
    const host = $("cp-charts");
    host.innerHTML = `<div class="cp-chart">
      <div class="cp-chart-head"><h3>Change since ${esc(base)}, ${esc(placeName(st.place))}</h3>
        <label style="font-size:12.5px;color:var(--ink-mute)">Base year <select id="cp-base">${years.map((y) => `<option${y === base ? " selected" : ""}>${y}</option>`).join("")}</select></label></div>
      <div class="cp-sub">${esc(base)} average = 100 for each line${rows.some((r) => isAnnual(r.doc)) ? ` (fiscal ${esc(base)} for the yearly report lines)` : ""} · ${st.roll ? "12-month totals" : "monthly counts"}</div>
      <div class="cp-legend">${rows.map((r) => `<span><i style="background:${HEX[r.slot]}"></i>${esc(r.doc.short)}</span>`).join("")}</div>
      <div class="cp-plot"></div>
      <div class="cp-tip" hidden></div>
    </div>`;
    $("cp-base").addEventListener("change", (e) => { st.base = e.target.value; update(); });
    const plot = host.querySelector(".cp-plot");
    const W = Math.max(300, Math.round(plot.clientWidth) || 800), H = 320;
    const labelW = W > 520 ? 120 : 0;
    const m = { l: 44, r: 14 + labelW, t: 10, b: 22 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
    const all = rows.flatMap((r) => r.idx.filter((v) => v != null));
    let lo = Math.min(...all, 100), hi = Math.max(...all, 100);
    if (st.zero) lo = 0; else { const pad = (hi - lo) * 0.08 || 5; lo -= pad; hi += pad; }
    const ticks = niceTicks(lo, hi, 5), y0 = ticks[0], y1 = ticks[ticks.length - 1];
    const X = (i) => m.l + (M.length === 1 ? iw / 2 : (i / (M.length - 1)) * iw);
    const Y = (v) => m.t + ih - ((v - y0) / (y1 - y0 || 1)) * ih;
    // direct labels at line ends, nudged apart
    const ends = rows.map((r) => { let i = r.idx.length - 1; while (i > 0 && r.idx[i] == null) i--; return { r, y: Y(r.idx[i]) }; }).sort((a, b) => a.y - b.y);
    for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 14) ends[k].y = ends[k - 1].y + 14;
    plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Indexed lines; the numbers are in the table below">
      ${ticks.map((t) => `<line x1="${m.l}" x2="${m.l + iw}" y1="${Y(t)}" y2="${Y(t)}" class="${t === 100 ? "cp-base" : "cp-grid"}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" class="cp-ylab">${t}</text>`).join("")}
      ${xLabels(M, iw).map(([i, l]) => `<text x="${X(i)}" y="${H - 5}" class="cp-xlab">${l}</text>`).join("")}
      ${rows.map((r) => { const ann = isAnnual(r.doc), p = linePaths(r.idx, X, Y, r.partialIdx, ann); return `<path d="${p.solid}" fill="none" stroke="${HEX[r.slot]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${p.dashed ? `<path d="${p.dashed}" fill="none" stroke="${HEX[r.slot]}" stroke-width="2" stroke-dasharray="2 4"/>` : ""}${ann ? r.idx.map((v, i) => (v == null ? "" : `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="3.5" fill="${HEX[r.slot]}" stroke="var(--surface)" stroke-width="1.5"/>`)).join("") : ""}`; }).join("")}
      ${labelW ? ends.map((e) => `<text x="${m.l + iw + 6}" y="${e.y + 4}" class="cp-dlab">${esc(e.r.doc.short)}</text>`).join("") : ""}
      <line class="cp-cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
      ${rows.map((r) => `<circle class="cp-dot" data-s="${r.slot}" r="4.5" fill="${HEX[r.slot]}" stroke="#fff" stroke-width="2" visibility="hidden"/>`).join("")}
      <rect class="cp-hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
    </svg>`;
    const svg = plot.querySelector("svg"), tip = host.querySelector(".cp-tip"), cross = svg.querySelector(".cp-cross");
    attachHover(null, svg, W, m, iw, ih, M.length, (i) => {
      cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.setAttribute("visibility", "visible");
      const jOf = (r) => (isAnnual(r.doc) ? M.indexOf(`${fyOf(M[i])}-06`) : i);
      rows.forEach((r) => { const d = svg.querySelector(`.cp-dot[data-s="${r.slot}"]`), j = jOf(r); if (j >= 0 && r.idx[j] != null) { d.setAttribute("cx", X(j)); d.setAttribute("cy", Y(r.idx[j])); d.setAttribute("visibility", "visible"); } else d.setAttribute("visibility", "hidden"); });
      tip.innerHTML = `<strong>${esc(monthLabel(M[i]))}</strong>${rows.map((r) => { const j = jOf(r), v = j >= 0 ? r.idx[j] : null; return `<div><i style="background:${HEX[r.slot]}"></i>${esc(r.doc.short)}${isAnnual(r.doc) ? `, fiscal ${fyOf(M[i])}` : ""}: ${v == null ? "–" : fmt(v)} <span style="opacity:.75">(${v == null ? "–" : fmtA(r.vals[j])})</span></div>`; }).join("")}`;
      tip.hidden = false;
      const rect = svg.getBoundingClientRect();
      tip.style.left = Math.min(Math.max((X(i) / W) * rect.width + 14, 110), rect.width - 110) + "px";
    }, () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); svg.querySelectorAll(".cp-dot").forEach((d) => d.setAttribute("visibility", "hidden")); });
    $("cp-zero-wrap").innerHTML = `<label class="cp-zero"><input type="checkbox" ${st.zero ? "checked" : ""}> Start the axis at zero${st.zero ? "" : " <span>(off: the axis is fitted to the lines, which makes changes look bigger)</span>"}</label>`;
    $("cp-zero-wrap").querySelector("input").addEventListener("change", (e) => { st.zero = e.target.checked; update(); });
    series.forEach((s, k) => { s.idx = rows[k].idx; });
  }

  // ---------- Across districts ----------
  const completeEnd = (doc) => (partialInfo(doc) ? addMonths(doc.end, -1) : doc.end);
  function distPeriods(docs) {
    const start = docs.map((d) => d.start).sort().slice(-1)[0];
    const end = docs.map(completeEnd).sort()[0];
    const out = [];
    if (addMonths(end, -11) >= start) out.push({ key: "last", label: `Latest 12 months, to ${monthLabel(end)}`, from: addMonths(end, -11), to: end });
    for (let y = +end.slice(0, 4); y >= +start.slice(0, 4); y--) {
      if (`${y}-01` >= start && `${y}-12` <= end) out.push({ key: String(y), label: String(y), from: `${y}-01`, to: `${y}-12` });
    }
    return out;
  }
  function windowSum(doc, key, from, to) {
    const own = monthRange(doc.start, doc.end), arr = doc.series[key];
    if (!arr) return null;
    let s = 0;
    for (let i = 0; i < own.length; i++) if (own[i] >= from && own[i] <= to) { if (arr[i] == null) return null; s += arr[i]; }
    return s;
  }
  function ranks(v) {
    const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = new Array(v.length);
    for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1; i = j + 1; }
    return r;
  }
  function spearman(a, b) {
    const ra = ranks(a), rb = ranks(b), n = a.length, ma = (n + 1) / 2;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) { num += (ra[i] - ma) * (rb[i] - ma); da += (ra[i] - ma) ** 2; db += (rb[i] - ma) ** 2; }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }
  const POPSEC = { cd: "districts", pct: "precincts", cc: "council" };
  const popOf = (u) => (POP[POPSEC[st.geo]] || {})[u.popKey] || { residents: 0, jobs: 0 };
  const isJobs = (u) => { const p = popOf(u); return p.jobs > p.residents; };
  const dLabel = (d) => d.label;
  const MIN_RES = 1000;
  const P116_FIRST = "2025-01";
  const nounOf = () => ({ cd: ["community district", "community districts"], pct: ["precinct", "precincts"], cc: ["council district", "council districts"] }[st.geo]);
  const listWords = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);

  function drawDistricts(active) {
    const per = DPERIODS.find((p) => p.key === st.period);
    const host = $("cp-charts");
    if (!per) {
      $("cp-status").textContent = "These indicators don't share 12 complete months, so there's no common period to compare.";
      host.innerHTML = ""; $("cp-notes").innerHTML = ""; $("cp-tools").innerHTML = ""; drawDefs(active); return;
    }
    const UNITS = unitsFor(st.geo);
    const NOUN = { cd: ["community district", "community districts"], pct: ["precinct", "precincts"], cc: ["council district", "council districts"] }[st.geo];
    const NYPD = new Set(["qgea-i56i", "5uac-w243", "8h9b-rp9u", "uip8-fykc", "5ucz-vwe8"]);
    const isNypd = (doc) => doc.sources.some((x) => NYPD.has(x.dataset));
    const split116 = [];
    // one measure per indicator: count, and rate per 1,000 (or per 100,000 when typical rates are under one per 1,000)
    const ms = active.map((a) => {
      const counts = UNITS.map((d) => windowSum(a.doc, d.cd, per.from, per.to));
      // NYPD files records by the precinct it recorded; the 116th only appears once it opened
      // (mid-December 2024 in NYPD's complaint and arrest tables, apart from one stray earlier record), so
      // any period starting before January 2025 leaves both precincts out
      if (st.geo === "pct" && isNypd(a.doc) && per.from < P116_FIRST) {
        UNITS.forEach((u, i) => { if (u.cd === "p105" || u.cd === "p116") counts[i] = null; });
        split116.push({ doc: a.doc });
      }
      const r1k = UNITS.map((d, i) => { const res = popOf(d).residents; return counts[i] == null || res < MIN_RES ? null : (1000 * counts[i]) / res; });
      const sorted = r1k.filter((x) => x != null).sort((x, y) => x - y);
      const per100k = sorted.length && sorted[Math.floor(sorted.length / 2)] < 1;
      const mult = per100k ? 100 : 1;
      return Object.assign({}, a, { counts, rates: r1k.map((x) => (x == null ? null : x * mult)), base: per100k ? "100,000" : "1,000" });
    });
    const val = (m, i) => (st.rate ? m.rates[i] : m.counts[i]);
    const unitTxt = (m) => (st.rate ? `${m.doc.unit} per ${m.base} residents` : `${m.doc.unit}`);
    const fmtV = (m, v) => (v == null ? "–" : st.rate ? (v < 10 ? fmt1(v) : fmt(v)) : fmt(v));
    const rows = UNITS.map((d, i) => ({ d, i, jobs: isJobs(d), vals: ms.map((m) => val(m, i)) }))
      .filter((r) => r.vals.every((v) => v != null))
      .filter((r) => st.jobs || !st.rate || !r.jobs);
    const jobsList = UNITS.filter((d) => isJobs(d) && popOf(d).residents >= MIN_RES);
    const tiny = UNITS.filter((d) => popOf(d).residents < MIN_RES);
    const periodTxt = per.key === "last" ? `${monthLabel(per.from)} to ${monthLabel(per.to)}` : `${per.key}`;
    $("cp-status").textContent = `${rows.length === UNITS.length ? `The ${UNITS.length}` : `${rows.length} of the ${UNITS.length}`} ${st.geo === "pct" ? "police precincts" : NOUN[1]}, ${per.key === "last" ? periodTxt : "in " + periodTxt}. ${st.rate ? `Rates use each ${NOUN[0]}'s 2020 census population.` : "Total counts, not adjusted for population."}`;

    // notes
    const notes = [];
    const have = (n) => (n === 1 ? "has" : "have");
    if (st.rate && jobsList.length) notes.push(`${listWords(jobsList.map(dLabel))} ${have(jobsList.length)} more jobs than residents, so commuters and visitors push ${jobsList.length === 1 ? "its" : "their"} per-resident rates up. They're drawn as open circles.`);
    if (!st.rate) notes.push(`Totals mostly track how many people live and work in a ${NOUN[0]}. “Per resident” is usually the fairer comparison.`);
    if (st.rate && tiny.length) notes.push(`${listWords(tiny.map((d) => d.cd === "p22" ? "The 22nd Precinct (Central Park)" : dLabel(d)))} ${have(tiny.length)} fewer than ${fmt(MIN_RES)} residents, too few for a per-resident rate, and ${tiny.length === 1 ? "is" : "are"} left out.`);
    if (split116.length) notes.push(`The 116th Precinct was carved out of the 105th in southeast Queens; NYPD's records start placing crimes and arrests there in mid-December 2024. Because this period starts before 2025, both precincts are left out for ${listWords(split116.map((x) => esc(lowerFirst(x.doc.short))))}.`);
    const shareKey = { cd: "share_in_districts", pct: "share_in_precincts", cc: "share_in_council" }[st.geo];
    const low = ms.filter((m) => m.doc[shareKey] != null && m.doc[shareKey] < 0.97);
    if (low.length) notes.push(`${low.map((m) => `${Math.round(100 * (1 - m.doc[shareKey]))}% of ${esc(lowerFirst(m.doc.short))} records have no ${NOUN[0]}`).join("; ")}, so ${NOUN[0]} figures run low and the ${NOUN[1]} don't add up to the citywide total.`);
    if (st.geo !== "cd") notes.push(st.geo === "cc" ? "Council districts are the lines drawn in 2023, applied to every year, matched from each record's location." : "Precincts are NYPD's own for NYPD records; everything else is matched to today's precinct lines by location.");
    if (ms.some((m) => m.doc.id.endsWith("-311"))) notes.push("311 indicators count complaints, not conditions. They partly measure who is likely to call.");
    $("cp-notes").innerHTML = notes.map((n) => `<p>${n}</p>`).join("");

    const hl = st.place;
    const hlMatch = (d) => (hl === "city" ? false : hl.startsWith("boro") ? d.boro === hl.slice(4) : d.cd === hl);
    const dimOthers = hl.startsWith("boro");

    if (ms.length === 1) drawBars(host, ms[0], rows, val, unitTxt, fmtV, hlMatch, dimOthers);
    else drawScatter(host, ms, rows, unitTxt, fmtV, hlMatch, dimOthers);

    if (st.rate && jobsList.length) {
      const w = $("cp-zero-wrap");
      w.innerHTML = `<label class="cp-zero"><input type="checkbox" ${st.jobs ? "checked" : ""}> Include the ${jobsList.length} ${jobsList.length === 1 ? NOUN[0] : NOUN[1]} with more jobs than residents</label>`;
      w.querySelector("input").addEventListener("change", (e) => { st.jobs = e.target.checked; update(); });
    }
    drawDistTools(ms, rows, per, unitTxt);
    drawDefs(ms);
  }

  const axTitle = (m) => (st.rate ? `${m.doc.short} per ${m.base} residents` : `${m.doc.short}, total`);
  function axisTicks(max) { const t = niceTicks(0, max || 1, 5); return { ticks: t, top: t[t.length - 1] }; }

  function drawScatter(host, ms, rows, unitTxt, fmtV, hlMatch, dimOthers) {
    const [mx, my, mz] = ms;
    const xs = rows.map((r) => r.vals[0]), ys = rows.map((r) => r.vals[1]);
    const rho = rows.length > 4 ? spearman(xs, ys) : null;
    const a = rho == null ? 0 : Math.abs(rho);
    const how = a < 0.4 ? "loosely" : a < 0.7 ? "moderately" : "closely";
    const rel = a < 0.2 ? "barely move together" : rho < 0 ? `move in opposite directions, ${how}` : `move together ${how}`;
    const rhoTxt = rho == null ? "" : `Across these ${rows.length} ${nounOf()[1]}, ${esc(lowerFirst(mx.doc.short))} and ${esc(lowerFirst(my.doc.short))} ${rel} (rank correlation ${rho < 0 ? "−" : ""}${Math.abs(rho).toFixed(2)}). That doesn't show that one causes the other: both often track how dense, poor or busy a place is.`;
    host.innerHTML = `<div class="cp-chart">
      <div class="cp-chart-head"><h3>${esc(my.doc.short)} and ${esc(lowerFirst(mx.doc.short))}${mz ? `, sized by ${esc(lowerFirst(mz.doc.short))}` : ""}</h3></div>
      <p class="cp-rho">${rhoTxt}</p>
      <div class="cp-legend cp-dlegend">
        <span><i class="dot"></i>${esc(nounOf()[0][0].toUpperCase() + nounOf()[0].slice(1))}</span>
        ${st.rate && st.jobs ? `<span><i class="dot open"></i>More jobs than residents</span>` : ""}
        ${rows.some((r) => hlMatch(r.d)) ? `<span><i class="dot hl"></i>${esc(placeName(st.place))}</span>` : ""}
        ${mz ? `<span><i class="dot sm"></i><i class="dot lg"></i>Bigger dot: ${st.rate ? `higher ${esc(lowerFirst(mz.doc.short))} rate` : `more ${esc(lowerFirst(mz.doc.short))}`}</span>` : ""}
      </div>
      <div class="cp-plot"></div>
      <div class="cp-tip" hidden></div>
    </div>`;
    const plot = host.querySelector(".cp-plot");
    const W = Math.max(300, Math.round(plot.clientWidth) || 800);
    const H = Math.round(Math.min(540, Math.max(320, W * 0.6)));
    const m = { l: 52, r: 18, t: 12, b: 42 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
    const ax = axisTicks(Math.max(...xs)), ay = axisTicks(Math.max(...ys));
    const X = (v) => m.l + (v / ax.top) * iw, Y = (v) => m.t + ih - (v / ay.top) * ih;
    const zmax = mz ? Math.max(...rows.map((r) => r.vals[2])) : 0;
    const R = (r) => (mz ? Math.max(2.5, 14 * Math.sqrt((r.vals[2] || 0) / (zmax || 1))) : 5);
    const pts = rows.map((r) => ({ r, x: X(r.vals[0]), y: Y(r.vals[1]), rad: R(r), hl: hlMatch(r.d) }));
    const order = pts.slice().sort((p, q) => (p.hl - q.hl) || (q.rad - p.rad));
    // labels: the highlighted district, then the dots farthest out on either axis
    const rx = ranks(xs), ry = ranks(ys);
    const extreme = pts.map((p, i) => ({ p, s: Math.max(rx[i], ry[i]) })).sort((p, q) => q.s - p.s).map((e) => e.p);
    const want = pts.filter((p) => p.hl && !dimOthers).concat(extreme.filter((p) => !dimOthers || p.hl).slice(0, 4));
    const placed = [], labels = [];
    for (const p of want) {
      if (labels.some((l) => l.p === p)) continue;
      const txt = dLabel(p.r.d), w = txt.length * 6.3 + 4, h = 13;
      // right of the dot; above it when there's no room on the right
      let lx = p.x + p.rad + 4, ly = p.y + 3.5, anchor = "start";
      if (lx + w > m.l + iw) { anchor = "end"; lx = Math.min(p.x + w / 2, m.l + iw); ly = p.y - p.rad - 5; }
      const x0 = anchor === "start" ? lx : lx - w;
      const box = { x0, x1: x0 + w, y0: ly - 12.5, y1: ly + 0.5 };
      if (placed.some((b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1))) continue;
      placed.push(box); labels.push({ p, txt, lx, ly, anchor });
    }
    const dotSvg = (p) => {
      const dim = dimOthers && !p.hl, open = p.r.jobs && st.rate, color = p.hl ? "#eb6834" : "#2a78d6";
      return open
        ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.rad.toFixed(1)}" fill="var(--surface)" stroke="${color}" stroke-width="2" opacity="${dim ? 0.22 : 1}"/>`
        : `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.rad.toFixed(1)}" fill="${color}" fill-opacity="${mz ? 0.7 : 0.85}" stroke="var(--surface)" stroke-width="1.5" opacity="${dim ? 0.22 : 1}"/>`;
    };
    plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Scatter plot of ${rows.length} ${nounOf()[1]}; the numbers are in the table below">
      ${ay.ticks.map((t) => `<line x1="${m.l}" x2="${m.l + iw}" y1="${Y(t)}" y2="${Y(t)}" class="${t === 0 ? "cp-base" : "cp-grid"}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" class="cp-ylab">${compact(t)}</text>`).join("")}
      ${ax.ticks.map((t) => `${t ? `<line x1="${X(t)}" x2="${X(t)}" y1="${m.t}" y2="${m.t + ih}" class="cp-grid"/>` : `<line x1="${X(0)}" x2="${X(0)}" y1="${m.t}" y2="${m.t + ih}" class="cp-base"/>`}<text x="${X(t)}" y="${m.t + ih + 15}" class="cp-xlab">${compact(t)}</text>`).join("")}
      <text x="${m.l + iw}" y="${H - 4}" class="cp-axt" text-anchor="end">${esc(axTitle(mx))} →</text>
      <text x="${m.l + 4}" y="${m.t + 11}" class="cp-axt">↑ ${esc(axTitle(my))}</text>
      ${order.map(dotSvg).join("")}
      ${labels.map((l) => `<text x="${l.lx.toFixed(1)}" y="${l.ly.toFixed(1)}" text-anchor="${l.anchor}" class="cp-plab">${esc(l.txt)}</text>`).join("")}
      <circle class="cp-ring" r="0" fill="none" stroke="var(--ink)" stroke-width="1.5" visibility="hidden"/>
      <rect class="cp-hit" x="0" y="0" width="${W}" height="${H}" fill="transparent"/>
    </svg>`;
    const svg = plot.querySelector("svg"), tip = host.querySelector(".cp-tip"), ring = svg.querySelector(".cp-ring");
    const near = (ev) => {
      const rc = svg.getBoundingClientRect(), k = W / rc.width;
      const x = (ev.clientX - rc.left) * k, y = (ev.clientY - rc.top) * k;
      let best = null, bd = 1e9;
      for (const p of pts) { const dd = Math.hypot(p.x - x, p.y - y) - p.rad; if (dd < bd) { bd = dd; best = p; } }
      return bd < 22 ? best : null;
    };
    const show = (ev) => {
      const p = near(ev);
      if (!p) { tip.hidden = true; ring.setAttribute("visibility", "hidden"); return; }
      ring.setAttribute("cx", p.x); ring.setAttribute("cy", p.y); ring.setAttribute("r", p.rad + 3); ring.setAttribute("visibility", "visible");
      const pop = popOf(p.r.d);
      tip.innerHTML = `<strong>${esc(dLabel(p.r.d))}${p.r.d.name ? ": " + esc(p.r.d.name) : ""}</strong>
        ${ms.map((mm, k) => `<div>${esc(mm.doc.short)}: ${fmtV(mm, p.r.vals[k])}${st.rate ? ` per ${mm.base} <span style="opacity:.75">(${fmt(mm.counts[p.r.i])} total)</span>` : ""}</div>`).join("")}
        <div style="opacity:.75">${fmt(pop.residents)} residents${p.r.jobs ? `, ${fmt(pop.jobs)} jobs` : ""}</div>`;
      tip.hidden = false;
      const rc = svg.getBoundingClientRect(), k = rc.width / W, box = tip.parentElement.getBoundingClientRect();
      const ox = rc.left - box.left, oy = rc.top - box.top;
      tip.style.left = ox + Math.min(Math.max(p.x * k, 120), rc.width - 120) + "px";
      tip.style.top = oy + p.y * k + p.rad * k + 10 + "px";
    };
    const hit = svg.querySelector(".cp-hit");
    hit.addEventListener("mousemove", show);
    hit.addEventListener("mouseleave", () => { tip.hidden = true; ring.setAttribute("visibility", "hidden"); });
    hit.addEventListener("touchstart", (e) => show(e.touches[0]), { passive: true });
  }

  function drawBars(host, mm, rows, val, unitTxt, fmtV, hlMatch, dimOthers) {
    const sorted = rows.slice().sort((p, q) => q.vals[0] - p.vals[0]);
    host.innerHTML = `<div class="cp-chart">
      <div class="cp-chart-head"><h3>${esc(mm.doc.label)}, by ${esc(nounOf()[0])}</h3></div>
      <div class="cp-sub">${esc(unitTxt(mm))}, highest first. Pick a second indicator under “Up” to plot one against the other.</div>
      <div class="cp-plot"></div>
      <div class="cp-tip" hidden></div>
    </div>`;
    const plot = host.querySelector(".cp-plot");
    const W = Math.max(300, Math.round(plot.clientWidth) || 800);
    const wide = W > 560, row = 15, labW = wide ? 250 : 92;
    const m = { l: labW, r: 46, t: 20, b: 6 }, iw = W - m.l - m.r, H = m.t + sorted.length * row + m.b;
    const ax = axisTicks(sorted.length ? sorted[0].vals[0] : 1);
    const X = (v) => m.l + (v / ax.top) * iw;
    const name = (d) => { const s = wide && d.name ? `${dLabel(d)}: ${d.name}` : dLabel(d); return s.length > 40 ? s.slice(0, 39) + "…" : s; };
    plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${esc(nounOf()[1][0].toUpperCase() + nounOf()[1].slice(1))} ranked by ${esc(lowerFirst(mm.doc.short))}; the numbers are in the table below">
      ${ax.ticks.map((t) => `<line x1="${X(t)}" x2="${X(t)}" y1="${m.t - 4}" y2="${H - m.b}" class="${t === 0 ? "cp-base" : "cp-grid"}"/><text x="${X(t)}" y="${m.t - 8}" class="cp-xlab">${compact(t)}</text>`).join("")}
      ${sorted.map((r, k) => {
        const y = m.t + k * row, hlit = hlMatch(r.d), dim = dimOthers && !hlit;
        const w = Math.max(1, X(r.vals[0]) - m.l), color = hlit ? "#eb6834" : "#2a78d6";
        const bar = r.jobs && st.rate
          ? `<rect x="${m.l}" y="${y + 3}" width="${w}" height="9" rx="2" fill="var(--surface)" stroke="${color}" stroke-width="1.5"/>`
          : `<rect x="${m.l}" y="${y + 3}" width="${w}" height="9" rx="2" fill="${color}"/>`;
        const showVal = k === 0 || hlit;
        return `<g opacity="${dim ? 0.25 : 1}" data-k="${k}"><text x="${m.l - 8}" y="${y + 11}" class="cp-blab${hlit ? " hl" : ""}">${esc(name(r.d))}</text>${bar}${showVal ? `<text x="${m.l + w + 5}" y="${y + 11}" class="cp-bval">${fmtV(mm, r.vals[0])}</text>` : ""}</g>`;
      }).join("")}
      <rect class="cp-hit" x="0" y="${m.t}" width="${W}" height="${sorted.length * row}" fill="transparent"/>
    </svg>`;
    const svg = plot.querySelector("svg"), tip = host.querySelector(".cp-tip");
    const show = (ev) => {
      const rc = svg.getBoundingClientRect(), k = W / rc.width;
      const i = Math.floor(((ev.clientY - rc.top) * k - m.t) / row);
      const r = sorted[i];
      if (!r) { tip.hidden = true; return; }
      const pop = popOf(r.d);
      tip.innerHTML = `<strong>${esc(dLabel(r.d))}${r.d.name ? ": " + esc(r.d.name) : ""}</strong><div>${esc(mm.doc.short)}: ${fmtV(mm, r.vals[0])}${st.rate ? ` per ${mm.base} <span style="opacity:.75">(${fmt(mm.counts[r.i])} total)</span>` : ""}</div><div style="opacity:.75">Rank ${i + 1} of ${sorted.length} · ${fmt(pop.residents)} residents${r.jobs ? `, ${fmt(pop.jobs)} jobs` : ""}</div>`;
      tip.hidden = false;
      const box = tip.parentElement.getBoundingClientRect(), ox = rc.left - box.left, oy = rc.top - box.top;
      tip.style.left = ox + Math.min(Math.max(X(r.vals[0]) / k, 140), rc.width - 140) + "px";
      tip.style.top = oy + (m.t + (i + 1) * row) / k + 6 + "px";
    };
    const hit = svg.querySelector(".cp-hit");
    hit.addEventListener("mousemove", show);
    hit.addEventListener("mouseleave", () => { tip.hidden = true; });
    hit.addEventListener("touchstart", (e) => show(e.touches[0]), { passive: true });
  }

  function drawDistTools(ms, rows, per, unitTxt) {
    const head = [{ cd: "District", pct: "Precinct", cc: "Council district" }[st.geo], "Name", "Residents (2020)"].concat(ms.flatMap((m) => [m.doc.short + " (count)"].concat([`${m.doc.short} per ${m.base} residents`])));
    const body = rows.slice().sort((p, q) => q.vals[ms.length > 1 ? 1 : 0] - p.vals[ms.length > 1 ? 1 : 0])
      .map((r) => [dLabel(r.d), r.d.name + (r.jobs ? (r.d.name ? " " : "") + "(more jobs than residents)" : ""), popOf(r.d).residents].concat(ms.flatMap((m) => [m.counts[r.i], m.rates[r.i] == null ? null : +m.rates[r.i].toFixed(2)])));
    $("cp-tools").innerHTML = `<button type="button" class="link-btn" id="cp-csv">Download these numbers (CSV)</button>
      <button type="button" class="link-btn" id="cp-link">Copy a link to this comparison</button>
      <details id="cp-table"><summary style="cursor:pointer;color:var(--focus)">Show as a table</summary><div class="cp-tw"></div></details>`;
    const q = (v) => (typeof v === "string" && /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v == null ? "" : v);
    $("cp-csv").addEventListener("click", () => {
      const meta = `# ${unitsFor(st.geo).length} ${{ cd: "community districts", pct: "police precincts", cc: "council districts" }[st.geo]}; ${per.key === "last" ? monthLabel(per.from) + " to " + monthLabel(per.to) : per.key}; residents from the 2020 census; source: NYC Open Data via ${location.origin}${location.pathname}`;
      const csv = [meta, head.map(q).join(",")].concat(body.map((r) => r.map(q).join(","))).join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      a.download = `compare-${st.geo}-${st.ids.filter(Boolean).join("-")}-${per.key}.csv`;
      document.body.appendChild(a); a.click(); a.remove();
    });
    $("cp-link").addEventListener("click", (e) => {
      const b = e.target, url = location.href;
      const done = () => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy a link to this comparison"; }, 1200); };
      if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, () => window.prompt("Copy this link:", url)); else window.prompt("Copy this link:", url);
    });
    const det = $("cp-table");
    det.addEventListener("toggle", () => {
      if (!det.open) return;
      det.querySelector(".cp-tw").innerHTML = `<table class="dr-table"><thead><tr>${head.map((h, i) => `<th class="${i > 1 ? "num" : ""}">${esc(h)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((v, i) => `<td class="${i > 1 ? "num" : ""}">${i < 2 ? esc(v) : (typeof v === "number" && !Number.isInteger(v) ? fmt1(v) : fmt(v))}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    });
  }

  // ---------- Table, CSV ----------
  function drawTools(series, M) {
    const head = ["Month"].concat(series.flatMap((s) => [s.doc.short].concat(st.view === "idx" && s.idx ? [s.doc.short + " (index)"] : [])));
    const rows = M.map((m, i) => [m].concat(series.flatMap((s) => [s.vals[i]].concat(st.view === "idx" && s.idx ? [s.idx[i] == null ? null : +s.idx[i].toFixed(1)] : []))));
    $("cp-tools").innerHTML = `<button type="button" class="link-btn" id="cp-csv">Download these numbers (CSV)</button>
      <button type="button" class="link-btn" id="cp-link">Copy a link to this comparison</button>
      <details id="cp-table"><summary style="cursor:pointer;color:var(--focus)">Show as a table</summary><div class="cp-tw"></div></details>`;
    $("cp-csv").addEventListener("click", () => {
      const meta = `# ${placeName(st.place)}; ${st.roll ? "12-month totals ending each month" : "monthly counts"}; source: NYC Open Data via ${location.origin}${location.pathname}`;
      const csv = [meta, head.join(",")].concat(rows.map((r) => r.map((v) => (v == null ? "" : v)).join(","))).join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      a.download = `compare-${st.ids.filter(Boolean).join("-")}-${st.place}.csv`;
      document.body.appendChild(a); a.click(); a.remove();
    });
    $("cp-link").addEventListener("click", (e) => {
      const b = e.target, url = location.href;
      const done = () => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy a link to this comparison"; }, 1200); };
      if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, () => window.prompt("Copy this link:", url)); else window.prompt("Copy this link:", url);
    });
    const det = $("cp-table");
    det.addEventListener("toggle", () => {
      if (!det.open) return;
      det.querySelector(".cp-tw").innerHTML = `<table class="dr-table"><thead><tr>${head.map((h, i) => `<th class="${i ? "num" : ""}">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.slice().reverse().map((r) => `<tr>${r.map((v, i) => `<td class="${i ? "num" : ""}">${i === 0 ? esc(monthLabel(v)) : (typeof v === "number" && !Number.isInteger(v) ? fmt1(v) : fmt(v))}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    });
  }

  // ---------- Definitions ----------
  function drawDefs(series) {
    $("cp-defs").innerHTML = series.map((s) => {
      const d = s.doc;
      const partial = partialInfo(d);
      const srcs = d.sources.map((x) => `<a href="https://data.cityofnewyork.us/d/${esc(x.dataset)}" target="_blank" rel="noopener">${esc(x.name)}</a> (<a href="index.html#d=${esc(x.dataset)}">preview</a>)`).join(" and ");
      return `<div class="cp-def" style="border-top-color:${HEX[s.slot]}">
        <h4>${esc(d.label)}</h4>
        <p>${esc(d.what)}</p>
        ${d.caveats && d.caveats.length ? `<ul>${d.caveats.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
        ${isAnnual(d) ? `<p class="src">Fiscal ${d.fy[0]} to ${d.fy[d.fy.length - 1]}, citywide only. Source: <a href="${esc(d.sources[0].url)}" target="_blank" rel="noopener">${esc(d.sources[0].name)}</a>, indicator ${esc(d.sources[0].mmr_id)} (<a href="index.html#d=${esc(d.sources[0].dataset)}">preview</a>). Fetched ${dayLabel(d.updated)}.</p>` : `<p class="src">From ${monthLabel(d.start)}; latest record ${d.latest_date ? dayLabel(d.latest_date) : "unknown"}${partial ? `, so ${MONTHS[+d.end.slice(5, 7) - 1]} is incomplete and drawn dashed` : ""}. ${Math.round(1000 * d.share_in_districts) / 10}% of records fall in one of the 59 districts. Source: ${srcs}. Counted ${dayLabel(d.updated)}.</p>`}
      </div>`;
    }).join("");
  }

  // ---------- Boot ----------
  function applyURL() {
    Object.assign(st, DEFAULT, { ids: DEFAULT.ids.slice() });
    readURL();
    const known = new Set(INDEX.indicators.map((i) => i.id));
    st.ids = st.ids.map((id) => (id && known.has(id) ? id : null));
    if (!st.ids[0]) st.ids[0] = known.has(DEFAULT.ids[0]) ? DEFAULT.ids[0] : INDEX.indicators[0].id;
    if (st.place !== "city" && !st.place.startsWith("boro") && !unitsFor(geoOf(st.place)).some((d) => d.cd === st.place)) st.place = "city";
    if (st.mode === "dist" && st.place !== "city" && (st.place.startsWith("boro") ? st.geo === "cc" : geoOf(st.place) !== st.geo)) st.place = "city";
  }
  async function boot() {
    try {
      const [ix, ds] = await Promise.all([fetch("data/indicators/index.json").then((r) => r.json()), fetch("data/indicators/districts.json").then((r) => r.json())]);
      INDEX = ix; DIST = ds;
      // MMR lines are optional: the page works without them
      const mmr = await fetch("data/indicators/mmr-index.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (mmr) INDEX = Object.assign({}, ix, { indicators: ix.indicators.concat(mmr.indicators) });
    } catch (e) { $("cp-status").textContent = `Couldn't load the indicator list (${e.message}).`; return; }
    applyURL();
    const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
    const n = INDEX.indicators.filter((i) => !i.annual).length, na = INDEX.indicators.length - n;
    const w = (k) => (k < 10 ? WORDS[k] : k);
    $("cp-lede").textContent = `Put up to three of these ${w(n)} City measures side by side over time, for the whole city, a borough, a community district, a police precinct or a council district, or plot the places against each other per resident. Each is counted by month from the City's own open data.${na ? ` ${w(na)[0].toUpperCase() + String(w(na)).slice(1)} yearly citywide lines from the Mayor's Management Report are there to check against.` : ""}`;
    update();
    let t;
    window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(update, 200); });
    // A pasted or edited link in an open tab changes only the hash, which doesn't reload the page.
    window.addEventListener("hashchange", () => { applyURL(); update(); });
  }
  boot();
})();
