/* Chart section for the preview drawer.
 * Asks the City's SODA API to do the counting (group by month, group by value),
 * so the page never downloads a dataset. Every chart says what it counts.
 */
(function () {
  "use strict";

  const BASE = "https://data.cityofnewyork.us";
  const BIG_ROWS = 3000000;          // above this (or unknown size), start with a recent window
  const TOP_N = 15;

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (n == null || !isFinite(n) ? "–" : Math.abs(n) >= 100 || Number.isInteger(n) ? Math.round(n).toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));
  function compact(n) {
    const a = Math.abs(n);
    if (a >= 1e9) return +(n / 1e9).toFixed(1) + "B";
    if (a >= 1e6) return +(n / 1e6).toFixed(1) + "M";
    if (a >= 1e4) return +(n / 1e3).toFixed(0) + "K";
    if (a >= 1e3) return +(n / 1e3).toFixed(1) + "K";
    return String(+n.toFixed(a < 10 && !Number.isInteger(n) ? 1 : 0));
  }
  const MONTHS = ["Jan.", "Feb.", "March", "April", "May", "June", "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec."];
  const ident = (f) => (/^[a-z_][a-z0-9_]*$/.test(f) ? f : "`" + f.replace(/`/g, "") + "`");
  const isoDay = (d) => d.toISOString().slice(0, 10);
  const MONTHS_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const periodLabel = (k) => (k.length === 4 ? k : `${MONTHS_FULL[+k.slice(5, 7) - 1]} ${k.slice(0, 4)}`);
  const longDay = (d) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;

  // ---------- Column roles ----------
  const SKIP_NUM = /(^|_)(id|key|zip|zipcode|postcode|bbl|bin|lat|latitude|lon|lng|longitude|x_coord|y_coord|x_coordinate|y_coordinate|coord|year|yr|code|cd|phone|district|precinct|pct|census|tract|block|lot|council|community|nta|borocode|boro_code|fips|objectid|fid)(_|$)|(^|_)(number|num|no|nbr)$|state_plane/i;
  const SKIP_CAT = /(^|_)(id|key|name|address|addr|street|phone|telephone|website|url|email|comments?|notes?|latitude|longitude|lat|lon|location|vin|plate|license_number|bbl|bin|unique)(_|$)/i;

  function dateScore(c) {
    const f = c.fieldName.toLowerCase(), s = f + " " + (c.name || "").toLowerCase();
    let sc = 0;
    if (/rpt_dt|report(ed)?_?d(ate|t)|date reported/.test(s)) sc += 6;           // NYPD convention: date of report
    if (/created|received|opened|filed|filing|issue|issued|occur|incident|crash|arrest|inspection|violation|request|submitted|start/.test(s)) sc += 3;
    if (/(^|_)date($|_)|_dt$|^date/.test(f)) sc += 1;
    if (/updated|modified|last|load|refresh|as_of|asof|extract|run_date|processed|closed|resolution|end|to_dt|expir|due|cmplt_to|dob$|birth/.test(s)) sc -= 4;
    if (/cmplnt_fr/.test(f)) sc -= 1;
    return sc;
  }
  function catScore(c) {
    const s = (c.fieldName + " " + (c.name || "")).toLowerCase();
    let sc = 0;
    if (/type|categor|class|kind|status|offense|ofns|reason|factor|agency|program|service|cause|violation|complaint|problem|law_cat|union|unit|level|grade|group|sector|gender|sex|race|age_group|health/.test(s)) sc += 3;
    if (/descr|desc$|_desc_|title|name/.test(s) && !/ofns_desc|law_cat|pd_desc/.test(s)) sc -= 1;
    if (/borough|boro/.test(s)) sc += 2;
    if (c.uniqueish) sc -= 3;
    if (c.card != null) {
      if (c.card >= 3 && c.card <= 200) sc += 2;
      if (c.card > 300) sc -= 4;
    }
    return sc;
  }

  function classify(meta) {
    const cols = (meta.columns || []).filter((c) => c.fieldName && !c.fieldName.startsWith(":"));
    let rows = null;
    for (const c of cols) {
      const cc = c.cachedContents || {};
      const nn = Number(cc.non_null), nl = Number(cc.null);
      if (cc.non_null != null && isFinite(nn)) rows = Math.max(rows || 0, nn + (isFinite(nl) ? nl : 0));
      c.card = cc.cardinality != null ? Number(cc.cardinality) : null;
      c.nonNull = cc.non_null != null && isFinite(nn) ? nn : null;
    }
    // On big tables the portal reports "cardinality" equal to the row count; that's not a real distinct count
    // (it also happens when every value really is different); either way it isn't a good grouping default
    if (rows) for (const c of cols) if (c.card != null && c.card >= rows * 0.99 && rows > 1000) { c.card = null; c.uniqueish = true; }
    const cover = (c) => (rows && c.nonNull != null ? c.nonNull / rows : 1);
    const dates = cols.filter((c) => /^(calendar_date|floating_timestamp|date)$/.test(c.dataTypeName) && c.nonNull !== 0)
      .sort((a, b) => (dateScore(b) - (cover(b) < 0.5 ? 4 : 0)) - (dateScore(a) - (cover(a) < 0.5 ? 4 : 0)));
    const nums = cols.filter((c) => c.dataTypeName === "number" && !SKIP_NUM.test(c.fieldName) && c.nonNull !== 0);
    const cats = cols.filter((c) => c.dataTypeName === "text" || c.dataTypeName === "checkbox" || (c.dataTypeName === "number" && /district|precinct|pct|borough|boro|council|community/i.test(c.fieldName)))
      .filter((c) => !SKIP_CAT.test(c.fieldName) || /borough|boro/i.test(c.fieldName))
      .filter((c) => c.card == null || (c.card >= 2 && (rows == null || rows < 40 || c.card < rows * 0.5)))
      .filter((c) => c.nonNull !== 0)
      .sort((a, b) => catScore(b) - catScore(a));
    return { cols, rows, dates, nums, cats };
  }

  // ---------- Fetch helpers ----------
  async function soda(id, params, signal) {
    const u = new URL(`${BASE}/resource/${encodeURIComponent(id)}.json`);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== "") u.searchParams.set(k, v);
    const r = await fetch(u.toString(), { signal });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const j = await r.json(); if (j && j.message) msg = j.message; } catch (_) { /* keep status */ }
      throw new Error(msg);
    }
    return { url: u.toString(), rows: await r.json() };
  }
  const metaCache = new Map();
  async function getMeta(id, signal) {
    if (metaCache.has(id)) return metaCache.get(id);
    const r = await fetch(`${BASE}/api/views/${encodeURIComponent(id)}.json`, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const m = await r.json();
    metaCache.set(id, m);
    return m;
  }

  // ---------- Spec (what to chart), kept in the URL as c=… ----------
  // mode "time" | "cat"; col; measure "count" | "sum:<field>" | "avg:<field>"; grain "m" | "y"; span "all" | "2" | "5"; date (dating column for "cat")
  const encodeSpec = (s) => [s.mode, s.col, s.measure, s.grain, s.span, s.date || ""].join("~");
  function decodeSpec(str) {
    if (!str) return null;
    const [mode, col, measure, grain, span, date] = str.split("~");
    if (mode !== "time" && mode !== "cat") return null;
    return { mode, col, measure: measure || "count", grain: grain === "y" ? "y" : "m", span: /^(all|2|5)$/.test(span) ? span : "all", date: date || "" };
  }

  // ---------- Mount ----------
  function mount(section, d, opts) {
    opts = opts || {};
    const ctl = new AbortController();
    const st = { color: opts.color || "#1a4d8f", maxCache: new Map(), showTail: false, zero: true, runId: 0 };
    section.innerHTML = `<h3>Chart</h3><p class="dr-muted">Reading the column list…</p>`;

    (async () => {
      try {
        st.meta = await getMeta(d.i, ctl.signal);
      } catch (e) {
        if (ctl.signal.aborted) return;
        section.innerHTML = `<h3>Chart</h3><p class="dr-muted">Couldn't read this dataset's columns from the City's API (${esc(e.message)}).</p>`;
        return;
      }
      st.info = classify(st.meta);
      const { dates, cats, cols } = st.info;
      if (!dates.length && !cats.length) {
        section.innerHTML = `<h3>Chart</h3><p class="dr-muted">Nothing here to chart automatically: the table has no date column and no column whose values repeat often enough to group.</p>`;
        return;
      }
      st.big = st.info.rows == null || st.info.rows > BIG_ROWS;
      const def = {
        mode: dates.length ? "time" : "cat",
        col: dates.length ? dates[0].fieldName : cats[0].fieldName,
        measure: "count", grain: "m",
        span: st.big && dates.length ? "2" : "all",
        date: dates.length ? dates[0].fieldName : "",
      };
      st.defaultKey = encodeSpec(def);
      const u = decodeSpec(opts.initial);
      const okCol = (f) => cols.some((c) => c.fieldName === f);
      st.spec = u && okCol(u.col) && (!u.date || okCol(u.date)) && (u.mode === "cat" || dates.length) ? Object.assign({}, def, u) : def;
      drawControls();
      run();
    })();

    const colLabel = (f) => { const c = st.info.cols.find((x) => x.fieldName === f); return c ? c.name || f : f; };

    function drawControls() {
      const { dates, cats, nums } = st.info, s = st.spec;
      const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
      const colOpts = (s.mode === "time" ? dates : cats).map((c) => opt(c.fieldName, c.name || c.fieldName, s.col)).join("");
      const measures = [opt("count", "Number of rows", s.measure)]
        .concat(nums.slice(0, 25).map((c) => opt("sum:" + c.fieldName, `Total of ${c.name || c.fieldName}`, s.measure)))
        .concat(nums.slice(0, 25).map((c) => opt("avg:" + c.fieldName, `Average of ${c.name || c.fieldName}`, s.measure)));
      const spanOpts = [opt("2", "Last 2 years", s.span), opt("5", "Last 5 years", s.span), opt("all", st.big ? "All dates (slow on a table this size)" : "All dates", s.span)].join("");
      section.innerHTML = `
        <h3>Chart</h3>
        <div class="ch-controls">
          <div class="ch-seg" role="group" aria-label="Chart type">
            <button type="button" data-mode="time" ${dates.length ? "" : "disabled"} aria-pressed="${s.mode === "time"}">Over time</button>
            <button type="button" data-mode="cat" ${cats.length ? "" : "disabled"} aria-pressed="${s.mode === "cat"}">By value</button>
          </div>
          <label>${s.mode === "time" ? "Date column" : "Group by"} <select data-k="col">${colOpts}</select></label>
          <label>Measure <select data-k="measure">${measures.join("")}</select></label>
          ${s.mode === "time" ? `<label>Step <select data-k="grain">${opt("m", "Month", s.grain)}${opt("y", "Year", s.grain)}</select></label>` : ""}
          ${dates.length ? `<label>Dates <select data-k="span">${spanOpts}</select></label>` : ""}
          ${s.mode === "cat" && dates.length && s.span !== "all" ? `<label>Dated by <select data-k="date">${dates.map((c) => opt(c.fieldName, c.name || c.fieldName, s.date)).join("")}</select></label>` : ""}
        </div>
        <div class="ch-out"></div>`;
      section.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
        if (b.dataset.mode === st.spec.mode) return;
        st.spec.mode = b.dataset.mode;
        st.spec.col = st.spec.mode === "time" ? st.spec.date || (dates[0] || {}).fieldName : (cats[0] || {}).fieldName;
        st.showTail = false;
        changed();
      }));
      section.querySelectorAll("select[data-k]").forEach((sel) => sel.addEventListener("change", () => {
        st.spec[sel.dataset.k] = sel.value;
        if (sel.dataset.k === "col" && st.spec.mode === "time") st.spec.date = sel.value;
        st.showTail = false;
        changed();
      }));
    }
    function changed() {
      drawControls();
      if (opts.onChange) opts.onChange(encodeSpec(st.spec) === st.defaultKey ? null : encodeSpec(st.spec));
      run();
    }

    async function latestDate(field) {
      if (st.maxCache.has(field)) return st.maxCache.get(field);
      // Always ask the API: the portal's cached "largest" value can be years out of date
      const parse = (s) => { const t = new Date(String(s).replace(/Z?$/, "Z")); return isNaN(t) ? null : t; };
      const { rows } = await soda(d.i, { $select: `max(${ident(field)}) as mx` }, ctl.signal);
      let mx = rows[0] && rows[0].mx ? parse(rows[0].mx) : null;
      const tooFar = new Date(); tooFar.setUTCFullYear(tooFar.getUTCFullYear() + 10);
      if (mx && mx >= tooFar) {
        // a typo far in the future; take the latest plausible date instead
        const { rows } = await soda(d.i, { $select: `max(${ident(field)}) as mx`, $where: `${ident(field)} < '${isoDay(tooFar)}T00:00:00'` }, ctl.signal);
        mx = rows[0] && rows[0].mx ? parse(rows[0].mx) : null;
      }
      st.maxCache.set(field, mx);
      return mx;
    }

    function whereFor(dateField, mx) {
      const hiD = new Date(); hiD.setUTCFullYear(hiD.getUTCFullYear() + 10);
      const f = ident(dateField);
      let from = "1900-01-01";
      if (st.spec.span !== "all" && mx) {
        const start = new Date(Date.UTC(mx.getUTCFullYear(), mx.getUTCMonth(), 1));
        start.setUTCMonth(start.getUTCMonth() - (Number(st.spec.span) * 12 - 1));
        from = isoDay(start);
      }
      return { clause: `${f} >= '${from}T00:00:00' and ${f} < '${isoDay(hiD)}T00:00:00'`, from };
    }

    function measureSelect() {
      const m = st.spec.measure;
      if (m === "count") return { sel: "count(*) as n", read: (r) => Number(r.n) };
      const [kind, f] = m.split(":");
      if (kind === "sum") return { sel: `sum(${ident(f)}) as n`, read: (r) => (r.n == null ? 0 : Number(r.n)) };
      return { sel: `sum(${ident(f)}) as s, count(${ident(f)}) as c`, read: (r) => ({ s: Number(r.s || 0), c: Number(r.c || 0) }), avg: true };
    }
    const measureWord = (s) => (s.measure === "count" ? "Rows" : s.measure.startsWith("sum") ? "Total" : "Average");

    async function run() {
      const out = section.querySelector(".ch-out");
      const runId = ++st.runId;
      const t0 = Date.now();
      const slow = st.big && st.spec.span === "all";
      out.innerHTML = `<p class="dr-muted ch-wait">Asking the City's API to count${slow ? ". On a table this size that can take a few minutes" : ""}… <span class="ch-secs"></span></p>`;
      clearInterval(st.ticker);
      st.ticker = setInterval(() => {
        const el = out.querySelector(".ch-secs");
        if (el) el.textContent = Math.round((Date.now() - t0) / 1000) + "s";
      }, 1000);
      try {
        const res = st.spec.mode === "time" ? await runTime() : await runCat();
        if (st.runId !== runId || ctl.signal.aborted) return;
        res.secs = (Date.now() - t0) / 1000;
        if (res.kind === "time") renderTime(out, res); else renderCat(out, res);
      } catch (e) {
        if (ctl.signal.aborted || st.runId !== runId) return;
        out.innerHTML = `<p class="dr-muted">The City's API didn't return a chart (${esc(e.message || "network error")}). ${st.big ? "Large tables sometimes time out; try a shorter date range." : "Keyless requests are sometimes throttled; try again in a minute."}</p>`;
      } finally {
        if (st.runId === runId) clearInterval(st.ticker);
      }
    }

    async function runTime() {
      const s = st.spec, m = measureSelect();
      const mxP = latestDate(s.col);
      const w = whereFor(s.col, s.span === "all" ? null : await mxP);
      const wantTotal = s.span === "all" && s.measure === "count";
      const [{ url, rows }, mx, tot] = await Promise.all([
        soda(d.i, { $select: `date_trunc_ym(${ident(s.col)}) as p, ${m.sel}`, $where: w.clause, $group: "p", $order: "p", $limit: 50000 }, ctl.signal),
        mxP.catch(() => null),
        wantTotal ? soda(d.i, { $select: "count(*) as n" }, ctl.signal).catch(() => null) : null,
      ]);
      const tableRows = tot && tot.rows[0] ? Number(tot.rows[0].n) : null;
      const pts = rows.filter((r) => r.p).map((r) => ({ p: r.p.slice(0, 7), v: m.read(r) }));
      return { kind: "time", url, pts, m, mx, from: w.from, tableRows, spec: Object.assign({}, s) };
    }

    async function runCat() {
      const s = st.spec, m = measureSelect();
      let where = null, mx = null, from = null;
      if (s.span !== "all" && s.date) {
        mx = await latestDate(s.date);
        const w = whereFor(s.date, mx);
        where = w.clause; from = w.from;
      }
      const f = ident(s.col);
      const [main, tot] = await Promise.all([
        soda(d.i, { $select: `${f} as k, ${m.sel}`, $where: where, $group: f, $order: m.avg ? "c DESC" : "n DESC", $limit: TOP_N }, ctl.signal),
        m.avg ? Promise.resolve(null) : soda(d.i, { $select: m.sel, $where: where }, ctl.signal).catch(() => null),
      ]);
      const total = tot && tot.rows[0] && tot.rows[0].n != null ? Number(tot.rows[0].n) : null;
      const bars = main.rows.map((r) => {
        const v = m.read(r);
        return { k: r.k == null || r.k === "" ? null : String(r.k), v: m.avg ? (v.c ? v.s / v.c : null) : v, c: m.avg ? v.c : null };
      });
      return { kind: "cat", url: main.url, bars, total, m, mx, from, spec: Object.assign({}, s) };
    }

    // ---------- Over time ----------
    function aggregate(res) {
      const byKey = new Map();
      for (const pt of res.pts) {
        const key = res.spec.grain === "y" ? pt.p.slice(0, 4) : pt.p;
        const cur = byKey.get(key) || (res.m.avg ? { s: 0, c: 0 } : 0);
        byKey.set(key, res.m.avg ? { s: cur.s + pt.v.s, c: cur.c + pt.v.c } : cur + (pt.v || 0));
      }
      const keys = [...byKey.keys()].sort();
      if (!keys.length) return [];
      // fill empty periods so gaps show as gaps, not as a straight line
      const all = [];
      if (res.spec.grain === "y") {
        for (let y = +keys[0]; y <= +keys[keys.length - 1]; y++) all.push(String(y));
      } else {
        let [y, mo] = keys[0].split("-").map(Number);
        const [ly, lm] = keys[keys.length - 1].split("-").map(Number);
        while (y < ly || (y === ly && mo <= lm)) {
          all.push(`${y}-${String(mo).padStart(2, "0")}`);
          mo++; if (mo > 12) { mo = 1; y++; }
        }
      }
      return all.map((k) => {
        const raw = byKey.get(k);
        if (res.m.avg) return { k, v: raw && raw.c ? raw.s / raw.c : null, n: raw ? raw.c : 0 };
        return { k, v: raw == null ? 0 : raw };
      });
    }

    function renderTime(out, res) {
      let pts = aggregate(res);
      const s = res.spec;
      const plotted = res.m.avg ? null : pts.reduce((a, p) => a + (p.v || 0), 0);
      res.coverage = res.tableRows && plotted != null && plotted < res.tableRows * 0.99 ? { plotted, rows: res.tableRows } : null;
      if (!pts.length) {
        out.innerHTML = `<p class="dr-muted">No rows with a usable date in ${esc(colLabel(s.col))}${s.span !== "all" ? " in this range" : ""}.</p>`;
        return;
      }
      // A sparse early tail (first 0.5% of the total stretched over 3+ years) gets cut, and the cut is stated
      let tailNote = "";
      if (!res.m.avg && !st.showTail && pts.length > 24) {
        const totalAll = pts.reduce((a, p) => a + (p.v || 0), 0);
        let cum = 0, cut = 0;
        for (let i = 0; i < pts.length; i++) { cum += pts[i].v || 0; if (totalAll > 0 && cum / totalAll >= 0.005) { cut = i; break; } }
        if ((s.grain === "y" ? cut : cut / 12) >= 3) {
          const dropped = pts.slice(0, cut).reduce((a, p) => a + (p.v || 0), 0);
          const what = s.measure === "count" ? `${fmt(dropped)} rows dated earlier, back to ${esc(periodLabel(pts[0].k))}, are` : `Earlier periods, back to ${esc(periodLabel(pts[0].k))} (a total of ${fmt(dropped)}), are`;
          tailNote = `<p class="dr-muted">Starts at ${esc(periodLabel(pts[cut].k))}. ${what} too sparse to plot usefully. <button type="button" class="link-btn ch-tail">Show them anyway</button></p>`;
          pts = pts.slice(cut);
        }
      }
      // The last period is partial when the data's latest date falls before that period ends
      let partial = false;
      if (res.mx && res.mx < new Date()) {
        const last = pts[pts.length - 1].k;
        const end = last.length === 4 ? new Date(Date.UTC(+last + 1, 0, 1)) : new Date(Date.UTC(+last.slice(0, 4), +last.slice(5, 7), 1));
        partial = isoDay(res.mx) < isoDay(new Date(end.getTime() - 86400000));
      }
      const grainWord = s.grain === "y" ? "year" : "month";
      const mcol = esc(colLabel(s.measure.slice(4)));
      const what = s.measure === "count" ? `Rows per ${grainWord}` : res.m.avg ? `Average ${mcol} per row, by ${grainWord}` : `Total ${mcol} per ${grainWord}`;
      const vals = pts.map((p) => p.v).filter((v) => v != null);
      const hasNeg = Math.min(...vals) < 0;
      out.innerHTML = `
        <p class="ch-title">${what}, dated by ${esc(colLabel(s.col))}</p>
        ${tailNote}
        <div class="ch-plot"></div>
        ${hasNeg ? "" : `<label class="ch-zero"><input type="checkbox" ${st.zero ? "checked" : ""}> Start y-axis at zero${st.zero ? "" : " <span>(off: the axis is fitted to the data, which makes changes look bigger)</span>"}</label>`}
        ${footer(res, { partial, grainWord })}`;
      const zb = out.querySelector(".ch-zero input");
      if (zb) zb.addEventListener("change", () => { st.zero = zb.checked; renderTime(out, res); });
      const tb = out.querySelector(".ch-tail");
      if (tb) tb.addEventListener("click", () => { st.showTail = true; renderTime(out, res); });
      drawLine(out.querySelector(".ch-plot"), pts, { zero: st.zero, partial, avg: res.m.avg });
      wireFooter(out, res, pts.map((p) => [periodLabel(p.k), p.v]), [s.grain === "y" ? "Year" : "Month", measureWord(s)]);
    }

    function niceTicks(lo, hi, n) {
      if (hi === lo) hi = lo + (Math.abs(lo) || 1);
      const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
      const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw);
      const ticks = [];
      for (let v = Math.floor(lo / step) * step; v <= Math.ceil(hi / step) * step + step / 2; v += step) ticks.push(+v.toFixed(10));
      return ticks;
    }

    function drawLine(host, pts, o) {
      const W = Math.max(280, Math.round(host.clientWidth) || 560), H = 220;
      const m = { l: 46, r: 12, t: 8, b: 24 };
      const iw = W - m.l - m.r, ih = H - m.t - m.b;
      const vals = pts.map((p) => p.v).filter((v) => v != null);
      let lo = Math.min(...vals), hi = Math.max(...vals);
      if (o.zero || lo < 0) lo = Math.min(0, lo);
      else { const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.05 || 1; lo -= pad; hi += pad; }
      const ticks = niceTicks(lo, hi, 4);
      const y0 = ticks[0], y1 = ticks[ticks.length - 1];
      const X = (i) => m.l + (pts.length === 1 ? iw / 2 : (i / (pts.length - 1)) * iw);
      const Y = (v) => m.t + ih - ((v - y0) / (y1 - y0 || 1)) * ih;

      const yearly = pts[0].k.length === 4;
      const xl = [];
      if (!yearly && pts.length <= 15) {
        pts.forEach((p, i) => { if (i % 2 === 0 || pts.length <= 7) xl.push([i, MONTHS[+p.k.slice(5, 7) - 1].replace(".", "") + (p.k.endsWith("-01") || i === 0 ? " " + p.k.slice(2, 4).replace(/^/, "’") : "")]); });
      } else {
        const years = yearly ? pts.length : pts.length / 12;
        const every = Math.max(1, Math.ceil(years / Math.max(2, Math.floor(iw / 64))));
        pts.forEach((p, i) => {
          const yr = +p.k.slice(0, 4);
          if ((yearly || p.k.endsWith("-01")) && yr % every === 0) xl.push([i, String(yr)]);
        });
      }

      const segs = [];
      let cur = [];
      pts.forEach((p, i) => { if (p.v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(i); });
      if (cur.length) segs.push(cur);
      let dashed = "";
      const n = pts.length;
      if (o.partial && n > 1 && pts[n - 1].v != null && pts[n - 2].v != null) {
        segs[segs.length - 1].pop();
        dashed = `M${X(n - 2).toFixed(1)},${Y(pts[n - 2].v).toFixed(1)}L${X(n - 1).toFixed(1)},${Y(pts[n - 1].v).toFixed(1)}`;
      }
      const solid = segs.map((sg) => sg.map((i, j) => (j ? "L" : "M") + X(i).toFixed(1) + "," + Y(pts[i].v).toFixed(1)).join("")).join("");
      const lone = segs.filter((sg) => sg.length === 1).map((sg) => sg[0]);
      if (o.partial && n > 1 && dashed) lone.push(n - 1);

      host.innerHTML = `
        <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Line chart; the numbers are in the table below">
          ${ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}" class="ch-grid${t === 0 ? " ch-base" : ""}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" class="ch-ylab">${compact(t)}</text>`).join("")}
          ${xl.map(([i, l]) => `<text x="${X(i)}" y="${H - 6}" class="ch-xlab">${l}</text>`).join("")}
          <path d="${solid}" fill="none" stroke="${st.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
          ${dashed ? `<path d="${dashed}" fill="none" stroke="${st.color}" stroke-width="2" stroke-dasharray="2 4" stroke-linecap="round"/>` : ""}
          ${lone.map((i) => `<circle cx="${X(i)}" cy="${Y(pts[i].v)}" r="3" fill="${st.color}"/>`).join("")}
          <line class="ch-cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
          <circle class="ch-dot" r="4.5" fill="${st.color}" stroke="#fff" stroke-width="2" visibility="hidden"/>
          <rect class="ch-hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
        </svg>
        <div class="ch-tip" hidden></div>`;
      const svg = host.querySelector("svg"), tip = host.querySelector(".ch-tip");
      const cross = svg.querySelector(".ch-cross"), dot = svg.querySelector(".ch-dot");
      const move = (ev) => {
        const r = svg.getBoundingClientRect();
        const x = ((ev.clientX - r.left) / r.width) * W;
        const i = Math.max(0, Math.min(n - 1, Math.round(((x - m.l) / iw) * (n - 1))));
        const p = pts[i];
        cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.setAttribute("visibility", "visible");
        if (p.v != null) { dot.setAttribute("cx", X(i)); dot.setAttribute("cy", Y(p.v)); dot.setAttribute("visibility", "visible"); }
        else dot.setAttribute("visibility", "hidden");
        tip.innerHTML = `<strong>${esc(periodLabel(p.k))}</strong>${p.v == null ? "No rows" : fmt(p.v)}${o.avg && p.n ? `<small>from ${fmt(p.n)} rows</small>` : ""}${o.partial && i === n - 1 ? "<small>Partial: the data stops before this period ends</small>" : ""}`;
        tip.hidden = false;
        tip.style.left = Math.min(Math.max((X(i) / W) * r.width, 70), r.width - 70) + "px";
      };
      const leave = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
      const hit = svg.querySelector(".ch-hit");
      hit.addEventListener("mousemove", move);
      hit.addEventListener("mouseleave", leave);
      hit.addEventListener("touchstart", (e) => move(e.touches[0]), { passive: true });
      hit.addEventListener("touchmove", (e) => move(e.touches[0]), { passive: true });
    }

    // ---------- By value ----------
    function renderCat(out, res) {
      const s = res.spec;
      const bars = res.bars.filter((b) => b.v != null);
      if (!bars.length) { out.innerHTML = `<p class="dr-muted">No values to group in ${esc(colLabel(s.col))}${s.span !== "all" ? " in this range" : ""}.</p>`; return; }
      const shown = res.m.avg ? null : bars.reduce((a, b) => a + b.v, 0);
      const rest = res.total != null && shown != null ? res.total - shown : null;
      const colMeta = st.info.cols.find((c) => c.fieldName === s.col);
      const distinct = colMeta && colMeta.card && s.span === "all" ? colMeta.card : null;
      const mcol = esc(colLabel(s.measure.slice(4)));
      const what = s.measure === "count" ? `Rows by ${esc(colLabel(s.col))}`
        : res.m.avg ? `Average ${mcol} per row, by ${esc(colLabel(s.col))}` : `Total ${mcol} by ${esc(colLabel(s.col))}`;
      const rows = bars.map((b) => ({ label: b.k == null ? "(blank)" : b.k, v: b.v, c: b.c, blank: b.k == null }));
      if (rest != null && rest > 0 && bars.length >= TOP_N) rows.push({ label: `All other values${distinct ? ` (${fmt(Math.max(0, distinct - bars.length))} of them)` : ""}`, v: rest, other: true });
      const max = Math.max(...rows.map((r) => r.v), 0);
      out.innerHTML = `
        <p class="ch-title">${what}</p>
        <div class="ch-bars">${rows.map((r, i) => `
          <div class="ch-bar${r.other ? " other" : ""}${r.blank ? " blank" : ""}" data-i="${i}" tabindex="0">
            <span class="ch-bl" title="${esc(r.label)}">${esc(r.label)}</span>
            <span class="ch-bt"><span class="ch-bf" style="width:${max > 0 && r.v > 0 ? Math.max(0.6, (r.v / max) * 100) : 0}%;${r.other ? "" : `background:${st.color}`}"></span></span>
            <span class="ch-bv">${compact(r.v)}</span>
          </div>`).join("")}
        </div>
        ${rest != null && res.total && rest / res.total > 0.5 ? `<p class="dr-muted">Values in this column rarely repeat: the ${bars.length} shown cover only ${Math.round(100 * shown / res.total)}% of rows. Try grouping by another column.</p>` : ""}
        <div class="ch-tip" hidden></div>
        ${footer(res, {})}`;
      const tip = out.querySelector(".ch-tip");
      const show = (el) => {
        const r = rows[+el.dataset.i];
        const share = res.total && !res.m.avg ? ` · ${(100 * r.v / res.total).toFixed(1)}% of the total` : "";
        tip.innerHTML = `<strong>${esc(r.label)}</strong>${fmt(r.v)}${share}${res.m.avg && r.c ? `<small>from ${fmt(r.c)} rows with a value</small>` : ""}`;
        tip.hidden = false;
        const br = el.getBoundingClientRect(), hr = out.getBoundingClientRect();
        tip.style.left = Math.min(br.left - hr.left + br.width * 0.6, hr.width - 90) + "px";
        tip.style.top = (br.top - hr.top - 6) + "px";
      };
      out.querySelectorAll(".ch-bar").forEach((el) => {
        el.addEventListener("mouseenter", () => show(el));
        el.addEventListener("focus", () => show(el));
        el.addEventListener("mouseleave", () => { tip.hidden = true; });
        el.addEventListener("blur", () => { tip.hidden = true; });
      });
      wireFooter(out, res, rows.map((r) => [r.label, r.v]), [colLabel(s.col), measureWord(s)]);
    }

    // ---------- Notes, query, table, CSV ----------
    function footer(res, o) {
      const s = res.spec, notes = [];
      if (s.span !== "all" && res.from) {
        notes.push(`Only rows dated ${esc(periodLabel(res.from.slice(0, 7)))} or later by ${esc(colLabel(s.mode === "time" ? s.col : s.date))}${res.mx ? `; the latest date in the data is ${esc(longDay(res.mx))}` : ""}.${st.big ? " This table is large, so the chart starts with a recent window. Pick “All dates” for the full history (slower)." : ""}`);
      }
      if (res.kind === "time") {
        if (res.coverage) notes.push(`<strong>Only ${fmt(res.coverage.plotted)} of the table's ${fmt(res.coverage.rows)} rows (${(100 * res.coverage.plotted / res.coverage.rows).toFixed(res.coverage.plotted / res.coverage.rows < 0.1 ? 1 : 0)}%) have a usable date in ${esc(colLabel(s.col))}.</strong> The rest are blank, before 1900 or more than 10 years in the future, and are left out.`);
        else notes.push("Rows with no date, a date before 1900 or a date more than 10 years in the future are left out.");
        if (o.partial) notes.push(`The dashed last ${o.grainWord} is incomplete: the latest date in the data is ${esc(longDay(res.mx))}.`);
      }
      if (res.kind === "cat" && res.bars.length >= TOP_N) {
        const left = res.total != null && !res.m.avg ? res.total - res.bars.reduce((x, b) => x + (b.v || 0), 0) : 0;
        notes.push(`Showing the ${TOP_N} ${res.m.avg ? "values with the most rows" : "largest values"}${left > 0 ? "; everything else is summed in the gray bar" : ""}.`);
      }
      if (s.measure === "count") notes.push("This counts rows in the table. Whether a row is an event (a complaint, a crash) or an entry in a list (a licensed vehicle, a building) depends on the dataset, so read the description before treating this as a trend.");
      else notes.push("Blank values are skipped. Agencies sometimes use 0 or 9999 as placeholders, so check the sample rows.");
      return `<div class="ch-notes">${notes.map((t) => `<p>${t}</p>`).join("")}</div>
        <div class="ch-links">
          <a href="${esc(res.url)}" target="_blank" rel="noopener">See the query</a>
          <button type="button" class="link-btn ch-csv">Download these numbers (CSV)</button>
          <span class="dr-muted">Counted live by the City's API${res.secs >= 1 ? ` in ${res.secs < 10 ? res.secs.toFixed(1) : Math.round(res.secs)} seconds` : ""}.</span>
        </div>
        <details class="ch-table"><summary>Show as a table</summary><div class="ch-table-body"></div></details>`;
    }
    function wireFooter(out, res, rows, head) {
      const csv = [head].concat(rows).map((r) => r.map((v) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(",")).join("\n");
      out.querySelector(".ch-csv").addEventListener("click", () => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
        a.download = `${d.i}-${res.spec.mode === "time" ? "by-" + (res.spec.grain === "y" ? "year" : "month") : "by-value"}-${res.spec.col}.csv`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
      const det = out.querySelector(".ch-table");
      det.addEventListener("toggle", () => {
        if (!det.open) return;
        det.querySelector(".ch-table-body").innerHTML = `<div class="dr-table-wrap ch-tw"><table class="dr-table"><thead><tr><th>${esc(head[0])}</th><th class="num">${esc(head[1])}</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r[0])}</td><td class="num">${fmt(r[1])}</td></tr>`).join("")}</tbody></table></div>`;
      });
    }

    return { dispose() { ctl.abort(); clearInterval(st.ticker); st.runId = -1; } };
  }

  window.NYC_CHART = { mount };
})();
