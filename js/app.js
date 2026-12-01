(() => {
  const els = {
    q: document.getElementById("q"),
    sort: document.getElementById("sort"),
    clear: document.getElementById("clear"),
    surprise: document.getElementById("surprise"),
    stats: document.getElementById("stats"),
    catMap: document.getElementById("cat-map"),
    results: document.getElementById("results"),
    empty: document.getElementById("empty"),
    activeChips: document.getElementById("active-chips"),
    typePills: document.getElementById("type-pills"),
    freshPills: document.getElementById("freshness-pills"),
    agencyList: document.getElementById("agency-list"),
    agencySearch: document.getElementById("agency-search"),
    agencyToggle: document.getElementById("agency-toggle"),
    agencyCount: document.getElementById("agency-count"),
    tagCloud: document.getElementById("tag-cloud"),
    picksOnly: document.getElementById("picks-only"),
    favsOnly: document.getElementById("favs-only"),
    favCount: document.getElementById("fav-count"),
    freshNew: document.getElementById("fresh-new"),
    freshUpdated: document.getElementById("fresh-updated"),
  };

  const state = {
    catalog: null,
    fuse: null,
    picksById: new Map(),
    activeCat: null,
    activeAgencies: new Set(),
    activeType: null,
    activeTags: new Set(),
    excludedTags: new Set(),
    picksOnly: false,
    favs: new Set(),
    favsOnly: false,
    query: "",
    parsed: { fuseQuery: "", filters: null, freshness: null },
    sort: "relevance",
    fresh: "all",
    fetchedAt: null,
    showAllAgencies: false,
    showAllTypes: false,
    agencyFilter: "",
    twinOf: new Map(),      // hidden twin id -> primary id (dataset/map pairs with the same name)
    twinsFor: new Map(),    // primary id -> [twin records]
    changelog: null,
    overdueCount: 0,
  };

  const SIZE_RULES = [
    { min: 500, klass: "size-xl" },
    { min: 200, klass: "size-l" },
  ];
  const AGENCY_INITIAL = 12;
  const TYPE_INITIAL = 4;
  const RENDER_CAP = 200;
  const FAVS_KEY = "nyc-ode-favorites-v1";

  // ---------- Helpers ----------
  function escapeHTML(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[m]));
  }
  const escapeAttr = escapeHTML;

  function fmtNum(n) {
    if (n == null) return "0";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return String(n);
  }

  function freshnessClass(updatedISO) {
    if (!updatedISO) return { klass: "stale", label: "No date" };
    const t = Date.parse(updatedISO);
    if (Number.isNaN(t)) return { klass: "stale", label: "No date" };
    const days = (Date.now() - t) / 86400000;
    if (days <= 30) return { klass: "fresh", label: "Updated " + Math.max(1, Math.round(days)) + "d ago" };
    if (days <= 365) return { klass: "recent", label: "Updated " + Math.round(days / 30) + " mo ago" };
    const yrs = Math.floor(days / 365);
    return { klass: "stale", label: "Updated " + yrs + "y+ ago" };
  }

  function relativeDate(iso) {
    if (!iso) return "";
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return "";
    const days = Math.max(0, Math.round((Date.now() - t) / 86400000));
    if (days < 1) return "today";
    if (days < 2) return "yesterday";
    if (days < 14) return days + " days ago";
    if (days < 60) return Math.round(days / 7) + " weeks ago";
    if (days < 365) return Math.round(days / 30) + " months ago";
    return Math.round(days / 365) + " years ago";
  }

  // Agency-declared update cadence -> expected interval in days.
  const FREQ_DAYS = {
    "daily": 1, "weekly": 7, "every 2 weeks": 14, "biweekly": 14, "monthly": 30,
    "every 4 months": 122, "quarterly": 91, "every 6 months": 182, "annually": 365, "every 2 years": 730,
  };
  function expectedDays(freq) { return FREQ_DAYS[(freq || "").trim().toLowerCase()] || null; }
  // Overdue = well past the promised cadence. Grace: 3x + 2 days for daily/weekly
  // feeds (weekends, holidays), 1.5x + 7 days for slower ones. So a "daily"
  // dataset is overdue after 5 quiet days; "monthly" after 52; "annually" after ~18 months.
  function overdueInfo(d) {
    const n = expectedDays(d.f);
    if (!n || !d.u) return null;
    const days = (Date.now() - Date.parse(d.u)) / 86400000;
    if (Number.isNaN(days)) return null;
    const limit = n <= 7 ? n * 3 + 2 : n * 1.5 + 7;
    return days > limit ? { expected: n, days: Math.round(days), freq: d.f } : null;
  }

  function passesFreshness(d) {
    const f = state.parsed.freshness || state.fresh;
    if (f === "all" || !f) return true;
    if (f === "overdue") return !!overdueInfo(d);
    if (!d.u) return f === "stale";
    const days = (Date.now() - Date.parse(d.u)) / 86400000;
    if (f === "30") return days <= 30;
    if (f === "365") return days <= 365;
    if (f === "stale") return days > 365;
    return true;
  }

  // ---------- Dataset/map twins ----------
  // The portal often lists the same data twice: once as a table, once as a
  // map (or "filter"/"href" view) with the same name. Collapse the pair into
  // one card and mention the other view.
  function twinKey(name) {
    return (name || "").toLowerCase().replace(/\s*\((map|table|data|dataset|filtered( view)?|chart)\)\s*$/, "").replace(/\s+/g, " ").trim();
  }
  const TYPE_RANK = { dataset: 0, filter: 1, map: 2, chart: 3, story: 4, file: 5, href: 6 };
  function buildTwins() {
    const groups = new Map();
    for (const d of state.catalog.datasets) {
      const k = twinKey(d.n);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(d);
    }
    for (const [, arr] of groups) {
      if (arr.length < 2 || arr.length > 4) continue;
      const types = new Set(arr.map((d) => d.t));
      if (types.size < 2) continue; // two plain datasets with the same name are not twins
      arr.sort((a, b) => (TYPE_RANK[a.t] ?? 9) - (TYPE_RANK[b.t] ?? 9) || (b.v || 0) - (a.v || 0));
      const primary = arr[0];
      state.twinsFor.set(primary.i, arr.slice(1));
      for (const t of arr.slice(1)) state.twinOf.set(t.i, primary.i);
    }
  }

  // Agency display: show plain name, suppress trailing acronym in parens.
  function plainAgencyName(name) {
    if (!name) return "";
    return name.replace(/\s*\([A-Z][A-Z0-9 &/\-]*\)\s*$/, "").trim();
  }
  function agencyAcronym(name) {
    const m = (name || "").match(/\(([A-Z][A-Z0-9 &/\-]*)\)\s*$/);
    return m ? m[1] : "";
  }

  function median(arr) {
    if (!arr || !arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  // ---------- Favorites (localStorage) ----------
  function loadFavs() {
    try {
      const raw = localStorage.getItem(FAVS_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch (_) { return new Set(); }
  }
  function saveFavs(set) { try { localStorage.setItem(FAVS_KEY, JSON.stringify([...set])); } catch (_) {} }

  function updateFavCount() {
    if (els.favCount) els.favCount.textContent = state.favs.size;
    renderMyFavorites();
  }

  function renderMyFavorites() {
    const sec = document.getElementById("my-favorites");
    const track = document.getElementById("favs-track");
    const headCount = document.getElementById("favs-head-count");
    const clearBtn = document.getElementById("favs-clear");
    if (!sec || !track) return;
    if (!state.favs.size || !state.catalog) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    if (headCount) headCount.textContent = `(${state.favs.size})`;
    if (clearBtn) clearBtn.hidden = false;
    const favList = state.catalog.datasets
      .filter((d) => state.favs.has(d.i))
      .sort((a, b) => (b.u || "").localeCompare(a.u || ""));
    track.innerHTML = favList.map((d) => {
      const cat = d.c || "Uncategorized";
      const url = `https://data.cityofnewyork.us/d/${encodeURIComponent(d.i)}`;
      const updated = relativeDate(d.u) || "no date";
      const agency = plainAgencyName(d.a) || "NYC agency";
      return `<div class="fav-tile" data-cat="${escapeAttr(cat)}">
        <button type="button" class="fav-btn on" data-fav="${escapeAttr(d.i)}" title="Remove from favorites" aria-label="Remove ${escapeAttr(d.n)} from favorites">♥</button>
        <a class="fav-name" href="${url}" target="_blank" rel="noopener">${escapeHTML(d.n)}</a>
        <span class="fav-meta">${escapeHTML(agency)}</span>
        <span class="fav-meta"><span class="cat-dot"></span>${escapeHTML(cat)} · updated ${escapeHTML(updated)}</span>
      </div>`;
    }).join("");
    track.querySelectorAll(".fav-btn").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleFav(b.dataset.fav);
        const main = els.results.querySelector(`.fav-btn[data-fav="${CSS.escape(b.dataset.fav)}"]`);
        if (main) {
          main.classList.remove("on");
          main.textContent = "♡";
          main.setAttribute("aria-label", `Add ${main.dataset.fav} to favorites`);
        }
      });
    });
  }
  function toggleFav(id) {
    if (state.favs.has(id)) state.favs.delete(id); else state.favs.add(id);
    saveFavs(state.favs);
    updateFavCount();
  }

  function tileSize(count) {
    for (const r of SIZE_RULES) if (count >= r.min) return r.klass;
    return "";
  }

  // ---------- Category map ----------
  function renderCatMap() {
    // Sort: count desc, but always push "Uncategorized" to the end
    const cats = state.catalog.categories.slice().sort((a, b) => {
      if (a.name === "Uncategorized") return 1;
      if (b.name === "Uncategorized") return -1;
      return b.count - a.count;
    });
    els.catMap.innerHTML = cats.map((c) => {
      const sz = tileSize(c.count);
      const active = state.activeCat === c.name ? " active" : "";
      const desc = (window.NYC_CAT_DESC && window.NYC_CAT_DESC[c.name]) || "";
      return `<button class="cat-tile ${sz}${active}" data-cat="${escapeAttr(c.name)}" aria-pressed="${state.activeCat === c.name}" title="${escapeAttr(desc)}">
        <h3>${escapeHTML(c.name)}</h3>
        <div class="count">${c.count.toLocaleString()}<small>datasets</small></div>
        ${desc ? `<p class="cat-desc">${escapeHTML(desc)}</p>` : ""}
      </button>`;
    }).join("");
    els.catMap.querySelectorAll(".cat-tile").forEach((b) => {
      b.addEventListener("click", () => {
        const c = b.dataset.cat;
        state.activeCat = state.activeCat === c ? null : c;
        renderCatMap();
        render();
        syncURL();
      });
    });
  }

  // ---------- Sidebar: freshness pills ----------
  function renderFreshPills() {
    if (!els.freshPills) return;
    els.freshPills.querySelectorAll(".pill-btn").forEach((b) => {
      b.classList.toggle("on", b.dataset.fresh === state.fresh);
      b.setAttribute("aria-pressed", b.dataset.fresh === state.fresh);
      if (b.dataset.fresh === "overdue") {
        const n = b.querySelector("small");
        if (n) n.textContent = state.overdueCount;
      }
    });
  }
  function bindFreshPills() {
    if (!els.freshPills) return;
    els.freshPills.querySelectorAll(".pill-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.fresh = b.dataset.fresh;
        renderFreshPills();
        render();
        syncURL();
      });
    });
  }

  // ---------- Sidebar: view-type pills (top 4 + "more" toggle) ----------
  function renderTypePills() {
    const types = (state.catalog.types || []).filter((t) => t.name);
    const limit = state.showAllTypes ? types.length : Math.min(TYPE_INITIAL, types.length);
    const visible = types.slice(0, limit);
    const all = `<button type="button" class="pill-btn ${state.activeType === null ? "on" : ""}" data-type="" aria-pressed="${state.activeType === null}">All</button>`;
    const rest = visible.map((t) => {
      const on = state.activeType === t.name;
      return `<button type="button" class="pill-btn ${on ? 'on' : ''}" data-type="${escapeAttr(t.name)}" aria-pressed="${on}">${escapeHTML(t.name)} <small>${t.count}</small></button>`;
    }).join("");
    const moreBtn = types.length > TYPE_INITIAL
      ? `<button type="button" class="pill-btn muted-toggle" id="type-more">${state.showAllTypes ? "Show fewer" : `+${types.length - TYPE_INITIAL} more`}</button>`
      : "";
    els.typePills.innerHTML = all + rest + moreBtn;
    els.typePills.querySelectorAll(".pill-btn").forEach((b) => {
      if (b.id === "type-more") {
        b.addEventListener("click", () => { state.showAllTypes = !state.showAllTypes; renderTypePills(); });
        return;
      }
      b.addEventListener("click", () => {
        const v = b.dataset.type || null;
        state.activeType = state.activeType === v ? null : v;
        renderTypePills();
        render();
        syncURL();
      });
    });
  }

  // ---------- Sidebar: agencies (plain names) ----------
  function renderAgencyList() {
    const all = (state.catalog.agencies || []).slice().sort((a, b) => (a.key === "other") - (b.key === "other"));
    const filter = state.agencyFilter.toLowerCase();
    const filtered = filter ? all.filter((a) => a.name.toLowerCase().includes(filter)) : all;
    const limit = state.showAllAgencies ? filtered.length : Math.min(AGENCY_INITIAL, filtered.length);
    const list = filtered.slice(0, limit);
    els.agencyList.innerHTML = list.map((a) => {
      const checked = state.activeAgencies.has(a.name) ? "checked" : "";
      const plain = plainAgencyName(a.name);
      const acro = agencyAcronym(a.name);
      const acroHTML = acro ? ` <small class="acro">${escapeHTML(acro)}</small>` : "";
      return `<label class="checkbox"><input type="checkbox" data-agency="${escapeAttr(a.name)}" ${checked}> <span>${escapeHTML(plain)}${acroHTML}</span> <small>${a.count}</small></label>`;
    }).join("");
    els.agencyList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener("change", () => {
        const a = cb.dataset.agency;
        if (cb.checked) state.activeAgencies.add(a); else state.activeAgencies.delete(a);
        render();
        syncURL();
      });
    });
    els.agencyToggle.textContent = state.showAllAgencies
      ? "Show top agencies only"
      : `Show all agencies (${filtered.length})`;
    els.agencyCount.textContent = `(${all.length})`;
  }

  function renderTagCloud() {
    const counts = {};
    for (const d of state.catalog.datasets) {
      for (const t of d.g || []) {
        if (!t) continue;
        counts[t] = (counts[t] || 0) + 1;
      }
    }
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 24);
    els.tagCloud.innerHTML = top.map(([t, n]) => {
      const on = state.activeTags.has(t) ? "on" : "";
      return `<button type="button" class="tag-chip ${on}" data-tag="${escapeAttr(t)}" aria-pressed="${state.activeTags.has(t)}">${escapeHTML(t)} <small>${n}</small></button>`;
    }).join("");
    els.tagCloud.querySelectorAll(".tag-chip").forEach((b) => {
      b.addEventListener("click", () => {
        const t = b.dataset.tag;
        if (state.activeTags.has(t)) state.activeTags.delete(t);
        else state.activeTags.add(t);
        renderTagCloud();
        render();
        syncURL();
      });
    });
  }

  // ---------- Weekly stats (richer) ----------
  function sparklineSVG(trend) {
    if (!trend || trend.length < 2) return "";
    const W = 200, H = 36, pad = 2;
    const max = Math.max(...trend);
    const min = Math.min(...trend);
    const range = Math.max(1, max - min);
    const step = (W - pad * 2) / (trend.length - 1);
    const pts = trend.map((v, i) => {
      const x = pad + i * step;
      const y = H - pad - ((v - min) / range) * (H - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const last = pts[pts.length - 1].split(",");
    const path = `M${pts.join(" L")}`;
    const area = `M${pts[0]} L${pts.join(" L")} L${(pad + (trend.length - 1) * step).toFixed(1)},${H - pad} L${pad},${H - pad} Z`;
    // Median reference line (across the prior 11 weeks; excludes current)
    const refSrc = trend.slice(0, -1);
    const med = median(refSrc);
    const medY = H - pad - ((med - min) / range) * (H - pad * 2);
    const medLine = `<line x1="${pad}" x2="${W - pad}" y1="${medY.toFixed(1)}" y2="${medY.toFixed(1)}" class="spark-median"/>`;
    return `<svg class="sparkline" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      ${medLine}
      <path d="${area}" class="spark-area"/>
      <path d="${path}" class="spark-line"/>
      <circle cx="${last[0]}" cy="${last[1]}" r="2.5" class="spark-dot"/>
    </svg>`;
  }

  function deltaHTML(pct) {
    if (pct == null) return "";
    const dir = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
    const arrow = pct > 0 ? "↑" : pct < 0 ? "↓" : "→";
    const sign = pct > 0 ? "+" : "";
    return `<span class="weekly-delta ${dir}">${arrow} ${sign}${pct}% vs prior week</span>`;
  }

  function interpretation(trend) {
    if (!trend || trend.length < 4) return "";
    const cur = trend[trend.length - 1];
    const prev = trend.slice(0, -1);
    const med = median(prev);
    if (med <= 0) return "";
    const ratio = cur / med;
    if (ratio >= 1.25) return "Higher than typical";
    if (ratio >= 1.10) return "A bit above typical";
    if (ratio <= 0.75) return "Lower than typical";
    if (ratio <= 0.90) return "A bit below typical";
    return "Right around typical";
  }

  function categoryCount(cat) {
    if (!cat || !state.catalog) return 0;
    return state.catalog.datasets.filter((d) => d.c === cat).length;
  }

  function renderWeeklyStats(stats) {
    if (!stats || !stats.stats || !stats.stats.length) return;
    const wrap = document.getElementById("weekly-stats");
    const grid = document.getElementById("weekly-grid");
    const sub = document.getElementById("weekly-sub");
    wrap.hidden = false;
    const computed = (stats.computed_at || "").slice(0, 10);
    const weeks = stats.trend_weeks || 12;
    const stalledN = stats.stats.filter((s) => s.stalled).length;
    sub.innerHTML = `Pulled live from City datasets, counting the latest seven complete days each feed has. Dashed line is the ${weeks - 1}-week median; the dot is this week. Click a card to filter results to that category.` +
      (stalledN ? ` <strong>${stalledN} feed${stalledN > 1 ? "s have" : " has"} stopped updating</strong> — flagged rather than shown as zero.` : "");
    grid.innerHTML = stats.stats.map((s) => {
      const cat = s.category || "";
      const link = s.dataset_id ? `https://data.cityofnewyork.us/d/${encodeURIComponent(s.dataset_id)}` : null;
      const name = escapeHTML(s.dataset_name || "");
      const spark = sparklineSVG(s.trend);
      const delta = s.stalled ? "" : deltaHTML(s.delta_pct);
      const interp = s.stalled ? "" : interpretation(s.trend);
      const interpLine = interp ? `<span class="weekly-interp">${escapeHTML(interp)}</span>` : "";
      const catLine = cat ? `<span class="cat-dot"></span><span>${escapeHTML(cat)}</span>` : "<span>NYC catalog overall</span>";
      const catCount = cat ? categoryCount(cat) : (state.catalog ? state.catalog.datasets.length : 0);
      const cta = cat
        ? `<span>→ Browse all ${catCount.toLocaleString()} ${escapeHTML(cat)} datasets</span>`
        : `<span>→ Browse all datasets</span>`;
      const sourceLink = link
        ? `<a class="source-link" href="${link}" target="_blank" rel="noopener" title="Open ${name} on data.cityofnewyork.us">${name} ↗</a>`
        : `<span class="source-link">${name}</span>`;
      const inner = `
        <span class="weekly-headline">${escapeHTML(s.headline)}</span>
        <span class="weekly-label">${escapeHTML(s.label)}</span>
        ${interpLine}
        ${delta}
        ${spark}
        <span class="weekly-sub2">${escapeHTML(s.sub || "")}</span>
        <span class="weekly-sub2" style="font-size:11px;color:var(--ink-mute);">${catLine}</span>
        <div class="weekly-cta">
          ${cta}
          ${sourceLink}
        </div>`;
      return `<button type="button" class="weekly-card${s.stalled ? " stalled" : ""}" data-cat="${escapeAttr(cat)}" data-stat="${escapeAttr(s.key)}" aria-label="Filter results to ${escapeAttr(cat || 'all datasets')}, sorted by most recently updated">${inner}</button>`;
    }).join("");
    grid.querySelectorAll(".weekly-card").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        if (e.target.closest(".source-link")) return;
        const cat = btn.dataset.cat || null;
        state.activeCat = cat || null;
        state.sort = "updated";
        els.sort.value = "updated";
        renderCatMap();
        render();
        syncURL();
        const results = document.getElementById("results");
        if (results) results.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  }

  // ---------- In the news (curated headline → dataset matches) ----------
  function renderNewsMatch(news) {
    const sec = document.getElementById("news-match");
    const list = document.getElementById("news-list");
    const meta = document.getElementById("news-meta");
    if (!sec || !list) return;
    if (!news || !Array.isArray(news.matches) || news.matches.length === 0) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const computed = (news.computed_at || "").slice(0, 10);
    if (meta) meta.textContent = computed ? `(refreshed ${computed})` : "";
    list.innerHTML = news.matches.map((m) => {
      const cat = m.dataset_category || "Uncategorized";
      const headlineLink = m.link
        ? `<a class="news-headline" href="${escapeAttr(m.link)}" target="_blank" rel="noopener">${escapeHTML(m.headline)} ↗</a>`
        : `<span class="news-headline">${escapeHTML(m.headline)}</span>`;
      const source = m.source ? `<span class="news-source">${escapeHTML(m.source)}</span>` : "";
      return `<div class="news-item" data-cat="${escapeAttr(cat)}">
        ${headlineLink}
        ${source}
        <span class="news-arrow">→ Backed by</span>
        <a class="news-dataset" href="${escapeAttr(m.dataset_url)}" target="_blank" rel="noopener"><span class="cat-dot"></span>${escapeHTML(m.dataset_name)}</a>
        <span class="news-meta-line">${escapeHTML(m.dataset_agency || "")}${m.topic ? ` · topic: ${escapeHTML(m.topic)}` : ""}</span>
      </div>`;
    }).join("");
  }

  // ---------- What people ask the City to publish (help desk log) ----------
  function renderHelpdesk(hd) {
    const sec = document.getElementById("helpdesk");
    const list = document.getElementById("hd-list");
    const figs = document.getElementById("hd-figs");
    if (!sec || !list || !hd || !hd.stats) return;
    const s = hd.stats;
    sec.hidden = false;
    const meta = document.getElementById("hd-meta");
    if (meta) meta.textContent = `(${s.total.toLocaleString()} since ${(s.first_request || "").slice(0, 4)})`;
    const years = s.median_wait_days ? (s.median_wait_days / 365).toFixed(1) : null;
    figs.innerHTML = `
      <div class="hd-fig"><b>${s.pending_past_due.toLocaleString()}</b><span>requests past the City's own ${s.response_window_days}-day deadline, still unanswered</span></div>
      <div class="hd-fig"><b>${years ? years + " yrs" : "—"}</b><span>median wait on those, counting from the day they were filed</span></div>`;
    list.innerHTML = hd.requests.slice(0, 5).map((r) => {
      const links = (r.datasets || []).slice(0, 2).map((id) =>
        `<a class="hd-ds" href="#d=${escapeAttr(id)}">${escapeHTML(id)}</a>`).join(" ");
      return `<div class="hd-item${r.pending ? " pending" : ""}">
        <span class="hd-when">${escapeHTML((r.submitted || "").slice(0, 10))}</span>
        <span class="hd-status">${escapeHTML(r.status || "")}</span>
        <p class="hd-text">${escapeHTML(r.request.slice(0, 180))}${r.request.length > 180 ? "…" : ""}</p>
        <span class="hd-agency">${escapeHTML(r.agency)}</span>${links ? " " + links : ""}
      </div>`;
    }).join("");
  }

  // ---------- Fresh strip (vertical in right rail) ----------
  function renderFreshStrip() {
    const fresh = state.catalog.fresh || { new_this_month: [], updated_this_week: [] };
    const labelEl = document.getElementById("fresh-new-label");
    if (labelEl && fresh.new_label) labelEl.textContent = fresh.new_label;
    const renderTile = (it, isNew) => {
      const date = relativeDate(isNew ? (it.x || it.u) : it.u);
      const cat = it.c || "Uncategorized";
      const agency = plainAgencyName(it.a);
      return `<a class="fresh-tile" data-cat="${escapeAttr(cat)}" href="https://data.cityofnewyork.us/d/${encodeURIComponent(it.i)}" target="_blank" rel="noopener">
        ${isNew ? '<span class="badge-new">NEW</span>' : ""}
        <span class="fresh-name">${escapeHTML(it.n)}</span>
        <span class="fresh-meta">${escapeHTML(agency)} · ${escapeHTML(date)}</span>
        <span class="fresh-meta"><span class="cat-dot"></span>${escapeHTML(cat)}</span>
      </a>`;
    };
    els.freshNew.innerHTML = (fresh.new_this_month || []).slice(0, 6).map((it) => renderTile(it, true)).join("") || "<em style='font-size:12px;color:var(--ink-mute);'>No brand-new datasets in the last 30 days.</em>";
    els.freshUpdated.innerHTML = (fresh.updated_this_week || []).slice(0, 6).map((it) => renderTile(it, false)).join("") || "<em style='font-size:12px;color:var(--ink-mute);'>Nothing updated in the last 7 days.</em>";
  }


  // ---------- What changed (catalog changelog) ----------
  const KIND_LABEL = {
    added: "New", removed: "Removed", renamed: "Renamed",
    description_changed: "Description changed", agency_changed: "Agency changed", columns_changed: "Columns changed",
  };
  function changeSummary(e) {
    if (e.kind === "renamed") return `was "${e.before}"`;
    if (e.kind === "agency_changed") return `${plainAgencyName(e.before)} → ${plainAgencyName(e.after)}`;
    if (e.kind === "columns_changed") {
      const bits = [];
      if (e.columns_added && e.columns_added.length) bits.push(`+${e.columns_added.length} column${e.columns_added.length > 1 ? "s" : ""}: ${e.columns_added.slice(0, 3).join(", ")}${e.columns_added.length > 3 ? "…" : ""}`);
      if (e.columns_removed && e.columns_removed.length) bits.push(`−${e.columns_removed.length}: ${e.columns_removed.slice(0, 3).join(", ")}${e.columns_removed.length > 3 ? "…" : ""}`);
      return bits.join(" · ");
    }
    if (e.kind === "description_changed") {
      const grew = (e.after_len || 0) - (e.before_len || 0);
      if (e.after && /NOTE|no longer|removed|discontinued|not updating|deprecated|retired|temporarily/i.test(e.after)) return "new notice in the description";
      if (grew > 40) return `description grew by ${grew} characters`;
      if (grew < -40) return `description shortened by ${-grew} characters`;
      return "description edited";
    }
    if (e.kind === "removed") return `no longer listed${e.verified_gone ? " (portal returns 404)" : ""}`;
    if (e.kind === "added") return e.summary || "";
    return "";
  }
  function fmtDay(iso) {
    const t = Date.parse(iso + "T12:00:00Z");
    if (Number.isNaN(t)) return iso;
    const days = Math.round((Date.now() - t) / 86400000);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  }
  function renderChangelog() {
    const sec = document.getElementById("changes");
    const list = document.getElementById("changes-list");
    const meta = document.getElementById("changes-meta");
    if (!sec || !list) return;
    const log = state.changelog;
    if (!log || !Array.isArray(log.events) || !log.events.length) { sec.hidden = true; return; }
    sec.hidden = false;
    const cutoff = Date.now() - 30 * 86400000;
    let recent = log.events.filter((e) => Date.parse(e.date + "T00:00:00Z") >= cutoff);
    if (recent.length < 4) recent = log.events.slice(0, 8);
    // Rank: removals and new datasets first, then notices in descriptions, then the rest; newest first within rank
    const rank = { removed: 0, added: 1, columns_changed: 2, renamed: 3, agency_changed: 4, description_changed: 5 };
    recent = recent.slice().sort((a, b) => b.date.localeCompare(a.date) || (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9)).slice(0, 10);
    const total30 = log.events.filter((e) => Date.parse(e.date + "T00:00:00Z") >= cutoff).length;
    if (meta) meta.textContent = `(${total30} in the last 30 days)`;
    list.innerHTML = recent.map((e) => {
      const cat = e.category || "Uncategorized";
      const detail = changeSummary(e);
      return `<div class="change-item kind-${escapeAttr(e.kind)}" data-cat="${escapeAttr(cat)}">
        <span class="change-kind">${escapeHTML(KIND_LABEL[e.kind] || e.kind)}</span>
        <span class="change-date">${escapeHTML(fmtDay(e.date))}</span>
        <button type="button" class="change-name link-btn" data-preview="${escapeAttr(e.id)}">${escapeHTML(e.name)}</button>
        ${detail ? `<span class="change-detail">${escapeHTML(detail)}</span>` : ""}
        <span class="change-meta"><span class="cat-dot"></span>${escapeHTML(plainAgencyName(e.agency) || cat)}</span>
      </div>`;
    }).join("");
    list.querySelectorAll("[data-preview]").forEach((b) => b.addEventListener("click", () => openDrawer(b.dataset.preview)));
  }

  // ---------- Preview drawer ----------
  const drawer = {
    el: null, body: null, title: null, backdrop: null, lastFocus: null, reqToken: 0,
  };
  function bindDrawer() {
    drawer.el = document.getElementById("drawer");
    drawer.body = document.getElementById("drawer-body");
    drawer.title = document.getElementById("drawer-title");
    drawer.backdrop = document.getElementById("drawer-backdrop");
    if (!drawer.el) return;
    document.getElementById("drawer-close").addEventListener("click", closeDrawer);
    drawer.backdrop.addEventListener("click", closeDrawer);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !drawer.el.hidden) closeDrawer(); });
  }
  function closeDrawer() {
    if (!drawer.el || drawer.el.hidden) return;
    if (drawer.chart) { drawer.chart.dispose(); drawer.chart = null; }
    state.chartSpec = null;
    drawer.el.hidden = true; drawer.backdrop.hidden = true;
    document.body.classList.remove("drawer-open");
    state.openId = null; syncURL();
    if (drawer.lastFocus && drawer.lastFocus.focus) drawer.lastFocus.focus();
  }
  function similarDatasets(d, n = 5) {
    const tags = new Set((d.g || []).map((t) => t.toLowerCase()));
    const scored = [];
    for (const o of state.catalog.datasets) {
      if (o.i === d.i || state.twinOf.get(o.i) === d.i || state.twinOf.get(d.i) === o.i) continue;
      let sc = 0;
      for (const t of o.g || []) if (tags.has(t.toLowerCase())) sc += 2;
      if (o.a === d.a && d.ak !== "other") sc += 1;
      if (o.c === d.c) sc += 0.5;
      const on = twinKey(o.n), dn = twinKey(d.n);
      if (on && dn && (on.includes(dn.split(" ")[0]) || dn.includes(on.split(" ")[0])) && dn.split(" ")[0].length > 4) sc += 1;
      if (sc >= 2.5) scored.push([sc, o]);
    }
    scored.sort((a, b) => b[0] - a[0] || (b[1].v || 0) - (a[1].v || 0));
    return scored.slice(0, n).map((x) => x[1]);
  }
  function copyText(text, btn) {
    const done = () => { const o = btn.textContent; btn.textContent = "Copied"; setTimeout(() => { btn.textContent = o; }, 1200); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => window.prompt("Copy this link:", text));
    else window.prompt("Copy this link:", text);
  }
  let compareIndex = null;
  function compareIndicators() {
    if (!compareIndex) compareIndex = fetch("data/indicators/index.json").then((r) => (r.ok ? r.json() : { indicators: [] })).then((j) => j.indicators || []).catch(() => []);
    return compareIndex;
  }
  async function openDrawer(id, silent) {
    const d = state.catalog.datasets.find((x) => x.i === id);
    if (!d || !drawer.el) return;
    drawer.lastFocus = document.activeElement;
    state.openId = id; if (!silent) syncURL();
    const token = ++drawer.reqToken;
    const url = `https://data.cityofnewyork.us/d/${encodeURIComponent(d.i)}`;
    const api = `https://data.cityofnewyork.us/resource/${encodeURIComponent(d.i)}.json`;
    const csv = `https://data.cityofnewyork.us/api/views/${encodeURIComponent(d.i)}/rows.csv?accessType=DOWNLOAD`;
    const f = freshnessClass(d.u);
    const od = overdueInfo(d);
    const pick = state.picksById.get(d.i);
    const twins = state.twinsFor.get(d.i) || [];
    const changes = (state.changelog && state.changelog.events || []).filter((e) => e.id === d.i).slice(0, 5);
    const sim = similarDatasets(d);
    const cols = d.k || [];
    drawer.title.textContent = d.n;
    drawer.el.dataset.cat = d.c || "Uncategorized";
    drawer.body.innerHTML = `
      <div class="dr-meta">
        <span class="agency">${escapeHTML(plainAgencyName(d.a) || "No agency listed")}</span>
        <span><span class="cat-dot"></span>${escapeHTML(d.c || "Uncategorized")}</span>
        ${d.t && d.t !== "dataset" ? `<span class="pill type">${escapeHTML(d.t)}</span>` : ""}
        ${od ? `<span class="pill overdue">Overdue · promised ${escapeHTML(od.freq.toLowerCase())}</span>` : `<span class="pill ${f.klass}">${f.label}</span>`}
        ${d.f ? `<span>Declared cadence: <strong>${escapeHTML(d.f)}</strong></span>` : "<span>No cadence declared</span>"}
        ${d.x ? `<span>Published ${escapeHTML(String(d.x).slice(0, 10))}</span>` : ""}
        ${d.v ? `<span>${fmtNum(d.v)} views</span>` : ""}
        ${d.d ? `<span>${fmtNum(d.d)} downloads</span>` : ""}
      </div>
      <p class="dr-summary">${d.s ? escapeHTML(d.s) : "<em>No description provided by the publishing agency.</em>"}</p>
      ${pick ? `<div class="pick-note"><strong>Why journalists use it:</strong> ${escapeHTML(pick.why)} ${pick.gotcha ? `<em>Gotcha: ${escapeHTML(pick.gotcha)}</em>` : ""}</div>` : ""}
      <div class="dr-actions">
        <a class="dr-btn primary" href="${url}" target="_blank" rel="noopener">Open on data.cityofnewyork.us ↗</a>
        ${d.t === "dataset" || d.t === "filter" ? `<button type="button" class="dr-btn" data-copy="${escapeAttr(api)}">Copy API endpoint</button>
        <button type="button" class="dr-btn" data-copy="${escapeAttr(csv)}">Copy CSV link</button>` : ""}
        <button type="button" class="dr-btn" data-copy="${escapeAttr(location.origin + location.pathname + "#d=" + encodeURIComponent(d.i))}">Copy link to this preview</button>
      </div>
      <p class="dr-compare" id="dr-compare" hidden></p>
      ${twins.length ? `<p class="dr-twins">Also published as ${twins.map((t) => `<a href="https://data.cityofnewyork.us/d/${encodeURIComponent(t.i)}" target="_blank" rel="noopener">${escapeHTML(t.t)}: ${escapeHTML(t.n)}</a>`).join("; ")}.</p>` : ""}
      ${(d.t === "dataset" || d.t === "filter") && window.NYC_CHART ? `<section class="dr-sec dr-chart" id="dr-chart"></section>` : ""}
      <section class="dr-sec" id="dr-sample"><h3>Sample rows</h3><p class="dr-muted">Loading…</p></section>
      <section class="dr-sec"><h3>Columns <small>${cols.length ? `(${cols.length})` : ""}</small></h3>
        ${cols.length ? `<div class="dr-cols">${cols.map((c) => `<button type="button" class="tag-mini col-chip" data-col="${escapeAttr(c)}" title="Find every dataset with a column named like this">${escapeHTML(c)}</button>`).join("")}</div>` : `<p class="dr-muted">The portal lists no columns for this ${escapeHTML(d.t || "item")}.</p>`}
      </section>
      ${changes.length ? `<section class="dr-sec"><h3>Recent changes to this listing</h3><ul class="dr-changes">${changes.map((e) => `<li><span class="change-kind">${escapeHTML(KIND_LABEL[e.kind] || e.kind)}</span> <span class="change-date">${escapeHTML(fmtDay(e.date))}</span> ${escapeHTML(changeSummary(e))}${e.kind === "description_changed" && e.after ? `<div class="dr-diff"><div><small>Before</small>${escapeHTML(e.before || "")}</div><div><small>After</small>${escapeHTML(e.after)}</div></div>` : ""}</li>`).join("")}</ul></section>` : ""}
      ${sim.length ? `<section class="dr-sec"><h3>Similar datasets</h3><ul class="dr-similar">${sim.map((o) => `<li data-cat="${escapeAttr(o.c || "Uncategorized")}"><span class="cat-dot"></span><button type="button" class="link-btn" data-preview="${escapeAttr(o.i)}">${escapeHTML(o.n)}</button> <small>${escapeHTML(plainAgencyName(o.a))} · ${escapeHTML(relativeDate(o.u))}</small></li>`).join("")}</ul></section>` : ""}
      ${(d.g || []).length ? `<div class="card-tags">${(d.g || []).map((t) => `<button type="button" class="tag-mini" data-tag="${escapeAttr(t)}">${escapeHTML(t)}</button>`).join("")}</div>` : ""}
    `;
    drawer.el.hidden = false; drawer.backdrop.hidden = false;
    document.body.classList.add("drawer-open");
    drawer.el.scrollTop = 0;
    document.getElementById("drawer-close").focus();
    drawer.body.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => copyText(b.dataset.copy, b)));
    drawer.body.querySelectorAll("[data-preview]").forEach((b) => b.addEventListener("click", () => openDrawer(b.dataset.preview)));
    drawer.body.querySelectorAll(".col-chip").forEach((b) => b.addEventListener("click", () => {
      closeDrawer();
      els.q.value = `col:"${b.dataset.col}"`; state.query = els.q.value; state.parsed = window.NYC_PARSE_QUERY(state.query);
      render(); syncURL(); window.scrollTo({ top: 0, behavior: "smooth" });
    }));
    drawer.body.querySelectorAll(".tag-mini[data-tag]").forEach((b) => b.addEventListener("click", () => {
      closeDrawer(); state.activeTags.add(b.dataset.tag); renderTagCloud(); render(); syncURL();
    }));

    // Compare page: link the checked indicators built from this table
    compareIndicators().then((list) => {
      if (token !== drawer.reqToken) return;
      const mine = list.filter((x) => (x.sources || []).some((s) => s.dataset === d.i));
      const el = document.getElementById("dr-compare");
      if (!el || !mine.length) return;
      el.innerHTML = `On the compare page: ${mine.map((x) => `<a href="compare.html#i=${encodeURIComponent(x.id)}">${escapeHTML(mine.length > 3 ? x.short : x.label)}</a>`).join(", ")}. Counted by month and by district, precinct and council district (<a href="methodology.html#compare">how</a>).`;
      el.hidden = false;
    });

    // Chart: the City's API does the counting; the spec rides in the URL as c=…
    if (drawer.chart) { drawer.chart.dispose(); drawer.chart = null; }
    const chartSec = document.getElementById("dr-chart");
    if (chartSec) {
      const initial = state.chartSpec && state.chartSpecFor === d.i ? state.chartSpec : null;
      if (!initial) state.chartSpec = null;
      drawer.chart = window.NYC_CHART.mount(chartSec, d, {
        color: getComputedStyle(drawer.el).borderLeftColor,
        initial,
        onChange: (spec) => { state.chartSpec = spec; state.chartSpecFor = d.i; syncURL(); },
      });
    }

    // Sample rows + row count (tabular datasets only; keyless SODA calls, so failures are soft)
    const sample = document.getElementById("dr-sample");
    if (d.t !== "dataset" && d.t !== "filter") {
      sample.innerHTML = `<h3>Sample rows</h3><p class="dr-muted">Previews are available for tabular datasets only; this is a ${escapeHTML(d.t || "non-tabular item")}.</p>`;
      return;
    }
    try {
      const [rowsR, countR] = await Promise.all([
        fetch(`${api}?$limit=5`),
        fetch(`${api}?$select=count(*)%20as%20n`).catch(() => null),
      ]);
      if (token !== drawer.reqToken) return;
      if (!rowsR.ok) throw new Error(`HTTP ${rowsR.status}`);
      const rows = await rowsR.json();
      let count = null;
      try { const c = countR && countR.ok ? await countR.json() : null; count = c && c[0] && c[0].n != null ? Number(c[0].n) : null; } catch (_) { count = null; }
      if (!Array.isArray(rows) || !rows.length) {
        sample.innerHTML = `<h3>Sample rows</h3><p class="dr-muted">The API returned no rows${count === 0 ? " — the dataset is empty" : ""}.</p>`;
        return;
      }
      const keys = Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== "object").slice(0, 8);
      const table = `<div class="dr-table-wrap"><table class="dr-table"><thead><tr>${keys.map((k) => `<th>${escapeHTML(k)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${keys.map((k) => `<td>${escapeHTML(String(r[k] == null ? "" : r[k])).slice(0, 80)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
      sample.innerHTML = `<h3>Sample rows <small>${count != null ? `(${count.toLocaleString()} rows total)` : ""}</small></h3>${table}<p class="dr-muted">First 5 rows, first ${keys.length} of ${Object.keys(rows[0]).length} fields, straight from the City's API.</p>`;
    } catch (e) {
      if (token !== drawer.reqToken) return;
      sample.innerHTML = `<h3>Sample rows</h3><p class="dr-muted">Couldn't load a preview (${escapeHTML(e.message || "network error")}). The City's API sometimes throttles keyless requests — try again or open the portal.</p>`;
    }
  }

  // ---------- Active filter chips ----------
  function renderActiveChips() {
    const chips = [];
    if (state.activeCat) chips.push({ label: `Category: ${state.activeCat}`, clear: () => { state.activeCat = null; renderCatMap(); } });
    if (state.activeType) chips.push({ label: `Type: ${state.activeType}`, clear: () => { state.activeType = null; renderTypePills(); } });
    for (const a of state.activeAgencies) chips.push({ label: `Agency: ${plainAgencyName(a)}`, clear: () => { state.activeAgencies.delete(a); renderAgencyList(); } });
    for (const t of state.activeTags) chips.push({ label: `Tag: ${t}`, clear: () => { state.activeTags.delete(t); renderTagCloud(); } });
    if (state.fresh !== "all") {
      const map = { "30": "Updated in last 30 days", "365": "Updated in last year", stale: "Older than 1 year", overdue: "Overdue vs. promised cadence" };
      chips.push({ label: map[state.fresh] || state.fresh, clear: () => { state.fresh = "all"; renderFreshPills(); } });
    }
    if (state.picksOnly) chips.push({ label: "Journalist picks only", clear: () => { state.picksOnly = false; els.picksOnly.checked = false; } });
    if (state.favsOnly) chips.push({ label: "Favorites only", clear: () => { state.favsOnly = false; if (els.favsOnly) els.favsOnly.checked = false; } });

    if (chips.length === 0) {
      els.activeChips.innerHTML = "";
      return;
    }
    els.activeChips.innerHTML = chips.map((c, i) => `<button type="button" class="chip" data-i="${i}" aria-label="Remove filter: ${escapeAttr(c.label)}">${escapeHTML(c.label)} <span class="x" aria-hidden="true">×</span></button>`).join("");
    els.activeChips.querySelectorAll(".chip").forEach((btn, i) => {
      btn.addEventListener("click", () => {
        chips[i].clear();
        render();
        syncURL();
      });
    });
  }

  // ---------- Results ----------
  function getResults() {
    const q = state.parsed.fuseQuery || "";
    let list;
    if (q) {
      const hits = state.fuse.search(q, { limit: 1500 });
      list = hits.map((h) => h.item);
    } else {
      list = state.catalog.datasets.slice();
    }

    if (state.parsed.filters) list = window.NYC_APPLY_FILTERS(list, state.parsed.filters);
    if (state.activeCat) list = list.filter((d) => d.c === state.activeCat);
    if (state.activeType) list = list.filter((d) => d.t === state.activeType);
    if (state.activeAgencies.size) list = list.filter((d) => state.activeAgencies.has(d.a));
    if (state.activeTags.size) list = list.filter((d) => (d.g || []).some((t) => state.activeTags.has(t)));
    if (state.picksOnly) list = list.filter((d) => state.picksById.has(d.i));
    if (state.favsOnly) list = list.filter((d) => state.favs.has(d.i));
    list = list.filter(passesFreshness);

    // Collapse dataset/map twins when the primary is also in the list
    if (state.twinOf.size) {
      const ids = new Set(list.map((d) => d.i));
      list = list.filter((d) => { const p = state.twinOf.get(d.i); return !(p && ids.has(p)); });
    }

    if (state.sort === "views") list.sort((a, b) => (b.v || 0) - (a.v || 0));
    else if (state.sort === "updated") list.sort((a, b) => {
      // Same day: described, human-named datasets before bare GIS layers
      const da = (a.u || "").slice(0, 10), db = (b.u || "").slice(0, 10);
      if (da !== db) return db.localeCompare(da);
      const ja = junkScore(a), jb = junkScore(b);
      if (ja !== jb) return ja - jb;
      return (b.v || 0) - (a.v || 0);
    });
    else if (state.sort === "alpha") list.sort((a, b) => a.n.localeCompare(b.n));
    else if (!q) list.sort((a, b) => (b.v || 0) - (a.v || 0));

    return list;
  }

  // 0 = normal; 1 = no description; 2 = no description AND an ALL_CAPS/underscore machine name
  function junkScore(d) {
    if (d.s) return 0;
    return /^[A-Z0-9_]+$/.test(d.n || "") ? 2 : 1;
  }

  function renderCard(d) {
    const f = freshnessClass(d.u);
    const od = overdueInfo(d);
    const url = `https://data.cityofnewyork.us/d/${encodeURIComponent(d.i)}`;
    const summary = d.s ? escapeHTML(d.s) : `<em>No description provided by the publishing agency.</em>`;
    const freshPill = od
      ? `<span class="pill overdue" title="The agency says this updates ${escapeAttr(od.freq.toLowerCase())}; it hasn't in ${od.days} days">Overdue · promised ${escapeHTML(od.freq.toLowerCase())}, last ${escapeHTML(f.label.replace("Updated ", ""))}</span>`
      : `<span class="pill ${f.klass}">${f.label}</span>${d.f && d.f !== "Historical data" ? `<span class="freq" title="Update frequency declared by the agency">${escapeHTML(d.f.toLowerCase())}</span>` : ""}`;
    const twins = state.twinsFor.get(d.i) || [];
    const twinLine = twins.length ? `<div class="twin-line">Also as ${twins.map((t) => `<a href="https://data.cityofnewyork.us/d/${encodeURIComponent(t.i)}" target="_blank" rel="noopener">${escapeHTML(t.t)}</a>`).join(", ")}</div>` : "";
    const previewBtn = `<button type="button" class="preview-btn" data-preview="${escapeAttr(d.i)}" title="Columns, sample rows, API link and similar datasets">Preview</button>`;
    const agency = d.a ? `<span class="agency">${escapeHTML(plainAgencyName(d.a))}</span>` : `<span class="agency">NYC agency</span>`;
    const type = d.t && d.t !== "dataset" ? `<span class="pill type">${escapeHTML(d.t)}</span>` : "";
    const pick = state.picksById.get(d.i);
    const star = pick ? `<span class="pick-star" title="Journalist pick: ${escapeAttr(pick.why)}" aria-label="Journalist pick">★</span>` : "";
    const tagChips = (d.g || []).slice(0, 4).map((t) => `<button type="button" class="tag-mini" data-tag="${escapeAttr(t)}">${escapeHTML(t)}</button>`).join("");
    const isFav = state.favs.has(d.i);
    const favBtn = `<button type="button" class="fav-btn ${isFav ? 'on' : ''}" data-fav="${escapeAttr(d.i)}" aria-label="${isFav ? 'Remove from favorites' : 'Add to favorites'}: ${escapeAttr(d.n)}" title="${isFav ? 'Saved to your favorites' : 'Save to favorites'}" aria-pressed="${isFav}">${isFav ? '♥' : '♡'}</button>`;
    return `<article class="card" data-cat="${escapeAttr(d.c)}" data-url="${escapeAttr(url)}" tabindex="0" role="link" aria-label="Open ${escapeAttr(d.n)} on data.cityofnewyork.us">
      ${favBtn}
      <h4>${star}<a href="${url}" target="_blank" rel="noopener">${escapeHTML(d.n)}</a></h4>
      <div class="summary">${summary}${pick ? `<div class="pick-note"><strong>Why journalists use it:</strong> ${escapeHTML(pick.why)} ${pick.gotcha ? `<em>Gotcha: ${escapeHTML(pick.gotcha)}</em>` : ""}</div>` : ""}</div>
      <div class="meta">
        ${agency}
        ${freshPill}
        ${type}
        ${d.v ? `<span>${fmtNum(d.v)} views</span>` : ""}
        ${d.k && d.k.length ? `<span>${d.k.length} columns</span>` : ""}
      </div>
      ${twinLine}
      <div class="card-foot">
        ${tagChips ? `<div class="card-tags">${tagChips}</div>` : "<span></span>"}
        ${previewBtn}
      </div>
    </article>`;
  }

  function suggestEmptyState() {
    const q = (state.query || "").trim().toLowerCase();
    const suggestions = [];
    if (state.activeCat) {
      const without = state.catalog.datasets.filter((d) => {
        if (state.activeType && d.t !== state.activeType) return false;
        if (state.activeAgencies.size && !state.activeAgencies.has(d.a)) return false;
        return true;
      });
      const hits = q ? state.fuse.search(q, { limit: 50 }).map((h) => h.item).filter((d) => without.includes(d)) : without;
      if (hits.length > 0) suggestions.push(`Remove the <strong>${escapeHTML(state.activeCat)}</strong> filter — <button type="button" class="link-btn" id="es-clear-cat">${hits.length} match in other categories</button>.`);
    }
    if (state.activeType) suggestions.push(`Remove the type filter — <button type="button" class="link-btn" id="es-clear-type">try all types</button>.`);
    if (state.activeAgencies.size) suggestions.push(`Remove the agency filter — <button type="button" class="link-btn" id="es-clear-agency">try all agencies</button>.`);

    if (q.length >= 3) {
      const tags = new Set();
      for (const d of state.catalog.datasets) for (const t of d.g || []) if (t) tags.add(t);
      const tagArr = [...tags];
      const distance = (a, b) => {
        const m = a.length, n = b.length; if (Math.abs(m - n) > 3) return 99;
        const dp = Array.from({ length: m + 1 }, (_, i) => [i].concat(new Array(n).fill(0)));
        for (let j = 1; j <= n; j++) dp[0][j] = j;
        for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
          dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
        return dp[m][n];
      };
      const close = tagArr.map((t) => [t, distance(t.toLowerCase(), q)]).filter((x) => x[1] <= 2).sort((a, b) => a[1] - b[1]).slice(0, 3);
      if (close.length) suggestions.push(`Did you mean: ${close.map(([t]) => `<button type="button" class="link-btn es-tag" data-tag="${escapeAttr(t)}">${escapeHTML(t)}</button>`).join(", ")}?`);
    }

    let pool = state.catalog.datasets;
    if (state.activeCat) pool = pool.filter((d) => d.c === state.activeCat);
    const top3 = pool.slice().sort((a, b) => (b.v || 0) - (a.v || 0)).slice(0, 3);

    let html = `<h3>No matches.</h3>`;
    if (suggestions.length) html += `<ul class="empty-suggest">${suggestions.map((s) => `<li>${s}</li>`).join("")}</ul>`;
    if (top3.length) html += `<h4>Most-viewed ${state.activeCat ? `in ${escapeHTML(state.activeCat)}` : "datasets"} right now</h4><div class="empty-top3">${top3.map(renderCard).join("")}</div>`;
    return html;
  }

  function render() {
    const list = getResults();
    const total = state.catalog.datasets.length;
    els.stats.innerHTML = `<strong>${list.length.toLocaleString()}</strong> of ${total.toLocaleString()} datasets. <span style="color:var(--ink-mute)">Catalog refreshed ${state.fetchedAt}. Table/map pairs shown once.</span>`;

    renderActiveChips();

    if (list.length === 0) {
      els.results.innerHTML = "";
      els.empty.hidden = false;
      els.empty.innerHTML = suggestEmptyState();
      const escClear = (sel, fn) => { const b = els.empty.querySelector(sel); if (b) b.addEventListener("click", () => { fn(); render(); syncURL(); }); };
      escClear("#es-clear-cat", () => { state.activeCat = null; renderCatMap(); });
      escClear("#es-clear-type", () => { state.activeType = null; renderTypePills(); });
      escClear("#es-clear-agency", () => { state.activeAgencies.clear(); renderAgencyList(); });
      els.empty.querySelectorAll(".es-tag").forEach((b) => {
        b.addEventListener("click", () => { state.activeTags.add(b.dataset.tag); state.query = ""; els.q.value = ""; state.parsed = window.NYC_PARSE_QUERY(""); renderTagCloud(); render(); syncURL(); });
      });
    } else {
      els.empty.hidden = true;
      const slice = list.slice(0, RENDER_CAP);
      els.results.innerHTML = slice.map(renderCard).join("") +
        (list.length > RENDER_CAP ? `<div class="empty" style="grid-column:1/-1">Showing the first ${RENDER_CAP} of ${list.length.toLocaleString()} matches. Refine your search or pick a category to narrow further.</div>` : "");
      // Whole-card click: navigate to dataset URL unless click hit an inner control
      const handleCardOpen = (card) => {
        const u = card && card.dataset.url;
        if (u) window.open(u, "_blank", "noopener");
      };
      els.results.querySelectorAll(".card").forEach((card) => {
        card.addEventListener("click", (e) => {
          if (e.target.closest(".fav-btn, .tag-mini, .pick-star, .preview-btn, a, button")) return;
          handleCardOpen(card);
        });
        // Keyboard accessibility: Enter or Space opens the link
        card.addEventListener("keydown", (e) => {
          if ((e.key === "Enter" || e.key === " ") && !e.target.closest(".fav-btn, .tag-mini, a, button")) {
            e.preventDefault();
            handleCardOpen(card);
          }
        });
      });
      els.results.querySelectorAll(".tag-mini").forEach((b) => {
        b.addEventListener("click", () => {
          state.activeTags.add(b.dataset.tag);
          renderTagCloud();
          render();
          syncURL();
        });
      });
      els.results.querySelectorAll(".preview-btn").forEach((b) => {
        b.addEventListener("click", (e) => { e.stopPropagation(); openDrawer(b.dataset.preview); });
      });
      els.results.querySelectorAll(".fav-btn").forEach((b) => {
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const id = b.dataset.fav;
          toggleFav(id);
          const nowFav = state.favs.has(id);
          b.classList.toggle("on", nowFav);
          b.textContent = nowFav ? "♥" : "♡";
          b.classList.add("pulsing");
          setTimeout(() => b.classList.remove("pulsing"), 450);
          b.setAttribute("aria-label", nowFav ? "Remove from favorites" : "Add to favorites");
          b.setAttribute("aria-pressed", nowFav);
          b.setAttribute("title", nowFav ? "Saved to your favorites" : "Save to favorites");
          if (state.favsOnly) render();
        });
      });
    }
  }

  function debounce(fn, ms) {
    let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  }

  // ---------- URL state ----------
  function syncURL() {
    const params = new URLSearchParams();
    if (state.query) params.set("q", state.query);
    if (state.activeCat) params.set("cat", state.activeCat);
    if (state.activeType) params.set("type", state.activeType);
    if (state.activeAgencies.size) params.set("agency", [...state.activeAgencies].join("|"));
    if (state.activeTags.size) params.set("tag", [...state.activeTags].join("|"));
    if (state.fresh !== "all") params.set("age", state.fresh);
    if (state.sort !== "relevance") params.set("sort", state.sort);
    if (state.picksOnly) params.set("picks", "1");
    if (state.favsOnly) params.set("favs", "1");
    if (state.openId) params.set("d", state.openId);
    if (state.openId && state.chartSpec && state.chartSpecFor === state.openId) params.set("c", state.chartSpec);
    const hash = params.toString();
    const newUrl = hash ? `#${hash}` : window.location.pathname;
    if (("#" + hash) !== window.location.hash) {
      history.replaceState(null, "", newUrl);
    }
  }

  function loadURL() {
    const h = window.location.hash.replace(/^#/, "");
    if (!h) return;
    const params = new URLSearchParams(h);
    if (params.get("q")) {
      state.query = params.get("q");
      els.q.value = state.query;
      state.parsed = window.NYC_PARSE_QUERY(state.query);
    }
    if (params.get("cat")) state.activeCat = params.get("cat");
    if (params.get("type")) state.activeType = params.get("type");
    if (params.get("agency")) for (const a of params.get("agency").split("|")) state.activeAgencies.add(a);
    if (params.get("tag")) for (const t of params.get("tag").split("|")) state.activeTags.add(t);
    if (params.get("age")) { state.fresh = params.get("age"); }
    if (params.get("sort")) { state.sort = params.get("sort"); els.sort.value = state.sort; }
    if (params.get("picks") === "1") { state.picksOnly = true; els.picksOnly.checked = true; }
    if (params.get("favs") === "1") { state.favsOnly = true; if (els.favsOnly) els.favsOnly.checked = true; }
    if (params.get("d")) state.openId = params.get("d");
    if (params.get("d") && params.get("c")) { state.chartSpec = params.get("c"); state.chartSpecFor = params.get("d"); }
  }

  // ---------- Init ----------
  async function init() {
    let data, picks, weekly, news, helpdesk;
    try {
      const [r1, r2, r3, r4, r5, r6] = await Promise.all([
        fetch("data/catalog.min.json", { cache: "no-cache" }),
        fetch("data/journalist_picks.json", { cache: "no-cache" }),
        fetch("data/weekly_stats.json", { cache: "no-cache" }).catch(() => null),
        fetch("data/news_matches.json", { cache: "no-cache" }).catch(() => null),
        fetch("data/changelog.json", { cache: "no-cache" }).catch(() => null),
        fetch("data/helpdesk.json", { cache: "no-cache" }).catch(() => null),
      ]);
      data = await r1.json();
      picks = await r2.json();
      try { weekly = r3 && r3.ok ? await r3.json() : null; } catch (_) { weekly = null; }
      try { news = r4 && r4.ok ? await r4.json() : null; } catch (_) { news = null; }
      try { state.changelog = r5 && r5.ok ? await r5.json() : null; } catch (_) { state.changelog = null; }
      try { helpdesk = r6 && r6.ok ? await r6.json() : null; } catch (_) { helpdesk = null; }
    } catch (e) {
      els.stats.textContent = "Failed to load the catalog. Try refreshing.";
      console.error(e);
      return;
    }
    state.catalog = data;
    state.fetchedAt = (data.fetched_at || "").slice(0, 10) || "recently";
    state.picksById = new Map((picks.picks || []).map((p) => [p.id, p]));
    state.favs = loadFavs();
    updateFavCount();
    buildTwins();
    state.overdueCount = data.datasets.filter((d) => overdueInfo(d)).length;

    state.fuse = new Fuse(data.datasets, {
      keys: [
        { name: "n", weight: 0.5 },
        { name: "s", weight: 0.23 },
        { name: "g", weight: 0.12 },
        { name: "a", weight: 0.08 },
        { name: "k", weight: 0.07 },   // column names, so "precinct" finds datasets with a precinct field
      ],
      threshold: 0.34,
      ignoreLocation: true,
      includeScore: true,
      minMatchCharLength: 2,
    });

    loadURL();
    state.parsed = window.NYC_PARSE_QUERY(state.query);

    renderCatMap();
    renderTypePills();
    renderFreshPills(); bindFreshPills();
    renderAgencyList();
    renderTagCloud();
    renderWeeklyStats(weekly);
    renderFreshStrip();
    renderNewsMatch(news);
    renderHelpdesk(helpdesk);
    renderChangelog();
    render();
    bindDrawer();
    if (state.openId) openDrawer(state.openId, true);

    els.q.addEventListener("input", debounce(() => {
      state.query = els.q.value;
      state.parsed = window.NYC_PARSE_QUERY(state.query);
      if (state.query) state.sort = "relevance";
      render();
      syncURL();
    }, 120));
    els.sort.addEventListener("change", () => { state.sort = els.sort.value; render(); syncURL(); });
    if (els.surprise) els.surprise.addEventListener("click", () => {
      const list = getResults();
      if (!list.length) {
        // Fall back to the full catalog if filters yield nothing
        const all = state.catalog.datasets;
        if (!all.length) return;
        const pick = all[Math.floor(Math.random() * all.length)];
        window.open(`https://data.cityofnewyork.us/d/${encodeURIComponent(pick.i)}`, "_blank", "noopener");
        return;
      }
      const pick = list[Math.floor(Math.random() * list.length)];
      // Brief visual feedback on the button
      const original = els.surprise.textContent;
      els.surprise.textContent = "🎲 …";
      setTimeout(() => { els.surprise.textContent = original; }, 250);
      window.open(`https://data.cityofnewyork.us/d/${encodeURIComponent(pick.i)}`, "_blank", "noopener");
    });
    function resetAll(scrollTop) {
      state.query = ""; state.activeCat = null; state.sort = "relevance"; state.fresh = "all";
      state.activeAgencies.clear(); state.activeType = null; state.activeTags.clear();
      state.picksOnly = false; state.favsOnly = false;
      state.agencyFilter = "";
      els.q.value = ""; els.sort.value = "relevance"; els.picksOnly.checked = false;
      if (els.favsOnly) els.favsOnly.checked = false;
      if (els.agencySearch) els.agencySearch.value = "";
      state.parsed = window.NYC_PARSE_QUERY("");
      renderCatMap(); renderTypePills(); renderFreshPills(); renderAgencyList(); renderTagCloud(); render();
      history.replaceState(null, "", window.location.pathname);
      if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
    }
    els.clear.addEventListener("click", () => resetAll(false));
    const homeLink = document.getElementById("home-link");
    if (homeLink) homeLink.addEventListener("click", (e) => {
      e.preventDefault();
      resetAll(true);
    });
    els.agencySearch.addEventListener("input", debounce(() => { state.agencyFilter = els.agencySearch.value; renderAgencyList(); }, 80));
    els.agencyToggle.addEventListener("click", () => { state.showAllAgencies = !state.showAllAgencies; renderAgencyList(); });
    els.picksOnly.addEventListener("change", () => { state.picksOnly = els.picksOnly.checked; render(); syncURL(); });
    if (els.favsOnly) els.favsOnly.addEventListener("change", () => { state.favsOnly = els.favsOnly.checked; render(); syncURL(); });
    const clearBtn = document.getElementById("favs-clear");
    if (clearBtn) clearBtn.addEventListener("click", () => {
      if (!confirm(`Clear all ${state.favs.size} favorites? This can't be undone.`)) return;
      state.favs.clear();
      saveFavs(state.favs);
      updateFavCount();
      els.results.querySelectorAll(".fav-btn.on").forEach((b) => { b.classList.remove("on"); b.textContent = "♡"; });
      if (state.favsOnly) render();
    });

    window.addEventListener("hashchange", () => {
      if (window._suppressHash) return;
      loadURL();
      state.parsed = window.NYC_PARSE_QUERY(state.query);
      renderCatMap(); renderTypePills(); renderFreshPills(); renderAgencyList(); renderTagCloud(); render();
    });
  }

  init();
})();
