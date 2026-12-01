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
  const DEFAULT = { ids: ["major-felonies", "arrests", null], place: "city", view: "sep", roll: true, since: "all", zero: true, base: null };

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
  const monthLabel = (k) => `${MONTHS[+k.slice(5, 7) - 1]} ${k.slice(0, 4)}`;
  const dayLabel = (iso) => `${AP_MON[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}, ${iso.slice(0, 4)}`;
  function addMonths(ym, n) {
    let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + n;
    y += Math.floor((m - 1) / 12); m = ((m - 1) % 12 + 12) % 12 + 1;
    return `${y}-${String(m).padStart(2, "0")}`;
  }
  function monthRange(a, b) { const out = []; for (let c = a; c <= b; c = addMonths(c, 1)) out.push(c); return out; }

  const st = Object.assign({}, DEFAULT, { ids: DEFAULT.ids.slice() });
  let INDEX = null, DIST = null;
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
    history.replaceState(null, "", "#" + p.toString());
  }

  // ---------- Places ----------
  function placeName(key) {
    if (key === "city") return "New York City";
    if (key.startsWith("boro")) return DIST.boroughs[key.slice(4)];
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
    const topics = [...new Set(INDEX.indicators.map((i) => i.topic))];
    const indSelect = (slot) => {
      const cur = st.ids[slot];
      const taken = st.ids.filter((x, j) => x && j !== slot);
      return `<label>Indicator ${slot + 1}<span class="cp-ind"><span class="sw" style="background:${COLORS[slot]}"></span><select data-slot="${slot}">
        ${slot > 0 ? opt("", "None", cur || "") : ""}
        ${topics.map((t) => `<optgroup label="${esc(t)}">${INDEX.indicators.filter((i) => i.topic === t).map((i) => `<option value="${esc(i.id)}"${i.id === cur ? " selected" : ""}${taken.includes(i.id) ? " disabled" : ""}>${esc(i.short)}</option>`).join("")}</optgroup>`).join("")}
      </select></span></label>`;
    };
    const boros = Object.entries(DIST.boroughs);
    const placeSel = `<label>Place<select id="cp-place">
      ${opt("city", "New York City", st.place)}
      <optgroup label="Boroughs">${boros.map(([c, n]) => opt("boro" + c, n, st.place)).join("")}</optgroup>
      ${boros.map(([c, n]) => `<optgroup label="${esc(n)} community districts">${DIST.districts.filter((d) => d.cd[0] === c).map((d) => opt(d.cd, `${n} ${d.num}: ${d.name}`, st.place)).join("")}</optgroup>`).join("")}
    </select></label>`;
    const years = [];
    for (let y = 2006; y <= new Date().getFullYear() - 1; y++) years.push(String(y));
    $("cp-controls").innerHTML = `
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
  async function update() {
    writeURL();
    drawControls();
    const ids = st.ids.filter(Boolean);
    $("cp-status").textContent = "Loading…";
    let docs;
    try { docs = await Promise.all(ids.map(getInd)); }
    catch (e) { $("cp-status").textContent = `Couldn't load the data (${e.message}).`; return; }
    const slots = st.ids.map((id) => (id ? docs[ids.indexOf(id)] : null));
    const active = slots.map((d, i) => d && { doc: d, slot: i }).filter(Boolean);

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
    $("cp-status").textContent = `${placeTxt}, ${monthLabel(M[0])} to ${monthLabel(M[M.length - 1])}. ${st.roll ? "Each point is the total for the 12 months ending that month." : "Each point is one month."}`;
    drawNotes(series, M);
    if (st.view === "idx") drawIndexed(series, M); else drawSeparate(series, M);
    drawTools(series, M);
    drawDefs(series);
  }

  function drawNotes(series, M) {
    const notes = [];
    const starts = series.map((s) => s.doc.start);
    if (st.view === "sep" && new Set(starts).size > 1) {
      const first = starts.slice().sort()[0];
      const byStart = new Map();
      series.forEach((s) => { if (!byStart.has(s.doc.start)) byStart.set(s.doc.start, []); byStart.get(s.doc.start).push(esc(s.doc.short)); });
      const parts = [...byStart.entries()].sort().map(([start, names]) => `${names.join(" and ")} data ${start === first ? "goes back to" : (names.length > 1 ? "start in" : "starts in")} ${monthLabel(start)}`);
      notes.push(parts.join("; ") + ".");
    }
    if (st.view === "idx") notes.push(`“On one scale” sets each indicator's average in the base year to 100, so the lines show change, not size. 120 means 20% above that indicator's own base-year level. Only the months all ${series.length > 1 ? "selected indicators" : "of it"} cover are shown.`);
    if (/^\d{3}$/.test(st.place)) {
      const low = series.filter((s) => (s.doc.share_in_districts || 1) < 0.97);
      if (low.length) notes.push(`For a single district: ${low.map((s) => `${Math.round(100 * (1 - s.doc.share_in_districts))}% of ${esc(s.doc.short.toLowerCase())} records have no district (no location, or a place outside the 59 districts)`).join("; ")}, so district counts run slightly low.`);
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
  function linePaths(vals, X, Y, partialIdx) {
    const segs = []; let cur = [];
    vals.forEach((v, i) => { if (v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(i); });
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
      <div class="cp-sub">${esc(placeName(st.place))} · ${st.roll ? `${esc(s.doc.unit)} in the 12 months ending each month` : `${esc(s.doc.unit)} per month`}</div>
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
      const p = linePaths(s.vals, X, Y, s.partialIdx);
      plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${esc(s.doc.label)} over time; the numbers are in the table below">
        ${ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}" class="${t === 0 ? "cp-base" : "cp-grid"}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" class="cp-ylab">${compact(t)}</text>`).join("")}
        ${xLabels(M, iw).map(([i, l]) => `<text x="${X(i)}" y="${H - 5}" class="cp-xlab">${l}</text>`).join("")}
        <path d="${p.solid}" fill="none" stroke="${HEX[s.slot]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${p.dashed ? `<path d="${p.dashed}" fill="none" stroke="${HEX[s.slot]}" stroke-width="2" stroke-dasharray="2 4" stroke-linecap="round"/>` : ""}
        ${p.lone.map((i) => `<circle cx="${X(i)}" cy="${Y(s.vals[i])}" r="2.5" fill="${HEX[s.slot]}"/>`).join("")}
        <line class="cp-cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
        <circle class="cp-dot" r="4.5" fill="${HEX[s.slot]}" stroke="#fff" stroke-width="2" visibility="hidden"/>
        <rect class="cp-hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
      </svg>`;
      parts.push({ s, svg: plot.querySelector("svg"), X, Y, read: host.querySelectorAll(".cp-read")[k], W, m, iw, ih });
    });
    const readout = (pt, i) => {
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
      if (pt.s.vals[i] != null) { d.setAttribute("cx", pt.X(i)); d.setAttribute("cy", pt.Y(pt.s.vals[i])); d.setAttribute("visibility", "visible"); }
      else d.setAttribute("visibility", "hidden");
    });
    parts.forEach((pt) => attachHover(null, pt.svg, pt.W, pt.m, pt.iw, pt.ih, M.length, hover, rest));
    rest();
    $("cp-zero-wrap").innerHTML = `<label class="cp-zero"><input type="checkbox" ${st.zero ? "checked" : ""}> Start y-axes at zero${st.zero ? "" : " <span>(off: each axis is fitted to its data, which makes changes look bigger)</span>"}</label>`;
    $("cp-zero-wrap").querySelector("input").addEventListener("change", (e) => { st.zero = e.target.checked; update(); });
  }

  function smallWarn(s) {
    if (st.roll) return "";
    const v = s.vals.filter((x) => x != null).slice().sort((a, b) => a - b);
    const med = v.length ? v[Math.floor(v.length / 2)] : 0;
    return med < 10 ? `<p class="cp-warn">Fewer than 10 a month here in a typical month, so single months bounce around. The 12-month total is steadier.</p>` : "";
  }

  function drawIndexed(series, M) {
    // base year: the first full calendar year every line covers, unless chosen
    const years = [...new Set(M.map((m) => m.slice(0, 4)))].filter((y) => M.includes(y + "-01") && M.includes(y + "-12"))
      .filter((y) => series.every((s) => M.map((m, i) => [m, i]).filter(([m]) => m.startsWith(y)).every(([, i]) => s.vals[i] != null)));
    if (!years.length) { $("cp-charts").innerHTML = `<p class="cp-status">There isn't a full calendar year that all these lines cover. Try “Separate charts” or fewer indicators.</p>`; $("cp-zero-wrap").innerHTML = ""; return; }
    const base = years.includes(st.base) ? st.base : years[0];
    const rows = series.map((s) => {
      const bvals = M.map((m, i) => [m, i]).filter(([m]) => m.startsWith(base)).map(([, i]) => s.vals[i]);
      const mean = bvals.reduce((a, b) => a + b, 0) / bvals.length;
      return Object.assign({}, s, { mean, idx: s.vals.map((v) => (v == null || !mean ? null : (100 * v) / mean)) });
    });
    const bad = rows.filter((r) => !r.mean);
    if (bad.length) { $("cp-charts").innerHTML = `<p class="cp-status">${bad.map((r) => esc(r.doc.short)).join(" and ")} had none here in ${base}, so there's no base to index to. Pick another base year or use “Separate charts.”</p>`; return; }
    const host = $("cp-charts");
    host.innerHTML = `<div class="cp-chart">
      <div class="cp-chart-head"><h3>Change since ${esc(base)}, ${esc(placeName(st.place))}</h3>
        <label style="font-size:12.5px;color:var(--ink-mute)">Base year <select id="cp-base">${years.map((y) => `<option${y === base ? " selected" : ""}>${y}</option>`).join("")}</select></label></div>
      <div class="cp-sub">${esc(base)} average = 100 for each line · ${st.roll ? "12-month totals" : "monthly counts"}</div>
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
      ${rows.map((r) => { const p = linePaths(r.idx, X, Y, r.partialIdx); return `<path d="${p.solid}" fill="none" stroke="${HEX[r.slot]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${p.dashed ? `<path d="${p.dashed}" fill="none" stroke="${HEX[r.slot]}" stroke-width="2" stroke-dasharray="2 4"/>` : ""}`; }).join("")}
      ${labelW ? ends.map((e) => `<text x="${m.l + iw + 6}" y="${e.y + 4}" class="cp-dlab">${esc(e.r.doc.short)}</text>`).join("") : ""}
      <line class="cp-cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
      ${rows.map((r) => `<circle class="cp-dot" data-s="${r.slot}" r="4.5" fill="${HEX[r.slot]}" stroke="#fff" stroke-width="2" visibility="hidden"/>`).join("")}
      <rect class="cp-hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
    </svg>`;
    const svg = plot.querySelector("svg"), tip = host.querySelector(".cp-tip"), cross = svg.querySelector(".cp-cross");
    attachHover(null, svg, W, m, iw, ih, M.length, (i) => {
      cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.setAttribute("visibility", "visible");
      rows.forEach((r) => { const d = svg.querySelector(`.cp-dot[data-s="${r.slot}"]`); if (r.idx[i] != null) { d.setAttribute("cx", X(i)); d.setAttribute("cy", Y(r.idx[i])); d.setAttribute("visibility", "visible"); } else d.setAttribute("visibility", "hidden"); });
      tip.innerHTML = `<strong>${esc(monthLabel(M[i]))}</strong>${rows.map((r) => `<div><i style="background:${HEX[r.slot]}"></i>${esc(r.doc.short)}: ${r.idx[i] == null ? "–" : fmt(r.idx[i])} <span style="opacity:.75">(${fmt(r.vals[i])})</span></div>`).join("")}`;
      tip.hidden = false;
      const rect = svg.getBoundingClientRect();
      tip.style.left = Math.min(Math.max((X(i) / W) * rect.width + 14, 110), rect.width - 110) + "px";
    }, () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); svg.querySelectorAll(".cp-dot").forEach((d) => d.setAttribute("visibility", "hidden")); });
    $("cp-zero-wrap").innerHTML = `<label class="cp-zero"><input type="checkbox" ${st.zero ? "checked" : ""}> Start the axis at zero${st.zero ? "" : " <span>(off: the axis is fitted to the lines, which makes changes look bigger)</span>"}</label>`;
    $("cp-zero-wrap").querySelector("input").addEventListener("change", (e) => { st.zero = e.target.checked; update(); });
    series.forEach((s, k) => { s.idx = rows[k].idx; });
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
        <p class="src">From ${monthLabel(d.start)}; latest record ${d.latest_date ? dayLabel(d.latest_date) : "unknown"}${partial ? `, so ${MONTHS[+d.end.slice(5, 7) - 1]} is incomplete and drawn dashed` : ""}. ${Math.round(1000 * d.share_in_districts) / 10}% of records fall in one of the 59 districts. Source: ${srcs}. Counted ${dayLabel(d.updated)}.</p>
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
    if (st.place !== "city" && !st.place.startsWith("boro") && !DIST.districts.some((d) => d.cd === st.place)) st.place = "city";
  }
  async function boot() {
    try {
      const [ix, ds] = await Promise.all([fetch("data/indicators/index.json").then((r) => r.json()), fetch("data/indicators/districts.json").then((r) => r.json())]);
      INDEX = ix; DIST = ds;
    } catch (e) { $("cp-status").textContent = `Couldn't load the indicator list (${e.message}).`; return; }
    applyURL();
    const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
    const n = INDEX.indicators.length;
    $("cp-lede").textContent = `Put up to three of these ${n < 10 ? WORDS[n] : n} City measures side by side over time, for the whole city, a borough or any of the 59 community districts. Each is counted by month from the City's own open data.`;
    update();
    let t;
    window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(update, 200); });
    // A pasted or edited link in an open tab changes only the hash, which doesn't reload the page.
    window.addEventListener("hashchange", () => { applyURL(); update(); });
  }
  boot();
})();
