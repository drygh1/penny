// Penny web UI. Plain JS that talks to the JSON API in app/main.py.

const $ = (sel) => document.querySelector(sel);
const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const money = (n) => fmt.format(n);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// Charts draw text on a canvas, so they need the page's font named outright.
if (window.Chart) Chart.defaults.font.family = '"Manrope", system-ui, -apple-system, sans-serif';
const monthLabel = (ym, style = "short") => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: style, year: style === "long" ? "numeric" : "2-digit" });
};
const dayLabel = (iso, withYear = false) => {
  const d = new Date(iso + "T12:00:00");
  const opts = { month: "short", day: "numeric" };
  if (withYear || d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-US", opts);
};
// "Nov 21, 2023 to Oct 1, 2026". The year is left off only when both ends are this year.
const rangeLabel = (first, last) => {
  const thisYear = String(new Date().getFullYear());
  const withYear = !(first.startsWith(thisYear) && last.startsWith(thisYear));
  return `${dayLabel(first, withYear)} to ${dayLabel(last, withYear)}`;
};
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const thisMonth = () => isoDay(new Date()).slice(0, 7);

// Each category keeps the same color everywhere. The server gives each of up to 20
// categories its own colorblind-checked color slot; any beyond that share a neutral gray.
// Slot order is also the donut's slice order, which keeps neighbors distinct.
const OTHER_LABEL = "Everything else";
const categoryNames = () => categories.map((c) => c.name);
const slotOf = (cat) => categories.find((c) => c.name === cat)?.color_slot ?? null;
const colorVar = (cat) => {
  const slot = slotOf(cat);
  return slot ? `var(--series-${slot})` : "var(--series-other)";
};
const colorValue = (cat) => css(colorVar(cat).slice(4, -1));
const dot = (cat) => `<span class="dot" style="background:${colorVar(cat)}" aria-hidden="true"></span>`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) location.replace("/login");  // on a phone whose sign-in ran out
  if (!res.ok) throw new Error(data.detail || `Request failed (${res.status})`);
  return data;
}

let status = {};
let categories = [];  // [{name, color_slot, locked, transactions}]
let logos = {};  // merchant -> picture version, for merchants that have a picture
const charts = {};

async function refreshLogos() {
  logos = await api("/api/merchant-logos");
}

// A merchant's picture if one was uploaded, otherwise its first letter.
function avatar(merchant, name, cls = "avatar") {
  if (merchant && logos[merchant]) {
    const src = `/api/merchant-logo?merchant=${encodeURIComponent(merchant)}&v=${logos[merchant]}`;
    return `<div class="${cls}" aria-hidden="true"><img src="${src}" alt=""></div>`;
  }
  return `<div class="${cls}" aria-hidden="true">${esc((name || "?").charAt(0).toUpperCase())}</div>`;
}

// ---------- routing ----------

const VIEWS = ["dashboard", "budget", "review", "subscriptions", "transactions", "merchants", "rules", "accounts", "settings"];

// "#settings/connect" shows Settings and scrolls to the element with id "connect".
async function route() {
  let [view, anchor] = (location.hash.slice(1) || "dashboard").split("/");
  if (!VIEWS.includes(view)) view = "dashboard";
  const hasData = !!status.mode;
  if (!hasData && view !== "settings") view = "welcome";

  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== `view-${view}`));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.hash === `#${view}`));

  const loaders = { settings: () => Promise.all([loadCategories(), loadImport(), status.remote ? null : loadData(),
                                                 status.remote ? null : loadUpdatesCard(), loadShareCard()]), dashboard: loadDashboard, budget: loadBudget, review: () => { keepVisible.clear(); return loadReview(); }, subscriptions: loadSubscriptions, transactions: () => { keepVisible.clear(); return loadTransactions(); }, merchants: loadMerchants, rules: loadRules, accounts: loadAccounts };
  await Promise.all([loaders[view]?.(), hasData && loadGuide(view)]);
  if (view === "settings") showConnectState(anchor === "connect");
  if (anchor) document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function refreshStatus() {
  status = await api("/api/status");
  $("#sync-btn").hidden = !status.connected;
  $("#stop-btn").hidden = status.desktop || status.remote;  // quitting the Mac app stops Penny
  showReviewCount(status.to_review);
  // On a phone over Meshnet: the Mac-only settings are hidden (the server refuses them anyway).
  for (const id of ["#connect", "#data-card", "#updates-card"]) $(id).hidden = status.remote;
  $("#phone-card").hidden = !status.remote;
  $("#demo-banner").hidden = status.mode !== "demo" || status.remote;
  document.querySelectorAll('[data-action="demo"]').forEach((b) => b.hidden = status.remote || b.hidden);
  showSyncProblems();
  $("#last-sync").textContent = status.mode === "demo"
    ? "Demo data"
    : status.last_sync ? `Synced ${new Date(status.last_sync).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "";
}

const shortDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

// A bank that stopped updating, or a problem SimpleFIN reported, stays on screen
// until a sync goes cleanly. Once the bank is reconnected, the next sync fills
// in what it missed.
function showSyncProblems() {
  const banner = $("#sync-banner");
  // Accounts with only a balance that SimpleFIN rarely refreshes aren't a problem
  // to fix; the Accounts page shows how old their balance is.
  const behind = (status.behind || []).filter((a) => a.reconnect), errors = status.sync_errors || [], dropped = status.dropped || [];
  banner.hidden = status.remote || (!behind.length && !errors.length && !dropped.length);
  if (banner.hidden) return;
  const names = behind.map((a) => `<b>${esc(a.name)}</b>${a.org_name ? ` (${esc(a.org_name)})` : ""}` +
    (a.synced_through ? ` hasn't updated since ${shortDate(a.synced_through * 1000)}` : " isn't updating"));
  banner.innerHTML = `<div>
      ${behind.length ? `<p>${names.join(". ")}. Reconnect it at SimpleFIN Bridge, then press Sync. Penny will fill in the transactions it missed.</p>` : ""}
      ${errors.length ? `<p class="muted">SimpleFIN says: ${errors.map(esc).join("; ")}</p>` : ""}
      ${dropped.map(droppedHTML).join("")}
    </div>
    ${behind.length || errors.length ? `<a class="btn small" href="https://bridge.simplefin.org" target="_blank" rel="noopener">Open SimpleFIN Bridge</a>` : ""}`;
}

// An account SimpleFIN stopped sending still counts its last balance. When a
// bank is reconnected, its accounts come back as new ones, and the money counts
// twice until the old one is merged into its replacement.
function droppedHTML(a) {
  const choices = a.replacements.map((r) =>
    `<option value="${esc(r.id)}" ${r.id === a.suggested ? "selected" : ""}>${esc(r.name)}</option>`).join("");
  return `<div class="dropped" data-dropped="${esc(a.id)}" data-name="${esc(a.name)}">
      <p><b>${esc(a.name)}</b>${a.org_name ? ` (${esc(a.org_name)})` : ""} stopped coming from SimpleFIN after
        ${shortDate(a.last_seen * 1000)}, but its last balance, ${money(a.balance)}, still counts in your net worth.
        ${choices ? "If the bank reconnected it as a new account, merge them so it isn't counted twice. Its history moves to the new one." : ""}</p>
      <div class="row">
        ${choices ? `<select aria-label="Account that replaced ${esc(a.name)}">${choices}</select>
          <button class="btn small" data-merge-account>Merge</button>` : ""}
        <button class="link-btn" data-hide-account>It's closed, hide it</button>
      </div>
      <p class="msg"></p>
    </div>`;
}

$("#sync-banner").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-merge-account], [data-hide-account]");
  if (!btn) return;
  const box = btn.closest("[data-dropped]"), { dropped: id, name } = box.dataset;
  const select = box.querySelector("select");
  const into = select?.selectedOptions[0]?.textContent;
  const merge = btn.matches("[data-merge-account]");
  if (!confirm(merge
    ? `Merge “${name}” into “${into}”? Its transactions and balance history move to “${into}”, and it's removed. Penny makes a backup first.`
    : `Hide “${name}”? It stops counting in your net worth. Its transactions stay.`)) return;
  btn.disabled = true;
  try {
    await api(merge ? "/api/accounts/merge" : "/api/accounts/hide",
      { method: "POST", body: merge ? { old_id: id, new_id: select.value } : { id } });
    await refreshStatus();
    route();
  } catch (err) {
    const msg = box.querySelector(".msg");
    msg.className = "msg error"; msg.textContent = err.message;
    btn.disabled = false;
  }
});

// ---------- charts ----------

function baseChartOptions() {
  const muted = css("--muted"), grid = css("--grid");
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: css("--surface"), titleColor: css("--text"), bodyColor: css("--text-2"),
        borderColor: css("--axis"), borderWidth: 1, padding: 10, displayColors: false,
        callbacks: { label: (c) => money(c.parsed.y) },
      },
    },
    scales: {
      x: { grid: { display: false }, border: { color: css("--axis") }, ticks: { color: muted } },
      y: { grid: { color: grid }, border: { display: false }, ticks: { color: muted, callback: (v) => fmt0.format(v) } },
    },
  };
}

function drawChart(id, config) {
  charts[id]?.destroy();
  charts[id] = new Chart(document.getElementById(id), config);
}

// ---------- dashboard ----------

// The period being looked at: a year, plus a month ("01".."12") or "" for the whole year.
const period = { year: thisMonth().slice(0, 4), month: thisMonth().slice(5) };
const periodKey = () => period.month ? `${period.year}-${period.month}` : period.year;
const periodLabel = (key = periodKey()) => key.length === 4 ? key : monthLabel(key, "long");
let years = [];

async function loadDashboard() {
  const [periods, flow, accounts, subs, b] = await Promise.all([
    api("/api/periods"),
    api(flowView === "years" ? "/api/spending/yearly" : `/api/spending/monthly?year=${period.year}`),
    api("/api/accounts"),
    api("/api/subscriptions"),
    api(`/api/spending/breakdown?period=${periodKey()}`),
  ]);
  years = periods.years.length ? periods.years : [period.year];
  if (!years.includes(period.year)) years = [period.year, ...years].sort().reverse();
  renderPeriodControls();

  const key = periodKey();
  const ongoing = key === thisMonth() || key === thisMonth().slice(0, 4);
  $("#period-title").textContent = periodLabel() + (ongoing ? " so far" : "");
  for (const id of ["#went-period", "#came-period", "#merchants-period"]) $(id).textContent = periodLabel();
  $("#flow-title").textContent = flowView === "years" ? "Income & spending by year" : `Income & spending in ${period.year}`;
  $("#flow-hint").textContent = `Click a ${flowView === "years" ? "year" : "month"} to look closer. ` +
    "Transfers between your accounts aren't counted as income or spending.";
  document.querySelectorAll("[data-flow-view]").forEach((btn) => btn.setAttribute("aria-pressed", btn.dataset.flowView === flowView));
  document.querySelectorAll("[data-went-view]").forEach((btn) =>
    btn.setAttribute("aria-pressed", (btn.dataset.wentView === "month") === !!period.month));

  // Tiles: compare with the previous period of the same length.
  const prev = await api(`/api/spending/breakdown?period=${shiftPeriod(-1)}`);
  $("#t-income").textContent = fmt0.format(b.income);
  $("#t-spent").textContent = fmt0.format(b.total);
  $("#t-saved").textContent = (b.net < 0 ? "−" : "") + fmt0.format(Math.abs(b.net));
  $("#t-saved").className = "value " + (b.net < 0 ? "negative-text" : "");
  $("#t-income-sub").innerHTML = compare(b.income, prev.income, true);
  $("#t-spent-sub").innerHTML = compare(b.total, prev.total, false);
  $("#t-saved-sub").textContent = b.income > 0
    ? `${Math.round((b.net / b.income) * 100)}% of income` : "";
  $("#t-networth").textContent = fmt0.format(accounts.net_worth);
  $("#t-subs").textContent = `${money(subs.monthly_total)}/mo in subscriptions & bills`;
  $("#period-hero").innerHTML = heroLine(b, ongoing);

  drawFlowChart(flow);
  renderBreakdown(b);

  // Upcoming charges in the next 30 days
  const soon = new Date(); soon.setDate(soon.getDate() + 30);
  const today = isoDay(new Date());
  const upcoming = subs.items
    .filter((s) => s.active && !s.ignored && s.next_date >= today && new Date(s.next_date) <= soon)
    .sort((a, b) => a.next_date.localeCompare(b.next_date));
  $("#upcoming").innerHTML = upcoming.length
    ? upcoming.map((s) => {
        const [y, m, d] = s.next_date.split("-").map(Number);
        const mon = new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short" }).toUpperCase();
        return `<div class="item">
          <div class="date-chip" aria-label="${esc(dayLabel(s.next_date))}"><div class="mon">${mon}</div><div class="day">${d}</div></div>
          <div class="main"><div class="title">${esc(s.name)}</div><div class="meta">${dot(s.category)}${esc(`${s.cadence} · ${s.category}`)}</div></div>
          <div class="amount">${money(s.amount)}</div>
        </div>`;
      }).join("")
    : `<div class="empty">Nothing expected in the next 30 days.</div>`;

  // New purchases waiting on the Review page, in the dark card next to it.
  const review = await api("/api/review?limit=3");
  $("#dash-review").hidden = !review.remaining;
  $("#dash-review-title").textContent =
    `${review.remaining} new ${review.remaining === 1 ? "purchase" : "purchases"} to check`;
  $("#dash-review-list").innerHTML = review.items.map((t) => itemHTML({
    title: t.name, meta: t.category, amount: money(t.amount), category: t.category, merchant: t.merchant,
  })).join("");
}

// The headline over the tiles: "You kept $2,237 of the $6,420 you made."
function heroLine(b, ongoing) {
  const kept = ongoing ? "So far you've kept" : "You kept";
  const spent = ongoing ? "So far you've spent" : "You spent";
  if (b.income > 0 && b.net >= 0)
    return `${kept} <span class="good">${fmt0.format(b.net)}</span> of the ${fmt0.format(b.income)} you made.`;
  if (b.income > 0)
    return `${spent} <span class="bad">${fmt0.format(-b.net)}</span> more than the ${fmt0.format(b.income)} you made.`;
  if (b.total > 0) return `${spent} ${fmt0.format(b.total)}.`;
  return "Nothing here yet.";
}

// "▲ $321 vs September". Up is good for income, bad for spending.
function compare(now, before, upIsGood) {
  if (!before) return "";
  const diff = now - before;
  if (Math.abs(diff) < 0.5) return `Same as ${periodLabel(shiftPeriod(-1))}`;
  const good = (diff > 0) === upIsGood;
  return `<span class="${good ? "delta-down" : "delta-up"}">${diff > 0 ? "▲" : "▼"} ${fmt0.format(Math.abs(diff))}</span> vs ${periodLabel(shiftPeriod(-1))}`;
}

// The period `step` months (or years, when viewing a whole year) away.
function shiftPeriod(step) {
  if (!period.month) return String(Number(period.year) + step);
  const d = new Date(Number(period.year), Number(period.month) - 1 + step, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function setPeriod(key) {
  period.year = key.slice(0, 4);
  period.month = key.length === 7 ? key.slice(5) : "";
  loadDashboard();
}

function renderPeriodControls() {
  $("#period-year").innerHTML = years.map((y) => `<option${y === period.year ? " selected" : ""}>${y}</option>`).join("");
  const names = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString("en-US", { month: "long" }));
  $("#period-month").innerHTML = `<option value="">Whole year</option>` + names.map((n, i) => {
    const m = String(i + 1).padStart(2, "0");
    return `<option value="${m}"${m === period.month ? " selected" : ""}>${n}</option>`;
  }).join("");
}

$("#period-year").onchange = (e) => setPeriod(e.target.value + (period.month ? `-${period.month}` : ""));
$("#period-month").onchange = (e) => setPeriod(period.year + (e.target.value ? `-${e.target.value}` : ""));
// The Month | Year switch on "Where it went" is a shortcut for the month menu's
// "Whole year", so the whole page follows. Going back to Month returns to the
// month you were on, or this month (December for past years).
let lastMonth = period.month;
document.querySelectorAll("[data-went-view]").forEach((btn) => btn.onclick = () => {
  if (btn.dataset.wentView === "year") {
    if (period.month) { lastMonth = period.month; setPeriod(period.year); }
  } else if (!period.month) {
    const now = thisMonth();
    setPeriod(`${period.year}-${lastMonth || (period.year === now.slice(0, 4) ? now.slice(5) : "12")}`);
  }
});
$("#period-prev").onclick = () => setPeriod(shiftPeriod(-1));
$("#period-next").onclick = () => setPeriod(shiftPeriod(1));

// Whether the chart shows the months of one year or every year side by side.
// Remembered in this browser only.
let flowView = "months";
try { flowView = localStorage.getItem("penny.flowView") === "years" ? "years" : "months"; } catch {}

document.querySelectorAll("[data-flow-view]").forEach((btn) => btn.onclick = () => {
  flowView = btn.dataset.flowView;
  try { localStorage.setItem("penny.flowView", flowView); } catch {}
  loadDashboard();
});

// Income and spending side by side, per month of the year or per year.
// Clicking a month zooms in (again goes back to the whole year); clicking a
// year shows that whole year.
function drawFlowChart(rows) {
  const byYear = flowView === "years";
  // On a phone-width chart, months are one letter and amounts short ($5k), so 24 bars fit.
  const narrow = $("#chart-monthly").parentElement.clientWidth < 520;
  const bars = rows.map((r) => byYear
    ? { ...r, key: r.year, label: narrow ? `'${r.year.slice(2)}` : r.year, title: r.year, faded: r.year !== period.year }
    : { ...r, key: r.month, label: monthLabel(r.month).split(" ")[0].slice(0, narrow ? 1 : 3), title: monthLabel(r.month, "long"),
        faded: !!period.month && r.month.slice(5) !== period.month });
  const ongoing = (key) => key === thisMonth() || key === thisMonth().slice(0, 4);
  const income = colorHex("--income"), spending = colorHex("--spending");
  const o = baseChartOptions();
  if (narrow) {
    const short = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
    o.scales.y.ticks.callback = (v) => short.format(v);
    o.scales.y.ticks.maxTicksLimit = 5;
    o.scales.x.ticks.maxRotation = 0;
    o.scales.x.ticks.autoSkip = false;
  }
  o.plugins.tooltip.displayColors = true;
  o.plugins.tooltip.callbacks = {
    title: (items) => { const b = bars[items[0].dataIndex]; return b.title + (ongoing(b.key) ? " (so far)" : ""); },
    label: (c) => ` ${c.dataset.label}: ${money(c.parsed.y)}`,
    footer: (items) => {
      const b = bars[items[0].dataIndex];
      const net = b.income - b.spending;
      return `${net < 0 ? "Overspent" : "Saved"}: ${money(Math.abs(net))}`;
    },
  };
  o.plugins.tooltip.footerColor = css("--text");
  o.onClick = (_, els) => {
    if (!els.length) return;
    const key = bars[els[0].index].key;
    if (byYear) setPeriod(key);
    else setPeriod(period.month === key.slice(5) ? period.year : key);
  };
  o.onHover = (e, els) => (e.native.target.style.cursor = els.length ? "pointer" : "default");
  const bar = { borderRadius: { topLeft: narrow ? 2 : 4, topRight: narrow ? 2 : 4 }, borderSkipped: "bottom",
                maxBarThickness: byYear ? 48 : 22, categoryPercentage: narrow ? 0.82 : 0.7, barPercentage: 0.9 };
  const fill = (color) => bars.map((b) => (b.faded ? color + "59" : color));
  drawChart("chart-monthly", {
    type: "bar",
    data: {
      labels: bars.map((b) => b.label),
      datasets: [
        { label: "Income", data: bars.map((b) => b.income), backgroundColor: fill(income), ...bar },
        { label: "Spending", data: bars.map((b) => b.spending), backgroundColor: fill(spending), ...bar },
      ],
    },
    options: o,
  });
}

// CSS custom properties can point at other properties; Chart.js needs the final hex.
function colorHex(name) {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.appendChild(probe);
  const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map(Number);
  probe.remove();
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function renderBreakdown(b) {
  // Shares are of the categories' own total; refunds that outweigh a category's
  // spending are listed under it and subtracted, so the total matches the chart above.
  const gross = b.categories.reduce((sum, c) => sum + c.total, 0) || 1;
  const pct = (v) => Math.round((v / gross) * 100);
  const max = Math.max(...b.categories.map((c) => c.total), 1);
  const credits = (b.credits || []).map((c) => `
        <div class="bar-row credit-row" data-category="${esc(c.category)}" data-month="${b.period}" title="See transactions">
          <span class="bar-label">${dot(c.category)}Refunds and credits · ${esc(c.category)}</span>
          <span class="bar-value">−${money(c.total)}</span>
        </div>`).join("");
  $("#category-bars").innerHTML = b.categories.length || credits
    ? b.categories.map((c) => `
        <div class="bar-row" data-category="${esc(c.category)}" data-month="${b.period}" title="See transactions">
          <span class="bar-label">${dot(c.category)}${esc(c.category)}</span>
          <span class="bar-value">${money(c.total)} · ${pct(c.total)}%</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(c.total / max) * 100}%;background:${colorVar(c.category)}"></div></div>
        </div>`).join("") + credits
    : `<div class="empty">No spending in ${periodLabel(b.period)}.</div>`;
  const listRow = (m, meta) => itemHTML({
    title: m.name, meta, amount: money(m.total), category: m.category || null, merchant: m.merchant,
  }).replace('<div class="item">', `<div class="item clickable" data-tx-merchant="${esc(m.merchant)}" data-month="${b.period}">`);
  $("#merchant-list").innerHTML = b.merchants.length
    ? b.merchants.map((m) => listRow(m, `${m.category} · ${m.count} ${m.count === 1 ? "charge" : "charges"}`)).join("")
    : `<div class="empty">No spending in ${periodLabel(b.period)}.</div>`;
  renderIncome(b);
  drawDonut(b);
}

// Income by source, drawn like spending by category. Sources color by their
// all-time rank (from the server), not this period's, so colors don't shuffle.
const sourceColorVar = (s) => s.color_slot ? `var(--series-${s.color_slot})` : "var(--series-other)";

function renderIncome(b) {
  const sources = b.income_sources;
  const max = Math.max(...sources.map((s) => s.total), 1);
  const pct = (v) => Math.round((v / b.income) * 100);
  $("#income-bars").innerHTML = sources.length
    ? sources.map((s) => `
        <div class="bar-row" data-tx-merchant="${esc(s.merchant)}" data-month="${b.period}" title="See transactions">
          <span class="bar-label"><span class="dot" style="background:${sourceColorVar(s)}" aria-hidden="true"></span>${esc(s.name)}</span>
          <span class="bar-value">${money(s.total)} · ${pct(s.total)}% · ${s.count} ${s.count === 1 ? "deposit" : "deposits"}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(s.total / max) * 100}%;background:${sourceColorVar(s)}"></div></div>
        </div>`).join("")
    : `<div class="empty">No income in ${periodLabel(b.period)}.</div>`;

  // Slices in color-slot order, like the spending donut. Any sources past the
  // top 10 listed (or past the 20 colors) share one gray slice.
  const colored = sources.filter((s) => s.color_slot).sort((x, y) => x.color_slot - y.color_slot);
  const slices = colored.map((s) => ({ label: s.name, value: s.total, color: css(`--series-${s.color_slot}`), merchant: s.merchant }));
  const rest = Math.round((b.income - colored.reduce((sum, s) => sum + s.total, 0)) * 100) / 100;
  if (rest > 0) {
    slices.push({ label: OTHER_LABEL, value: rest, color: colorValue(OTHER_LABEL),
                  parts: sources.filter((s) => !s.color_slot).map((s) => s.name) });
  }
  $("#income-donut-total").textContent = fmt0.format(b.income);
  $("#income-donut-month").textContent = periodLabel(b.period);
  drawDonutChart("chart-income-donut", slices, b.income, (s) => {
    txFilters = { month: b.period, category: "", q: s.merchant };
    location.hash = "transactions";
  });
}

// Donut slices go in the fixed palette order, so each color always sits
// next to the same neighbors. Only categories without a color merge into one gray slice.
function drawDonut(b) {
  const byCat = Object.fromEntries(b.categories.map((c) => [c.category, c.total]));
  const colored = categories.filter((c) => c.color_slot && byCat[c.name])
    .sort((a, b) => a.color_slot - b.color_slot).map((c) => c.name);
  const slices = colored.map((c) => ({ label: c, value: byCat[c], color: colorValue(c) }));
  const rest = b.categories.filter((c) => !colored.includes(c.category));
  if (rest.length) {
    slices.push({
      label: OTHER_LABEL, value: rest.reduce((sum, c) => sum + c.total, 0),
      color: colorValue(OTHER_LABEL), parts: rest.map((c) => c.category),
    });
  }
  $("#donut-total").textContent = fmt0.format(b.total);
  $("#donut-month").textContent = periodLabel(b.period);
  drawDonutChart("chart-donut", slices, slices.reduce((sum, s) => sum + s.value, 0), (s) => {
    txFilters = { month: b.period, category: s.label, q: "" };
    location.hash = "transactions";
  });
}

// A donut of `slices` ({label, value, color, parts?}). Clicking a slice calls
// onPick, except the gray one that groups several (`parts`).
function drawDonutChart(id, slices, total, onPick) {
  drawChart(id, {
    type: "doughnut",
    data: {
      labels: slices.map((s) => s.label),
      datasets: [{
        data: slices.map((s) => s.value),
        backgroundColor: slices.map((s) => s.color),
        borderColor: css("--surface"), borderWidth: 2, hoverOffset: 6,
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: "68%",
      layout: { padding: 8 },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: css("--surface"), titleColor: css("--text"), bodyColor: css("--text-2"),
          borderColor: css("--axis"), borderWidth: 1, padding: 10, boxPadding: 4,
          callbacks: {
            label: (c) => ` ${money(c.parsed)} · ${Math.round((c.parsed / total) * 100)}%`,
            afterLabel: (c) => slices[c.dataIndex].parts ? ` ${slices[c.dataIndex].parts.join(", ")}` : "",
          },
        },
      },
      onClick: (_, els) => {
        const s = els.length && slices[els[0].index];
        if (s && !s.parts) onPick(s);
      },
      onHover: (e, els) => (e.native.target.style.cursor = els.length ? "pointer" : "default"),
    },
  });
}

$("#view-dashboard").addEventListener("click", (e) => {
  const row = e.target.closest("[data-tx-merchant]");
  if (!row) return;
  txFilters = { month: row.dataset.month, category: "", q: row.dataset.txMerchant };
  location.hash = "transactions";
});

// One row in a list. `amount`, `extra` and `actions` are HTML; the rest is text.
function itemHTML({ title, meta = "", amount = "", amountMeta = "", extra = "", category = null, merchant = null, actions = "", icon = true }) {
  return `<div class="item">
    ${icon ? avatar(merchant, title) : ""}
    <div class="main"><div class="title">${esc(title)}${extra}</div><div class="meta">${category ? dot(category) : ""}${esc(meta)}</div></div>
    <div class="amount">${amount}${amountMeta ? `<div class="meta">${esc(amountMeta)}</div>` : ""}</div>
    ${actions}
  </div>`;
}

$("#category-bars").addEventListener("click", (e) => {
  const row = e.target.closest(".bar-row");
  if (!row) return;
  txFilters = { month: row.dataset.month, category: row.dataset.category, q: "" };
  location.hash = "transactions";
});

// ---------- budget ----------
// A monthly amount per spending category. An amount set for a month carries on
// to later months until changed, unless it was set for only that month.

let budgetMonth = thisMonth();
let budgetData = null;
let budgetEditing = null;  // the category row being edited

const monthsLeftWord = (n) => `${n} ${n === 1 ? "day" : "days"} left`;

function budgetMonthOptions() {
  // A year back from the earliest of (this month, the month shown), and a year ahead to plan.
  const now = thisMonth();
  const start = shiftMonth(budgetMonth < now ? budgetMonth : now, -12);
  const end = shiftMonth(budgetMonth > now ? budgetMonth : now, 12);
  const out = [];
  for (let m = end; m >= start; m = shiftMonth(m, -1)) out.push(m);
  return out;
}

function shiftMonth(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function loadBudget() {
  const b = budgetData = await api(`/api/budget?month=${budgetMonth}`);
  const now = thisMonth();
  const current = b.month === now, future = b.month > now;
  $("#budget-month").innerHTML = budgetMonthOptions().map((m) =>
    `<option value="${m}"${m === b.month ? " selected" : ""}>${monthLabel(m, "long")}</option>`).join("");

  // How far through the month we are, for the "on pace" marker.
  const [y, mo] = b.month.split("-").map(Number);
  const days = new Date(y, mo, 0).getDate();
  const daysLeft = current ? days - new Date().getDate() + 1 : 0;
  const elapsed = current ? (new Date().getDate() - 0.5) / days : future ? 0 : 1;

  $("#budget-title").textContent = `${monthLabel(b.month, "long")} budget`;
  $("#bg-budgeted").textContent = fmt0.format(b.budgeted);
  // Budget against a year's average income, so one big or small month doesn't skew it.
  const avgIncome = b.average_income > 0 ? b.average_income : null;
  $("#bg-income").textContent = avgIncome ? fmt0.format(avgIncome) : "—";
  const unbudgeted = avgIncome ? avgIncome - b.budgeted : 0;
  $("#bg-income-sub").textContent = !avgIncome ? "No income yet"
    : `a month, last ${b.income_months === 1 ? "month" : `${b.income_months} months`} · `
      + (unbudgeted >= 0 ? `${fmt0.format(unbudgeted)} not budgeted` : `${fmt0.format(-unbudgeted)} over`);
  $("#bg-budgeted-sub").textContent = avgIncome ? `${Math.round((b.budgeted / avgIncome) * 100)}% of average income`
    : b.income > 0 ? `${Math.round((b.budgeted / b.income) * 100)}% of income this month` : "";
  $("#bg-spent").textContent = fmt0.format(b.spent);
  $("#bg-spent-sub").textContent = b.unbudgeted_spent > 0 ? `plus ${fmt0.format(b.unbudgeted_spent)} outside your budgets` : "";
  const over = b.left < 0;
  $("#bg-left-label").textContent = over ? "Over" : "Left";
  $("#bg-left").textContent = fmt0.format(Math.abs(b.left));
  $("#bg-left").className = "value" + (over ? " negative-text" : "");
  $("#bg-left-sub").textContent = current ? monthsLeftWord(daysLeft) : future ? "Planned" : "";

  const set = b.categories.filter((c) => c.budget !== null);
  const unset = b.categories.filter((c) => c.budget === null);
  const overCats = set.filter((c) => c.spent > c.budget);
  $("#budget-hero").innerHTML = !set.length
    ? "Set a monthly amount for a category below to start your budget."
    : overCats.length
      ? `<b>${overCats.length}</b> of ${set.length} ${set.length === 1 ? "category is" : "categories are"} over budget${current ? " so far" : ""}.`
      : future ? `${fmt0.format(b.budgeted)} planned across ${set.length} ${set.length === 1 ? "category" : "categories"}.`
      : `Every category is within budget${current ? " so far" : ""}.`;
  $("#budget-sub").textContent = set.length ? "Click a category to see its transactions" : "";

  const avgNote = (c) => c.average !== null && b.average_months
    ? `${fmt0.format(c.average)} a month on average (last ${b.average_months === 1 ? "month" : `${b.average_months} months`})` : "";
  $("#budget-rows").innerHTML = set.length ? set.map((c) => {
    const ratio = c.budget > 0 ? Math.max(c.spent, 0) / c.budget : 0;
    const left = c.budget - c.spent;
    const status = left < 0 ? `<span class="negative-text">${money(-left)} over</span>` : `${money(left)} left`;
    const ahead = current && !c.bill && ratio > elapsed && left >= 0 ? ` · <span class="budget-ahead">ahead of pace</span>` : "";
    const since = c.only_this_month ? "Only this month" : c.since === b.month ? "" : `Since ${monthLabel(c.since, "long")}`;
    return `<div class="budget-row${left < 0 ? " over" : ""}" data-category="${esc(c.category)}">
        <button type="button" class="budget-name link-btn" data-budget-tx="${esc(c.category)}" title="See transactions">${dot(c.category)}${esc(c.category)}</button>
        <div class="budget-figures"><b>${money(c.spent)}</b> <span class="muted">of ${money(c.budget)}</span></div>
        <button type="button" class="btn small secondary" data-budget-edit="${esc(c.category)}" aria-label="Change the ${esc(c.category)} budget">Edit</button>
        <div class="budget-track" role="img" aria-label="${esc(c.category)}: ${money(c.spent)} spent of ${money(c.budget)}">
          <div class="budget-fill" style="width:${Math.min(ratio, 1) * 100}%;background:${left < 0 ? "var(--critical)" : colorVar(c.category)}"></div>
          ${current && !c.bill ? `<div class="budget-pace" style="left:${elapsed * 100}%" title="Where you'd be spending evenly"></div>` : ""}
        </div>
        <div class="budget-meta muted">${status}${ahead}${since ? ` · ${since}` : ""}${avgNote(c) ? ` · ${avgNote(c)}` : ""}</div>
      </div>`;
  }).join("") : `<div class="empty">No budgets yet. Pick a category under <b>No budget yet</b> to set one.</div>`;

  $("#budget-unset-card").hidden = !unset.length;
  $("#budget-unset-sub").textContent = "Spent this month, and the average to start from";
  $("#budget-unset").innerHTML = unset.map((c) => `<div class="item">
      <div class="main"><div class="title">${dot(c.category)}${esc(c.category)}</div>
        <div class="meta">${money(c.spent)} spent${avgNote(c) ? ` · ${avgNote(c)}` : ""}</div></div>
      <button type="button" class="btn small secondary" data-budget-edit="${esc(c.category)}">Set budget</button>
    </div>`).join("");
}

function setBudgetMonth(m) {
  budgetMonth = m;
  loadBudget();
}
$("#budget-prev").onclick = () => setBudgetMonth(shiftMonth(budgetMonth, -1));
$("#budget-next").onclick = () => setBudgetMonth(shiftMonth(budgetMonth, 1));
$("#budget-month").onchange = (e) => setBudgetMonth(e.target.value);

$("#view-budget").addEventListener("click", (e) => {
  const tx = e.target.closest("[data-budget-tx]");
  if (tx) {
    txFilters = { month: budgetMonth, category: tx.dataset.budgetTx, q: "" };
    location.hash = "transactions";
    return;
  }
  const edit = e.target.closest("[data-budget-edit]");
  if (edit) openBudget(edit.dataset.budgetEdit);
});

function openBudget(category) {
  const c = budgetEditing = budgetData.categories.find((x) => x.category === category);
  const month = monthLabel(budgetData.month, "long");
  $("#budget-dialog-title").textContent = c.budget === null ? `Budget for ${category}` : `Change the ${category} budget`;
  $("#budget-dialog-text").textContent = `${money(c.spent)} spent in ${month}.`;
  $("#budget-amount").value = c.budget ?? (c.average ? Math.ceil(c.average / 10) * 10 : "");
  const quick = [];
  if (c.average) quick.push(["Average", Math.ceil(c.average / 10) * 10]);
  if (c.spent > 0 && budgetData.month < thisMonth()) quick.push(["What you spent", Math.ceil(c.spent)]);
  $("#budget-quick").innerHTML = quick.map(([label, v]) =>
    `<button type="button" class="chip" data-budget-fill="${v}">${label}: ${fmt0.format(v)}</button>`).join("");
  $("#budget-only").checked = c.only_this_month;
  $("#budget-only-label").textContent = `Only ${month}. Later months keep ${c.budget === null || c.only_this_month ? "what they had" : "the amount they have now"}.`;
  $("#budget-remove").hidden = c.budget === null;
  $("#budget-msg").textContent = "";
  $("#budget-dialog").showModal();
  $("#budget-amount").select();
}

async function saveBudget(amount) {
  try {
    await api("/api/budget", { method: "PUT", body: {
      category: budgetEditing.category, month: budgetData.month, amount, only_this_month: $("#budget-only").checked } });
    $("#budget-dialog").close();
    loadBudget();
  } catch (err) {
    $("#budget-msg").className = "msg error"; $("#budget-msg").textContent = err.message;
  }
}
$("#budget-quick").addEventListener("click", (e) => {
  const b = e.target.closest("[data-budget-fill]");
  if (b) $("#budget-amount").value = b.dataset.budgetFill;
});
$("#budget-cancel").onclick = () => $("#budget-dialog").close();
$("#budget-remove").onclick = () => saveBudget(null);
$("#budget-form").onsubmit = (e) => {
  e.preventDefault();
  saveBudget(+$("#budget-amount").value || null);
};

// ---------- review ----------
// New transactions wait here until you check their category. ✓ confirms it;
// picking another category changes just that purchase (and checks it), with
// "Make a rule" to change more than that one.

let reviewShow = "unchecked";
let reviewById = {};  // the rows on screen, by id
let reviewRemaining = 0;
// On Review and Transactions, a row you just changed stays until you leave the
// page (or change the filters), so its "Make a rule" link is still there to click.
// On Review, making the rule finishes the row and it goes.
const keepVisible = new Set();

async function withKept(rows, order) {
  if (!keepVisible.size) return rows;
  const kept = await api(`/api/transactions?${new URLSearchParams([...keepVisible].map((id) => ["id", id]))}`);
  return [...kept, ...rows.filter((t) => !keepVisible.has(t.id))].sort(order);
}

// Offered under every purchase whose category you changed.
const ruleAttrs = (t) => `data-make-rule="${esc(t.id)}" data-name="${esc(t.name)}" data-category="${esc(t.category)}" data-key="${esc(t.description_key)}"${t.description_rule ? ` data-pattern="${esc(t.description_rule)}"` : ""}`;

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-make-rule]");
  if (!btn) return;
  const { makeRule: id, name, category, key, pattern } = btn.dataset;
  openRuleDialog({ id, name, category, key, pattern });
});

function openRuleDialog({ id, name, category, key, pattern }) {
  const form = $("#rule-form");
  form.dataset.id = id;
  $("#rule-text").textContent = `Put these in ${category}, past and future. Purchases you changed one by one stay as they are.`;
  // A description rule already decides this purchase, so changing that rule comes first.
  $("#rule-merchant-label").textContent = `${pattern ? "Everything else" : "Everything"} from ${name}`;
  form.scope.value = pattern ? "description" : "merchant";
  $("#rule-pattern").value = pattern || key;
  $("#rule-msg").textContent = "";
  $("#rule-dialog").showModal();
}

// ---------- a row's options menu (the ⋯ button) ----------
// Keeps rows tidy: the everyday control stays in the row, the rest waits here.
// moreMenu() puts a ⋯ button and its items (in a <template>) in the row. The menu
// opens inside the row, so each item's click reaches the same handler a button
// in the row would; items are ordinary buttons with the usual data-* attributes.

const menuItem = (label, attrs, danger = false) =>
  `<button type="button" role="menuitem"${danger ? ' class="danger-link"' : ""} ${attrs}>${esc(label)}</button>`;

const moreMenu = (label, items) =>
  `<span class="more"><button type="button" class="icon-btn" data-more aria-haspopup="menu" aria-expanded="false" aria-label="${esc(label)}">` +
  `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="4" cy="10" r="1.7"/><circle cx="10" cy="10" r="1.7"/><circle cx="16" cy="10" r="1.7"/></svg>` +
  `</button><template>${items.filter(Boolean).join("")}</template></span>`;

let openMenu = null;

function closeMenu({ focus = false } = {}) {
  if (!openMenu) return;
  const { menu, button } = openMenu;
  openMenu = null;
  menu.remove();
  button.setAttribute("aria-expanded", "false");
  if (focus) button.focus();
}

function showMenu(button) {
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = button.nextElementSibling.innerHTML;
  button.parentElement.append(menu);
  button.setAttribute("aria-expanded", "true");
  openMenu = { menu, button };
  placeMenu();
  const entries = [...menu.querySelectorAll("[role=menuitem]")];
  entries[0]?.focus();
  menu.addEventListener("keydown", (e) => {
    const i = entries.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      entries[(i + (e.key === "ArrowDown" ? 1 : entries.length - 1)) % entries.length].focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeMenu({ focus: true });
    } else if (e.key === "Tab") {
      closeMenu();
    }
  });
}

document.addEventListener("click", (e) => {
  const more = e.target.closest("[data-more]");
  if (more) {
    const wasOpen = openMenu?.button === more;
    closeMenu();
    if (!wasOpen) showMenu(more);  // a second click on ⋯ just closes it
    return;
  }
  // A pick has already reached its row's handler; close afterward so that handler
  // still finds the row around the item. A click anywhere else closes it too.
  if (openMenu && (e.target.closest(".menu [role=menuitem]") || !openMenu.menu.contains(e.target))) {
    setTimeout(() => closeMenu());
  }
});
// Fixed to the window, so a scrolling table or a narrow card can't cut it off. It
// follows its button as the page scrolls, and closes once the button is out of sight.
function placeMenu() {
  if (!openMenu) return;
  const { menu, button } = openMenu;
  const r = button.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) return closeMenu();
  const below = r.bottom + menu.offsetHeight + 8 <= innerHeight;
  menu.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - menu.offsetHeight - 4)}px`;
  menu.style.left = `${Math.min(Math.max(8, r.right - menu.offsetWidth), innerWidth - menu.offsetWidth - 8)}px`;
}
window.addEventListener("hashchange", () => closeMenu());
window.addEventListener("resize", () => placeMenu());
window.addEventListener("scroll", () => placeMenu(), true);

// "Show all from X": the Transactions page, searched for that merchant.
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-show-merchant]");
  if (!btn) return;
  txFilters = { month: "", category: "", q: btn.dataset.showMerchant };
  if (location.hash === "#transactions") { keepVisible.clear(); loadTransactions(); }
  else location.hash = "#transactions";
});

$("#rule-pattern").onfocus = () => { $("#rule-form").scope.value = "description"; };
$("#rule-cancel").onclick = () => $("#rule-dialog").close();

$("#rule-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await api("/api/transaction-rule", { method: "POST", body: {
      id: form.dataset.id, pattern: form.scope.value === "description" ? $("#rule-pattern").value : null } });
    $("#rule-dialog").close();
    if ($("#view-review").hidden) {
      loadTransactions();
      refreshStatus();  // making a rule checks it, so the Review count can drop
    } else {
      keepVisible.delete(form.dataset.id);  // done with it, so it goes like ✓ does
      loadReview();
    }
  } catch (err) {
    $("#rule-msg").className = "msg error"; $("#rule-msg").textContent = err.message;
  }
};

function showReviewCount(n) {
  reviewRemaining = n;
  const badge = $("#review-count");
  badge.hidden = !n;
  badge.textContent = n > 99 ? "99+" : n;
}

async function loadReview() {
  loadReimbursements();
  const r = await api(`/api/review?show=${reviewShow}`);
  if (reviewShow === "unchecked") r.items = await withKept(r.items, (a, b) => a.posted - b.posted);
  showReviewCount(r.remaining);
  reviewById = Object.fromEntries(r.items.map((t) => [t.id, t]));
  document.querySelectorAll("[data-review-show]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.reviewShow === reviewShow));
  $("#review-title").textContent = reviewShow === "unchecked" ? "To review" : "Last 60 days";
  $("#review-sub").textContent = r.remaining
    ? `${r.remaining} ${r.remaining === 1 ? "transaction" : "transactions"} not checked yet` : "All caught up";
  $("#review-all").hidden = !r.remaining;
  $("#review-list").innerHTML = r.items.length ? r.items.map(reviewRow).join("")
    : `<div class="empty">${reviewShow === "unchecked"
        ? "Nothing to review. New transactions show up here after each sync."
        : "No transactions in the last 60 days."}</div>`;
}

function reviewRow(t) {
  const options = categoryNames().map((c) => `<option${c === t.category ? " selected" : ""}>${esc(c)}</option>`).join("");
  const id = esc(t.id);
  const after = t.edited ? `<div class="meta review-after">Changed for this purchase</div>` : "";
  const check = t.reviewed
    ? `<button class="link-btn review-done" data-review-undo="${id}" title="Mark as not checked">Checked · Undo</button>`
    : `<button class="btn small secondary review-ok" data-review-ok="${id}" title="The category is right">✓</button>`;
  return `<div class="item review-row${t.reviewed ? " checked" : ""}" data-review-row="${id}">
      ${avatar(t.merchant, t.name)}
      <div class="main">
        <div class="title">${esc(t.name)}${t.pending ? '<span class="pending">pending</span>' : ""}</div>
        <div class="meta">${dayLabel(t.date)} · ${esc(t.account_name)}</div>
        ${noteLine(t)}<div class="meta example">${esc(t.description)}</div>
      </div>
      <div class="amount ${t.amount > 0 ? "positive" : ""}">${t.amount > 0 ? "+" : ""}${money(t.amount)}</div>
      <div class="review-controls">
        ${t.split_part ? splitCategory(t) : `<label class="m-category">${dot(t.category)}<select data-review-cat="${id}" aria-label="Category for ${esc(t.name)}">${options}</select></label>
        ${after}`}
      </div>
      ${check}
      ${moreMenu(`Options for ${t.name}`, [
        ...splitMenu(t),
        t.edited && !t.split_part && menuItem("Make a rule…", ruleAttrs(t)),
        noteMenu(t),
        menuItem(`Rename ${t.name}`, `data-review-rename="${id}"`),
        menuItem(`Show all from ${t.name}`, `data-show-merchant="${esc(t.name)}"`),
      ])}
    </div>`;
}

document.querySelectorAll("[data-review-show]").forEach((btn) => btn.onclick = () => {
  reviewShow = btn.dataset.reviewShow;
  loadReview();
});

$("#review-list").addEventListener("change", async (e) => {
  const sel = e.target.closest("[data-review-cat]");
  if (!sel) return;
  keepVisible.add(sel.dataset.reviewCat);
  await api("/api/transaction-category", { method: "PUT", body: { id: sel.dataset.reviewCat, category: sel.value } });
  loadReview();
});

$("#review-list").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-review-rename]");
  if (!btn) return;
  const t = reviewById[btn.dataset.reviewRename];
  renameMerchantForm(btn.closest(".item").querySelector(".main"),
    { merchant: t.merchant, name: t.name, bankName: t.bank_name }, () => loadReview());
});

$("#review-list").addEventListener("click", async (e) => {
  const ok = e.target.closest("[data-review-ok]");
  const undo = e.target.closest("[data-review-undo]");
  if (ok) {
    const row = ok.closest("[data-review-row]");
    if (reviewShow === "unchecked") row.remove();  // gone right away; the reload confirms it
    await api("/api/review", { method: "POST", body: { ids: [ok.dataset.reviewOk] } });
  } else if (undo) {
    keepVisible.delete(undo.dataset.reviewUndo);
    await api("/api/review", { method: "POST", body: { ids: [undo.dataset.reviewUndo], reviewed: false } });
  } else return;
  loadReview();
});

$("#review-all").onclick = async () => {
  const n = reviewRemaining;
  if (n > 20 && !confirm(`Mark all ${n} as checked? Their categories stay as they are.`)) return;
  await api("/api/review", { method: "POST", body: { all_unchecked: true } });
  keepVisible.clear();
  loadReview();
};

// ---------- splits ----------
// One transaction divided into parts with their own categories. A split shows
// as one row per part, with ids like "<transaction id>#2".

const NOT_SPENDING = new Set(["Income", "Transfers", "Credit Card Payments", "Investments", "Reimbursements"]);

// A part's category, which is changed from the split, not a dropdown.
const splitCategory = (t) =>
  `<span class="rule-cat split-cat">${dot(t.category)}${esc(t.category)}</span>` +
  `<div class="meta tx-edited">Part of a split · ${money(Math.abs(t.whole_amount))} in all</div>`;

const splitMenu = (t) => t.split_part
  ? [menuItem("Edit split…", `data-split-edit="${esc(t.tx_id)}"`),
     menuItem("Undo split", `data-split-undo="${esc(t.tx_id)}"`, true)]
  : [menuItem("Split…", `data-split-edit="${esc(t.id)}"`)];

let splitTx = null;  // the transaction in the split dialog
let splitDone = null;  // what to reload after saving

function splitPartRow(amount = "", category = "") {
  const options = categoryNames().map((c) => `<option${c === category ? " selected" : ""}>${esc(c)}</option>`).join("");
  return `<div class="split-part row">
    <input type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${amount === "" ? "" : Number(amount).toFixed(2)}" aria-label="Amount">
    <select aria-label="Category">${options}</select>
    <button type="button" class="link-btn" data-split-remove aria-label="Remove this part">Remove</button>
  </div>`;
}

function updateSplitLeft() {
  const whole = Math.round(Math.abs(splitTx.amount) * 100);
  const sum = [...document.querySelectorAll("#split-parts input")].reduce((n, i) => n + Math.round((+i.value || 0) * 100), 0);
  const left = (whole - sum) / 100;
  $("#split-left").textContent = left === 0 ? "Adds up" : left > 0 ? `${money(left)} left` : `${money(-left)} too much`;
  $("#split-left").className = left === 0 ? "muted positive" : "muted";
}

async function openSplit(id, done) {
  splitTx = await api(`/api/transaction-split?id=${encodeURIComponent(id)}`);
  splitDone = done;
  const whole = Math.abs(splitTx.amount);
  $("#split-text").innerHTML = `<b>${esc(splitTx.name)}</b> · ${dayLabel(splitTx.date)} · ${money(splitTx.amount)}<br><span class="muted">${esc(splitTx.description)}</span>`;
  const parts = splitTx.parts.length ? splitTx.parts
    : [{ amount: whole, category: splitTx.category }, { amount: "", category: splitTx.amount > 0 ? "Income" : "Other" }];
  $("#split-parts").innerHTML = parts.map((p) => splitPartRow(p.amount, p.category)).join("");
  $("#split-undo").hidden = !splitTx.parts.length;
  $("#split-msg").textContent = "";
  updateSplitLeft();
  $("#split-dialog").showModal();
}

$("#split-add").onclick = () => {
  $("#split-parts").insertAdjacentHTML("beforeend", splitPartRow("", splitTx.amount > 0 ? "Income" : "Other"));
  updateSplitLeft();
};
$("#split-parts").addEventListener("input", updateSplitLeft);
$("#split-parts").addEventListener("click", (e) => {
  if (!e.target.closest("[data-split-remove]")) return;
  e.target.closest(".split-part").remove();
  updateSplitLeft();
});
$("#split-cancel").onclick = () => $("#split-dialog").close();
$("#split-undo").onclick = async () => {
  await api(`/api/transaction-split?id=${encodeURIComponent(splitTx.id)}`, { method: "DELETE" });
  $("#split-dialog").close();
  splitDone?.();
};
$("#split-form").onsubmit = async (e) => {
  e.preventDefault();
  const parts = [...document.querySelectorAll("#split-parts .split-part")].map((row) => ({
    amount: +row.querySelector("input").value || 0, category: row.querySelector("select").value }));
  try {
    await api("/api/transaction-split", { method: "PUT", body: { id: splitTx.id, parts } });
    $("#split-dialog").close();
    splitDone?.();
    refreshStatus();  // splitting checks it, so the Review count can drop
  } catch (err) {
    $("#split-msg").className = "msg error"; $("#split-msg").textContent = err.message;
  }
};

// The split items in any ⋯ menu, wherever the row is.
document.addEventListener("click", async (e) => {
  const edit = e.target.closest("[data-split-edit]");
  const undo = e.target.closest("[data-split-undo]");
  if (!edit && !undo) return;
  const reload = () => ($("#view-review").hidden ? ($("#view-rules").hidden ? loadTransactions() : loadRules()) : loadReview());
  if (edit) return openSplit(edit.dataset.splitEdit, reload);
  await api(`/api/transaction-split?id=${encodeURIComponent(undo.dataset.splitUndo)}`, { method: "DELETE" });
  reload();
});

// ---------- your own descriptions ----------
// Shown above the bank's wording, for just that transaction. Categories and
// rules still go by the bank's.

const noteLine = (t) => t.note ? `<div class="tx-note">${esc(t.note)}</div>` : "";
const noteMenu = (t) => menuItem(t.note ? "Edit description…" : "Add description…", `data-note-edit="${esc(t.id)}"`);
let noteTx = null;  // the transaction in the description dialog

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-note-edit]");
  if (!btn) return;
  noteTx = ($("#view-review").hidden ? txById : reviewById)[btn.dataset.noteEdit];
  $("#note-text").innerHTML = `<b>${esc(noteTx.name)}</b> · ${dayLabel(noteTx.date)} · ${money(noteTx.whole_amount)}<br><span class="muted">${esc(noteTx.description)}</span>`;
  $("#note-input").value = noteTx.note || "";
  $("#note-msg").textContent = "";
  $("#note-dialog").showModal();
  $("#note-input").focus();
});
$("#note-cancel").onclick = () => $("#note-dialog").close();
$("#note-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/api/transaction-note", { method: "PUT", body: { id: noteTx.id, note: $("#note-input").value } });
    $("#note-dialog").close();
    $("#view-review").hidden ? loadTransactions() : loadReview();
  } catch (err) {
    $("#note-msg").className = "msg error"; $("#note-msg").textContent = err.message;
  }
};

// ---------- reimbursements to sort ----------
// Money from payment apps counts as income and waits here until you say
// whether it was pay or someone paying you back.

async function loadReimbursements() {
  const r = await api("/api/reimbursements");
  $("#reimb-card").hidden = !r.items.length;
  if (!r.items.length) return;
  $("#reimb-sub").textContent = `${r.items.length} ${r.items.length === 1 ? "deposit" : "deposits"} · ` +
    `${money(r.total)} counted as income for now`;
  const spending = categoryNames().filter((c) => !NOT_SPENDING.has(c));
  const choices = `<option value="" selected disabled>What was it?</option>` +
    `<optgroup label="Paid me back for">${spending.map((c) => `<option>${esc(c)}</option>`).join("")}</optgroup>` +
    `<optgroup label="Not for one purchase"><option value="Income">Keep as income (pay, sales)</option>` +
    `<option value="Reimbursements">Reimbursement (not income or spending)</option></optgroup>`;
  $("#reimb-list").innerHTML = r.items.map((t) => `<div class="item reimb-row">
      ${avatar(t.merchant, t.name)}
      <div class="main">
        <div class="title">${esc(t.name)}</div>
        <div class="meta">${dayLabel(t.date)} · ${esc(t.account_name)}</div>
        ${t.hints.length ? `<div class="meta reimb-hints">Before it: ${t.hints.map((h) =>
          `${esc(h.name)} ${money(-h.amount)} <span class="muted">(${esc(h.category)}, ${dayLabel(h.date)})</span>`).join(" · ")}</div>` : ""}
      </div>
      <div class="amount positive">+${money(t.amount)}</div>
      <div class="reimb-controls">
        <select data-reimb-cat="${esc(t.id)}" aria-label="What ${money(t.amount)} on ${dayLabel(t.date)} was">${choices}</select>
        <button type="button" class="btn small secondary" data-split-edit="${esc(t.id)}">Split</button>
      </div>
    </div>`).join("");
}

$("#reimb-list").addEventListener("change", async (e) => {
  const sel = e.target.closest("[data-reimb-cat]");
  if (!sel) return;
  await api("/api/transaction-category", { method: "PUT", body: { id: sel.dataset.reimbCat, category: sel.value } });
  loadReview();
  refreshStatus();
});

// ---------- subscriptions ----------

async function loadSubscriptions() {
  const subs = await api("/api/subscriptions");
  const active = subs.items.filter((s) => s.active && !s.ignored);
  const activeSubs = active.filter((s) => s.kind === "subscription");
  const activeBills = active.filter((s) => s.kind === "bill");
  const inactive = subs.items.filter((s) => !s.active && !s.ignored);
  const ignored = subs.items.filter((s) => s.ignored);
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"} · per month`;

  $("#s-monthly").textContent = money(subs.subscriptions_monthly);
  $("#s-count").textContent = count(activeSubs.length, "subscription");
  $("#b-monthly").textContent = money(subs.bills_monthly);
  $("#b-count").textContent = count(activeBills.length, "bill");
  $("#s-yearly").textContent = fmt0.format(subs.yearly_total);

  manualItems = Object.fromEntries(subs.items.filter((s) => s.manual_id).map((s) => [s.manual_id, s]));
  subItems = Object.fromEntries(subs.items.map((s) => [s.key, s]));
  const row = (s, action, label) => {
    if (s.manual_id) return manualRow(s);
    const badge = s.previous_amount != null
      ? `<span class="badge">${s.amount > s.previous_amount ? "▲ Price up" : "▼ Price down"} from ${money(s.previous_amount)}</span>` : "";
    const meta = s.active
      ? `${s.cadence} · next ${dayLabel(s.next_date)}`
      : `${s.cadence} · last charged ${dayLabel(s.last_date)}`;
    const options = categoryNames().map((c) => `<option${c === s.category ? " selected" : ""}>${esc(c)}</option>`).join("");
    const select = `<select data-sub-merchant="${esc(s.merchant)}"${s.description_rule ? ` data-pattern="${esc(s.description_rule)}" title="Set by a rule for descriptions containing “${esc(s.description_rule)}”"` : ""} aria-label="Category for ${esc(s.name)}">${options}</select>`;
    const other = s.kind === "bill" ? "subscription" : "bill";
    const menu = moreMenu(`Options for ${s.name}`, [
      menuItem("Rename", `data-sub-rename="${esc(s.key)}"`),
      s.active && !s.ignored && menuItem(`Move to ${other}s`, `data-sub-kind="${other}" data-key="${esc(s.key)}"`),
      menuItem(label, `data-sub-action="${action}" data-key="${esc(s.key)}"`),
      menuItem("Show its charges", `data-show-merchant="${esc(s.merchant_name)}"`),
      menuItem("Delete", `data-sub-action="delete" data-key="${esc(s.key)}"`, true),
    ]);
    // Renamed: say which merchant it's from, since that's how it shows in transactions.
    return itemHTML({
      title: s.name, meta: s.name !== s.merchant_name ? `${s.merchant_name} · ${meta}` : meta, amount: money(s.amount),
      amountMeta: s.cadence === "monthly" ? "" : `${money(s.monthly_cost)}/mo`,
      extra: badge, category: s.category, merchant: s.merchant,
      actions: `<div class="sub-controls">${select}${menu}</div>`,
    });
  };
  const fill = (el, list, action, label, empty) =>
    ($(el).innerHTML = list.length ? list.map((s) => row(s, action, label)).join("") : `<div class="empty">${empty}</div>`);

  fill("#subs-active", activeSubs, "ignore", "Hide", "No subscriptions found yet. They show up after 2 to 3 charges.");
  fill("#bills-active", activeBills, "ignore", "Hide", "No bills found yet. Rent and utilities show up here after 2 to 3 charges.");
  fill("#subs-inactive", inactive, "ignore", "Hide", "Nothing here.");
  fill("#subs-ignored", ignored, "restore", "Restore", "Nothing hidden.");
  $("#subs-delete-hidden").hidden = !ignored.length;
}

// ---------- subscriptions and bills you add yourself ----------
// For ones Penny can't find on its own, like several subscriptions billed through Apple.

let manualItems = {};  // manual_id -> item, from the last load
let subItems = {};     // key -> every item, from the last load

// Renaming one Penny found names just that subscription, not its merchant.
$("#view-subscriptions").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-sub-rename]");
  if (!btn) return;
  const s = subItems[btn.dataset.subRename];
  renameForm(btn.closest(".item").querySelector(".main"), {
    name: s.name, placeholder: s.merchant_name,
    save: (name) => api("/api/subscriptions/name", { method: "PUT", body: { key: s.key, name } }),
  }, () => loadSubscriptions());
});

function manualRow(s) {
  return itemHTML({
    title: s.name, meta: `${s.cadence} · next ${dayLabel(s.next_date)}`, amount: money(s.amount),
    amountMeta: s.cadence === "monthly" ? "" : `${money(s.monthly_cost)}/mo`,
    extra: `<span class="rule-tag">Added by you</span>`, category: s.category,
    actions: moreMenu(`Options for ${s.name}`, [
      menuItem("Edit", `data-manual-edit="${s.manual_id}"`),
      menuItem("Delete", `data-manual-delete="${s.manual_id}"`, true),
    ]),
  });
}

function openManualDialog(kind, item = null) {
  const form = $("#manual-form");
  form.reset();
  form.category.innerHTML = categoryNames().map((c) => `<option>${esc(c)}</option>`).join("");
  form.dataset.id = item?.manual_id ?? "";
  $("#manual-title").textContent = item ? `Edit ${item.name}` : `Add a ${kind}`;
  $("#manual-save").textContent = item ? "Save" : "Add";
  $("#manual-msg").textContent = "";
  if (item) {
    form.name.value = item.name;
    form.amount.value = item.amount.toFixed(2);
    form.cadence.value = item.cadence;
    form.next_date.value = item.next_date;
    form.category.value = item.category;
    form.kind.value = item.kind;
  } else {
    const guess = kind === "bill" ? "Utilities & Bills" : "Subscriptions";
    if (categoryNames().includes(guess)) form.category.value = guess;
    form.cadence.value = "monthly";
    form.kind.value = kind;
  }
  $("#manual-dialog").showModal();
  form.name.focus();
}

$("#manual-cancel").onclick = () => $("#manual-dialog").close();

$("#manual-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target, id = form.dataset.id;
  const body = { name: form.name.value, amount: Number(form.amount.value), cadence: form.cadence.value,
                 next_date: form.next_date.value, category: form.category.value, kind: form.kind.value };
  try {
    await api(id ? `/api/subscriptions/manual/${id}` : "/api/subscriptions/manual", { method: id ? "PUT" : "POST", body });
    $("#manual-dialog").close();
    loadSubscriptions();
  } catch (err) {
    $("#manual-msg").className = "msg error"; $("#manual-msg").textContent = err.message;
  }
};

$("#view-subscriptions").addEventListener("click", async (e) => {
  const add = e.target.closest("[data-manual-add]");
  const edit = e.target.closest("[data-manual-edit]");
  const del = e.target.closest("[data-manual-delete]");
  if (add) openManualDialog(add.dataset.manualAdd);
  else if (edit) openManualDialog(null, manualItems[edit.dataset.manualEdit]);
  else if (del) {
    const item = manualItems[del.dataset.manualDelete];
    if (!confirm(`Delete ${item.name}? Your transactions aren't affected.`)) return;
    await api(`/api/subscriptions/manual/${item.manual_id}`, { method: "DELETE" });
    loadSubscriptions();
  }
});

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-sub-action]");
  if (!btn) return;
  const action = btn.dataset.subAction;
  if (action === "delete" && !confirm(`Delete ${subItems[btn.dataset.key]?.name ?? "this"}? It won't show on this page again, ` +
      "even when new charges come in. Your transactions aren't affected, and you can bring it back from the Rules page.")) return;
  await api("/api/subscriptions/override", {
    method: "POST",
    body: { merchant: btn.dataset.key, status: { ignore: "ignored", delete: "deleted" }[action] ?? null },
  });
  loadSubscriptions();
});

$("#subs-delete-hidden").onclick = async () => {
  const n = Object.values(subItems).filter((s) => s.ignored).length;
  if (!confirm(`Delete all ${n} hidden? They won't show on this page again. Your transactions aren't affected, ` +
      "and you can bring any of them back from the Rules page.")) return;
  await api("/api/subscriptions/delete-hidden", { method: "POST" });
  loadSubscriptions();
};

$("#view-subscriptions").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-sub-kind]");
  if (!btn) return;
  await api("/api/subscriptions/kind", { method: "PUT", body: { key: btn.dataset.key, kind: btn.dataset.subKind } });
  loadSubscriptions();
});

$("#view-subscriptions").addEventListener("change", async (e) => {
  const sel = e.target.closest("select[data-sub-merchant]");
  if (!sel) return;
  const { subMerchant: merchant, pattern } = sel.dataset;
  // Same as the transactions list: a category set by a description rule changes that rule.
  if (pattern) {
    await api("/api/description-rules", { method: "PUT", body: { merchant, pattern, category: sel.value } });
  } else {
    await api("/api/merchant-rules", { method: "PUT", body: { merchant, category: sel.value } });
  }
  loadSubscriptions();
});

// ---------- transactions ----------

let txFilters = { month: "", category: "", q: "" };
let searchTimer;

async function loadTransactions() {
  const monthSel = $("#tx-month"), catSel = $("#tx-category");
  // Rebuilt every time, since imports and syncs can add months.
  const p = await api("/api/periods");
  monthSel.innerHTML = `<option value="">All dates</option>` + p.years.map((y) =>
    `<optgroup label="${y}"><option value="${y}">All of ${y}</option>` +
    p.months.filter((m) => m.startsWith(y)).map((m) => `<option value="${m}">${monthLabel(m, "long")}</option>`).join("") +
    `</optgroup>`).join("");
  // Rebuilt every time, since categories can be added or deleted.
  catSel.innerHTML = `<option value="">All categories</option>` +
    categoryNames().map((c) => `<option>${esc(c)}</option>`).join("");
  if (!categoryNames().includes(txFilters.category)) txFilters.category = "";
  monthSel.value = txFilters.month;
  catSel.value = txFilters.category;
  $("#tx-search").value = txFilters.q;

  const params = new URLSearchParams(Object.entries(txFilters).filter(([, v]) => v));
  const rows = await withKept(await api(`/api/transactions?${params}`), (a, b) => b.posted - a.posted);
  const catOptions = (current) => categoryNames().map((c) => `<option${c === current ? " selected" : ""}>${esc(c)}</option>`).join("");
  txById = Object.fromEntries(rows.map((t) => [t.id, t]));
  $("#tx-body").innerHTML = rows.length
    ? rows.map((t) => `<tr>
        <td>${dayLabel(t.date)}</td>
        <td class="desc"><div class="tx-merchant">${avatar(t.merchant, t.name, "avatar small")}<div class="tx-name">${esc(t.name)}${t.pending ? '<span class="pending">pending</span>' : ""}${noteLine(t)}<div class="meta">${esc(t.description)}</div></div></div></td>
        <td class="cat">${t.split_part ? splitCategory(t) : `${dot(t.category)}<select data-tx-id="${esc(t.id)}" aria-label="Category">${catOptions(t.category)}</select>${t.edited
          ? `<div class="meta tx-edited" title="Changed for just this purchase. ⋯ has Make a rule and Reset.">Just this one</div>` : ""}`}</td>
        <td class="muted">${esc(t.account_name)}</td>
        <td class="num ${t.amount > 0 ? "positive" : ""}">${t.amount > 0 ? "+" : ""}${money(t.amount)}</td>
        <td class="tx-more">${moreMenu(`Options for ${t.name}, ${dayLabel(t.date)}`, [
          noteMenu(t),
          menuItem(`Rename ${t.name}`, `data-tx-rename="${esc(t.id)}"`),
          ...splitMenu(t),
          t.edited && !t.split_part && menuItem("Make a rule…", ruleAttrs(t)),
          t.edited && !t.split_part && menuItem(`Reset to ${t.default_category}`, `data-tx-reset="${esc(t.id)}"`),
          menuItem(`Show all from ${t.name}`, `data-show-merchant="${esc(t.name)}"`),
        ])}</td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="empty">No transactions match.</td></tr>`;
}

const setTxFilter = (name, value) => { txFilters[name] = value; keepVisible.clear(); loadTransactions(); };
$("#tx-month").onchange = (e) => setTxFilter("month", e.target.value);
$("#tx-category").onchange = (e) => setTxFilter("category", e.target.value);
$("#tx-search").oninput = (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setTxFilter("q", e.target.value), 250);
};
// The dropdown changes just that purchase. A merchant's default category is set
// on the Merchants page, or from an edited purchase with "Make a rule".
$("#tx-body").addEventListener("change", async (e) => {
  if (!e.target.matches("select[data-tx-id]")) return;
  keepVisible.add(e.target.dataset.txId);
  await api("/api/transaction-category", { method: "PUT", body: { id: e.target.dataset.txId, category: e.target.value } });
  loadTransactions();
  refreshStatus();  // choosing a category checks it, so the Review count drops
});
let txById = {};  // the rows on screen, by id

$("#tx-body").addEventListener("click", async (e) => {
  const rename = e.target.closest("[data-tx-rename]");
  const reset = e.target.closest("[data-tx-reset]");
  if (rename) {
    // Renames the merchant, so every purchase from it changes, not just this row.
    const t = txById[rename.dataset.txRename];
    renameMerchantForm(rename.closest("tr").querySelector(".tx-name"),
      { merchant: t.merchant, name: t.name, bankName: t.bank_name }, () => loadTransactions());
  } else if (reset) {
    await api(`/api/transaction-category?id=${encodeURIComponent(reset.dataset.txReset)}`, { method: "DELETE" });
    loadTransactions();
  }
});

// ---------- rules ----------
// Every rule in one place, each with what it reaches, so one catching the wrong
// transactions (a name given to two different merchants) is easy to spot.

let ruleData = null;

async function loadRules() {
  [ruleData] = await Promise.all([api("/api/rules"), refreshCategories()]);
  renderRules();
}

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const catTag = (cat) => `<span class="rule-cat">${dot(cat)}${esc(cat)}</span>`;
// "28 Transfers, 3 Reimbursements"
const catMix = (cats) => cats.map((c) => `${c.count} ${esc(c.category)}`).join(", ");

// What a merchant-wide rule reaches: how many, which categories, and some of the bank's wording.
function reachMeta(r) {
  const lines = [`<div class="meta">${plural(r.count, "transaction")}${r.categories.length
    ? ` · now in ${catMix(r.categories)}` : ""}</div>`];
  if (r.mixed) lines.push(`<div class="meta">Penny would file them as ${catMix(r.auto_categories)} on its own</div>`);
  if (r.examples?.length) {
    const more = r.descriptions > r.examples.length ? ` and ${plural(r.descriptions - r.examples.length, "other description")}` : "";
    lines.push(`<div class="meta example">${r.examples.map(esc).join(" · ")}${more}</div>`);
  }
  return lines.join("");
}

function ruleRow({ title, meta = "", search, menu, mixed = false }) {
  return `<div class="item rule-row" data-rule-search="${esc(search.toLowerCase())}">
    <div class="main"><div class="title">${title}${mixed ? '<span class="badge">Mixed</span>' : ""}</div>${meta}</div>
    ${menu}
  </div>`;
}

function renderRules() {
  const d = ruleData;
  const showTx = (r) => menuItem("Show its transactions", `data-show-merchant="${esc(r.name)}"`);
  const nameRow = (r) => ruleRow({
    title: `${esc(r.bank_name)} <span class="muted">shown as</span> ${esc(r.rule_name)}`,
    meta: reachMeta(r), mixed: r.mixed, search: `${r.bank_name} ${r.rule_name} ${r.examples.join(" ")}`,
    menu: moreMenu(`Options for the name ${r.rule_name}`, [
      showTx(r), menuItem(`Go back to “${r.bank_name}”`, `data-rule-undo="name" data-merchant="${esc(r.merchant)}"`, true)]),
  });
  const categoryRow = (r) => ruleRow({
    title: `${esc(r.name)} ${catTag(r.rule_category)}`,
    meta: reachMeta(r), mixed: r.mixed, search: `${r.name} ${r.rule_category} ${r.examples.join(" ")}`,
    menu: moreMenu(`Options for ${r.name}'s rule`, [
      showTx(r), menuItem("Remove rule", `data-rule-undo="category" data-merchant="${esc(r.merchant)}"`, true)]),
  });
  const combinedRow = (r) => ruleRow({
    title: `${esc(r.alias_name)} <span class="muted">counted as</span> ${esc(r.into_name)}`,
    meta: `<div class="meta">${plural(r.count, "transaction")} from ${esc(r.alias_name)}</div>`,
    mixed: r.mixed, search: `${r.alias_name} ${r.into_name}`,
    menu: moreMenu(`Options for ${r.alias_name}`, [
      menuItem(`Show all from ${r.into_name}`, `data-show-merchant="${esc(r.into_name)}"`),
      menuItem(`Separate ${r.alias_name}`, `data-rule-undo="combine" data-alias="${esc(r.alias)}"`, true)]),
  });

  const sub = d.subscriptions;
  const groups = [
    { title: "Merchant names", hint: "Your names for merchants. One name covers everything Penny groups under that merchant.",
      rows: d.names.map(nameRow) },
    { title: "Merchant categories", hint: "Every transaction from the merchant goes in this category, unless a description rule or a single change says otherwise.",
      rows: d.merchant_categories.map(categoryRow) },
    { title: "Description rules", hint: "A merchant's transactions whose description contains these words.",
      rows: d.description_categories.map((r) => ruleRow({
        title: `${esc(r.name)}: <span class="rule-pattern">${esc(r.pattern)}</span> ${catTag(r.rule_category)}`,
        meta: `<div class="meta">${plural(r.count, "transaction")}</div>`,
        search: `${r.name} ${r.pattern} ${r.rule_category}`,
        menu: moreMenu(`Options for ${r.name}: ${r.pattern}`, [
          showTx(r), menuItem("Remove rule", `data-rule-undo="description" data-merchant="${esc(r.merchant)}" data-pattern="${esc(r.pattern)}"`, true)]),
      })) },
    { title: "Combined merchants", hint: "Merchants you combined, counted as one.", rows: d.combined.map(combinedRow) },
    { title: "Single transactions", hint: "Purchases you moved to another category on their own.",
      rows: d.transaction_categories.map((t) => ruleRow({
        title: `${esc(t.name)} ${catTag(t.category)}`,
        meta: `<div class="meta">${dayLabel(t.date)} · ${money(t.amount)} · ${esc(t.account_name)} · otherwise ${esc(t.default_category)}</div>
               <div class="meta example">${esc(t.description)}</div>`,
        search: `${t.name} ${t.category} ${t.description}`,
        menu: moreMenu(`Options for ${t.name} on ${dayLabel(t.date)}`, [
          showTx(t), menuItem(`Back to ${t.default_category}`, `data-rule-undo="transaction" data-id="${esc(t.id)}"`, true)]),
      })) },
    { title: "Split transactions", hint: "Transactions you divided into parts with their own categories.",
      rows: d.splits.map((t) => ruleRow({
        title: `${esc(t.name)} <span class="muted">split into</span> ${t.parts.map((p) => `${money(Math.abs(p.amount))} ${catTag(p.category)}`).join(" ")}`,
        meta: `<div class="meta">${dayLabel(t.date)} · ${money(t.amount)} · ${esc(t.account_name)}</div>
               <div class="meta example">${esc(t.description)}</div>`,
        search: `${t.name} ${t.description} ${t.parts.map((p) => p.category).join(" ")}`,
        menu: moreMenu(`Options for the split of ${t.name} on ${dayLabel(t.date)}`, [
          menuItem("Edit split…", `data-split-edit="${esc(t.id)}"`),
          menuItem("Undo split", `data-split-undo="${esc(t.id)}"`, true)]),
      })) },
    { title: "Subscriptions", hint: "Changes you made on the Subscriptions page, including ones you hid or deleted.",
      rows: [
        ...sub.hidden.map((s) => ruleRow({
          title: `${esc(s.label)} <span class="muted">${s.status === "deleted" ? "deleted" : "hidden"}</span>`,
          search: `${s.label} ${s.status === "deleted" ? "deleted" : "hidden"}`,
          menu: moreMenu(`Options for ${s.label}`, [menuItem(s.status === "deleted" ? "Bring it back" : "Show it again",
                                                           `data-rule-undo="hidden" data-key="${esc(s.key)}"`, true)]),
        })),
        ...sub.names.map((s) => ruleRow({
          title: `${esc(s.label)} <span class="muted">named</span> ${esc(s.name)}`, search: `${s.label} ${s.name}`,
          menu: moreMenu(`Options for ${s.name}`, [menuItem("Remove name", `data-rule-undo="recurring-name" data-key="${esc(s.key)}"`, true)]),
        })),
        ...sub.kinds.map((s) => ruleRow({
          title: `${esc(s.label)} <span class="muted">counted as a</span> ${s.kind === "bill" ? "bill" : "subscription"}`,
          search: `${s.label} ${s.kind}`, menu: moreMenu(`Options for ${s.label}`, [menuItem("Open Subscriptions", `data-rule-go="subscriptions"`)]),
        })),
        ...sub.added.map((s) => ruleRow({
          title: `${esc(s.name)} <span class="muted">added by you</span>`, search: `${s.name} added`,
          menu: moreMenu(`Options for ${s.name}`, [menuItem("Open Subscriptions", `data-rule-go="subscriptions"`)]),
        })),
      ] },
    { title: "Renamed categories", hint: "Transactions Penny would file under the old name go in the new one.",
      rows: d.category_renames.map((c) => ruleRow({
        title: `${esc(c.old_name)} <span class="muted">is now</span> ${esc(c.new_name)}`, search: `${c.old_name} ${c.new_name}`,
        menu: moreMenu(`Options for ${c.new_name}`, [menuItem("Open categories in Settings", `data-rule-go="settings/categories"`)]),
      })) },
  ];

  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  $("#rules-summary").textContent = plural(total, "rule");
  // One row per merchant, even when several of its rules reach the same mix.
  const seen = new Set();
  const once = (r) => !seen.has(r.merchant) && seen.add(r.merchant);
  const flagged = [...d.names.filter((r) => r.mixed && once(r)).map(nameRow),
                   ...d.merchant_categories.filter((r) => r.mixed && once(r)).map(categoryRow),
                   ...d.combined.filter((r) => r.mixed && once(r)).map(combinedRow)];
  $("#rules-check").hidden = !flagged.length;
  $("#rules-check-rows").innerHTML = flagged.join("");
  $("#rules-groups").innerHTML = groups.filter((g) => g.rows.length).map((g) => `
    <div class="card rules-group">
      <div class="card-head"><h2>${g.title}</h2><span class="muted" data-rules-count>${plural(g.rows.length, "rule")}</span></div>
      <p class="muted hint">${g.hint}</p>
      <div class="list">${g.rows.join("")}</div>
      <div class="empty" data-rules-none hidden>None match your search.</div>
    </div>`).join("") || `<div class="card"><div class="empty">You haven't made any rules yet.</div></div>`;
  filterRules();
}

function filterRules() {
  const q = $("#rules-search").value.trim().toLowerCase();
  for (const card of document.querySelectorAll("#rules-groups .rules-group, #rules-check")) {
    const rows = [...card.querySelectorAll(".rule-row")];
    rows.forEach((r) => (r.hidden = !!q && !r.dataset.ruleSearch.includes(q)));
    const shown = rows.filter((r) => !r.hidden).length;
    const none = card.querySelector("[data-rules-none]");
    if (none) none.hidden = shown > 0;
    const count = card.querySelector("[data-rules-count]");
    if (count) count.textContent = q ? `${shown} of ${plural(rows.length, "rule")}` : plural(rows.length, "rule");
  }
}
$("#rules-search").oninput = filterRules;

$("#view-rules").addEventListener("click", async (e) => {
  const go = e.target.closest("[data-rule-go]");
  if (go) { location.hash = `#${go.dataset.ruleGo}`; return; }
  const btn = e.target.closest("[data-rule-undo]");
  if (!btn) return;
  const { merchant, pattern, alias, id, key } = btn.dataset;
  const q = (params) => new URLSearchParams(params).toString();
  const undo = {
    name: () => api("/api/merchants/name", { method: "PUT", body: { merchant, name: "" } }),
    category: () => api(`/api/merchant-rules?${q({ merchant })}`, { method: "DELETE" }),
    description: () => api(`/api/description-rules?${q({ merchant, pattern })}`, { method: "DELETE" }),
    combine: () => api(`/api/merchants/combine?${q({ alias })}`, { method: "DELETE" }),
    transaction: () => api(`/api/transaction-category?${q({ id })}`, { method: "DELETE" }),
    hidden: () => api("/api/subscriptions/override", { method: "POST", body: { merchant: key, status: null } }),
    "recurring-name": () => api("/api/subscriptions/name", { method: "PUT", body: { key, name: "" } }),
  }[btn.dataset.ruleUndo];
  try {
    await undo();
  } catch (err) {
    alert(err.message);
  }
  loadRules();
});

// ---------- merchants ----------

let merchantRows = [];
let logoTarget = null;  // merchant whose picture is being picked

async function loadMerchants() {
  [merchantRows] = await Promise.all([api("/api/merchants"), refreshLogos(),
    ...[...openDescriptions].map(loadDescriptions)]);
  renderMerchants();
}

function renderMerchants() {
  const q = $("#m-search").value.trim().toLowerCase();
  const filter = $("#m-filter").value;
  const rows = merchantRows.filter((m) =>
    (!q || m.name.toLowerCase().includes(q) || m.example.toLowerCase().includes(q)) &&
    (filter !== "rules" || m.rule_category) &&
    (filter !== "logos" || logos[m.merchant]));

  $("#merchant-rows").innerHTML = rows.length ? rows.map((m) => {
    const key = esc(m.merchant);
    const effective = m.rule_category || m.auto_category;
    const options = `<option value="">Automatic (${esc(m.auto_category)})</option>` +
      categoryNames().map((c) => `<option value="${esc(c)}"${c === m.rule_category ? " selected" : ""}>${esc(c)}</option>`).join("");
    const hasLogo = !!logos[m.merchant];
    const open = openDescriptions.has(m.merchant);
    const descTag = m.description_rules
      ? `<span class="rule-tag">${m.description_rules} description ${m.description_rules === 1 ? "rule" : "rules"}</span>` : "";
    const menu = moreMenu(`Options for ${m.name}`, [
      menuItem("Rename", `data-rename-merchant="${key}"`),
      (m.variants > 1 || m.description_rules) &&
        menuItem(`${open ? "Hide" : "Show"} its ${m.variants} descriptions`, `data-desc-toggle="${key}"`),
      menuItem("Combine with…", `data-combine="${key}"`),
      ...m.combined.map((c) => menuItem(`Separate ${c.name}`, `data-split="${esc(c.merchant)}"`)),
      menuItem(hasLogo ? "Change picture" : "Add picture", `data-logo-pick="${key}"`),
      hasLogo && menuItem("Remove picture", `data-logo-remove="${key}"`),
      menuItem("Show its transactions", `data-show-merchant="${esc(m.name)}"`),
    ]);
    return `<div class="item merchant-row">
      <button class="avatar-btn" data-logo-pick="${key}" title="${hasLogo ? "Change" : "Add"} picture for ${esc(m.name)}">${avatar(m.merchant, m.name)}</button>
      <div class="main">
        <div class="title">${esc(m.name)}${m.rule_category ? '<span class="rule-tag">Rule</span>' : ""}${descTag}</div>
        <div class="meta">${m.count} ${m.count === 1 ? "transaction" : "transactions"} · ${money(m.spent)} spent · last ${dayLabel(m.last_date)}</div>${m.name !== m.bank_name ? `
        <div class="meta">Renamed from “${esc(m.bank_name)}”</div>` : ""}
        <div class="meta example">${esc(m.example)}</div>${m.combined.length ? `
        <div class="meta combined">Includes ${m.combined.map((c) => esc(c.name)).join(", ")}</div>` : ""}
      </div>
      <div class="m-controls">
        <label class="m-category">${dot(effective)}<select data-rule-merchant="${key}" aria-label="Category for ${esc(m.name)}">${options}</select></label>
        ${menu}
      </div>
    </div>${open ? `<div class="m-descriptions" data-desc-panel="${key}">${descriptionPanel(m)}</div>` : ""}`;
  }).join("") : `<div class="empty">No merchants match.</div>`;
}

// Renaming a merchant swaps `box`'s contents for a small form, on the Merchants
// and Transactions pages. Saving a blank name goes back to the one Penny made
// from the bank's wording. `done` redraws the page either way.
function renameMerchantForm(box, { merchant, name, bankName }, done) {
  renameForm(box, { name, placeholder: bankName,
                    save: (value) => api("/api/merchants/name", { method: "PUT", body: { merchant, name: value } }) }, done);
}

// A small inline form for a new name. `save(value)` stores it; `done(saved)` redraws.
function renameForm(box, { name, placeholder, save }, done) {
  box.innerHTML = `<form class="row rename-form">
      <input name="name" value="${esc(name)}" placeholder="${esc(placeholder)}" maxlength="60" aria-label="Name for ${esc(name)}">
      <button class="btn small">Save</button>
      <button type="button" class="link-btn" data-rename-cancel>Cancel</button>
      <p class="msg"></p>
    </form>`;
  const form = box.querySelector("form");
  form.name.focus();
  form.name.select();
  form.querySelector("[data-rename-cancel]").onclick = () => done(false);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await save(form.name.value);
      done(true);
    } catch (err) {
      const msg = form.querySelector(".msg");
      msg.className = "msg error"; msg.textContent = err.message;
    }
  };
}

$("#merchant-rows").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-rename-merchant]");
  if (!btn) return;
  const m = merchantRows.find((r) => r.merchant === btn.dataset.renameMerchant);
  renameMerchantForm(btn.closest(".item").querySelector(".main"), { merchant: m.merchant, name: m.name, bankName: m.bank_name },
    (saved) => saved ? loadMerchants() : renderMerchants());
});

// ---------- a merchant's descriptions & description rules ----------

const openDescriptions = new Set();   // merchants whose descriptions are showing
const descriptionData = new Map();    // merchant -> /api/merchant-descriptions result

async function loadDescriptions(merchant) {
  descriptionData.set(merchant, await api(`/api/merchant-descriptions?merchant=${encodeURIComponent(merchant)}`));
}

// Each different description (numbers ignored) gets its own category choice.
// Choosing one saves a rule for descriptions like that one, which wins over
// the merchant's own category. Broader rules ("contains cashout") can be added below.
function descriptionPanel(m) {
  const data = descriptionData.get(m.merchant);
  if (!data) return `<div class="empty">Loading…</div>`;
  const merchantCategory = m.rule_category || m.auto_category;
  const key = esc(m.merchant);
  const options = (selected) => categoryNames().map((c) => `<option value="${esc(c)}"${c === selected ? " selected" : ""}>${esc(c)}</option>`).join("");
  const rows = data.descriptions.map((d) => {
    const own = d.rule === d.key;
    const fallback = d.rule && !own ? `Rule “${d.rule}” (${d.category})` : `Same as merchant (${merchantCategory})`;
    return `<div class="desc-row">
      <div>
        <div class="desc-text">${dot(d.category)}${esc(d.example)}</div>
        <div class="meta">${d.count} ${d.count === 1 ? "transaction" : "transactions"} · ${money(d.total)} · last ${dayLabel(d.last_date)}</div>
      </div>
      <select data-desc-merchant="${key}" data-desc-key="${esc(d.key)}" aria-label="Category for this description">
        <option value="">${esc(fallback)}</option>${options(own ? d.category : null)}
      </select>
    </div>`;
  }).join("");
  const exact = new Set(data.descriptions.map((d) => d.key));
  const broad = data.rules.filter((r) => !exact.has(r.pattern));
  const broadRows = broad.map((r) => `<div class="desc-row">
      <div class="desc-text">${dot(r.category)}Descriptions containing <span class="rule-pattern">${esc(r.pattern)}</span> → ${esc(r.category)}</div>
      <button class="link-btn danger-link" data-desc-remove="${key}" data-pattern="${esc(r.pattern)}">Remove</button>
    </div>`).join("");
  return `${rows}${broadRows}
    <form class="row" data-desc-add="${key}">
      <input name="pattern" placeholder="Description contains… (e.g. cashout)" aria-label="Description contains" required>
      <select name="category" aria-label="Category">${options(null)}</select>
      <button class="btn small">Add rule</button>
    </form>
    <p class="msg" data-desc-msg="${key}"></p>`;
}

async function refreshDescriptions(merchant) {
  await Promise.all([loadDescriptions(merchant), api("/api/merchants").then((rows) => { merchantRows = rows; })]);
  renderMerchants();
}

$("#merchant-rows").addEventListener("change", async (e) => {
  const sel = e.target.closest("select[data-desc-key]");
  if (!sel) return;
  const merchant = sel.dataset.descMerchant, pattern = sel.dataset.descKey;
  if (sel.value) {
    await api("/api/description-rules", { method: "PUT", body: { merchant, pattern, category: sel.value } });
  } else {
    await api(`/api/description-rules?merchant=${encodeURIComponent(merchant)}&pattern=${encodeURIComponent(pattern)}`, { method: "DELETE" });
  }
  refreshDescriptions(merchant);
});

$("#merchant-rows").addEventListener("submit", async (e) => {
  const form = e.target.closest("form[data-desc-add]");
  if (!form) return;
  e.preventDefault();
  const merchant = form.dataset.descAdd;
  try {
    await api("/api/description-rules", { method: "PUT", body: { merchant, pattern: form.pattern.value, category: form.category.value } });
    refreshDescriptions(merchant);
  } catch (err) {
    const msg = [...document.querySelectorAll("[data-desc-msg]")].find((p) => p.dataset.descMsg === merchant);
    if (msg) { msg.className = "msg error"; msg.textContent = err.message; }
  }
});

$("#m-search").oninput = renderMerchants;
$("#m-filter").onchange = renderMerchants;

$("#merchant-rows").addEventListener("change", async (e) => {
  const sel = e.target.closest("select[data-rule-merchant]");
  if (!sel) return;
  const merchant = sel.dataset.ruleMerchant;
  if (sel.value) {
    await api("/api/merchant-rules", { method: "PUT", body: { merchant, category: sel.value } });
  } else {
    await api(`/api/merchant-rules?merchant=${encodeURIComponent(merchant)}`, { method: "DELETE" });
  }
  loadMerchants();
});

$("#merchant-rows").addEventListener("click", async (e) => {
  const pick = e.target.closest("[data-logo-pick]");
  const remove = e.target.closest("[data-logo-remove]");
  const toggle = e.target.closest("[data-desc-toggle]");
  const removeRule = e.target.closest("[data-desc-remove]");
  const combine = e.target.closest("[data-combine]");
  const split = e.target.closest("[data-split]");
  if (combine) {
    openCombine(combine.dataset.combine);
  } else if (split) {
    await api(`/api/merchants/combine?alias=${encodeURIComponent(split.dataset.split)}`, { method: "DELETE" });
    loadMerchants();
  } else if (toggle) {
    const merchant = toggle.dataset.descToggle;
    if (openDescriptions.delete(merchant)) return renderMerchants();
    openDescriptions.add(merchant);
    renderMerchants();
    await loadDescriptions(merchant);
    renderMerchants();
  } else if (removeRule) {
    const merchant = removeRule.dataset.descRemove;
    await api(`/api/description-rules?merchant=${encodeURIComponent(merchant)}&pattern=${encodeURIComponent(removeRule.dataset.pattern)}`, { method: "DELETE" });
    refreshDescriptions(merchant);
  } else if (pick) {
    logoTarget = pick.dataset.logoPick;
    $("#logo-input").value = "";
    $("#logo-input").click();
  } else if (remove) {
    await api(`/api/merchant-logo?merchant=${encodeURIComponent(remove.dataset.logoRemove)}`, { method: "DELETE" });
    loadMerchants();
  }
});

// ---------- combining merchants ----------
// One payer or seller can show up under several names ("Acme Corp",
// "Acme Payroll"). Combining counts them all as the one you started from.

let combineTarget = null;
const combineChecked = new Set();

function openCombine(merchant) {
  combineTarget = merchantRows.find((m) => m.merchant === merchant);
  combineChecked.clear();
  $("#combine-title").textContent = `Combine with ${combineTarget.name}`;
  $("#combine-text").textContent = `Pick the merchants that are really ${combineTarget.name}. Their transactions will count as ${combineTarget.name}, here and on the dashboard.`;
  $("#combine-msg").textContent = "";
  // Start the search with the first word, which finds most other spellings.
  $("#combine-search").value = combineTarget.name.split(" ")[0];
  renderCombineOptions();
  $("#combine-dialog").showModal();
}

function renderCombineOptions() {
  const q = $("#combine-search").value.trim().toLowerCase();
  const others = merchantRows.filter((m) => m.merchant !== combineTarget.merchant &&
    (!q || m.name.toLowerCase().includes(q) || m.example.toLowerCase().includes(q) || combineChecked.has(m.merchant)));
  $("#combine-options").innerHTML = others.length ? others.slice(0, 100).map((m) => `
      <label><input type="checkbox" value="${esc(m.merchant)}"${combineChecked.has(m.merchant) ? " checked" : ""}>
        ${avatar(m.merchant, m.name, "avatar small")}<span>${esc(m.name)}</span>
        <span class="meta">${m.count} ${m.count === 1 ? "transaction" : "transactions"}</span></label>`).join("")
    : `<div class="empty">No other merchants match.</div>`;
}

$("#combine-search").oninput = renderCombineOptions;
$("#combine-options").onchange = (e) => {
  if (e.target.checked) combineChecked.add(e.target.value); else combineChecked.delete(e.target.value);
};
$("#combine-form").onsubmit = async (e) => {
  if (e.submitter?.value !== "combine") return;
  e.preventDefault();
  try {
    await api("/api/merchants/combine", { method: "POST", body: { merchant: combineTarget.merchant, others: [...combineChecked] } });
    $("#combine-dialog").close();
    loadMerchants();
  } catch (err) {
    $("#combine-msg").className = "msg error"; $("#combine-msg").textContent = err.message;
  }
};

$("#logo-input").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file || !logoTarget) return;
  try {
    const image = await squareImage(file);
    await api("/api/merchant-logo", { method: "PUT", body: { merchant: logoTarget, image } });
    loadMerchants();
  } catch (err) {
    alert(err.message);
  }
};

// Center-crop to a square and shrink, so uploads stay small whatever the source.
function squareImage(file, size = 160) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      canvas.getContext("2d").drawImage(img,
        (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("That file couldn't be opened as an image. Try a PNG or JPEG."));
    };
    img.src = url;
  });
}

// ---------- accounts / net worth ----------

// The net worth chart shows all of it, one year, or one month. The view is
// remembered in this browser only; the year or month starts at the latest.
let nwHistory = [];
let nwView = "all";
let nwPick = "";  // "2026" or "2026-11" for the year and month views
try { nwView = ["year", "month"].includes(localStorage.getItem("penny.nwView")) ? localStorage.getItem("penny.nwView") : "all"; } catch {}

// The years or months the history covers, oldest first.
function nwPeriods() {
  const len = nwView === "year" ? 4 : 7;
  return [...new Set(nwHistory.map((h) => h.day.slice(0, len)))];
}

function drawNetWorth() {
  document.querySelectorAll("[data-nw-view]").forEach((btn) => btn.setAttribute("aria-pressed", btn.dataset.nwView === nwView));
  const periods = nwView === "all" ? [] : nwPeriods();
  // Going from a year to months starts at that year's last month, and back again.
  const near = periods.filter((p) => p.startsWith(nwPick.slice(0, 4)));
  if (periods.length && !periods.includes(nwPick)) nwPick = (nwPick && near.length ? near : periods).at(-1);
  $("#nw-step").hidden = !periods.length;
  let points = nwHistory;
  if (periods.length) {
    const i = periods.indexOf(nwPick);
    $("#nw-prev").disabled = i === 0;
    $("#nw-next").disabled = i === periods.length - 1;
    $("#nw-label").textContent = nwView === "year" ? nwPick : monthLabel(nwPick, "long");
    points = nwHistory.filter((h) => h.day.startsWith(nwPick));
    // Start the line on the 1st with the balance carried over from before.
    const start = nwView === "year" ? `${nwPick}-01-01` : `${nwPick}-01`;
    const before = nwHistory.filter((h) => h.day < start).pop();
    if (before && points[0].day > start) points = [{ day: start, net_worth: before.net_worth }, ...points];
  }

  const change = points.length > 1 ? points[points.length - 1].net_worth - points[0].net_worth : 0;
  const when = nwView === "all" ? "since " + dayLabel(points[0]?.day || isoDay(new Date()), true)
    : nwView === "year" ? `in ${nwPick}` : `in ${monthLabel(nwPick, "long").split(" ")[0]}`;
  $("#nw-change").innerHTML = points.length > 1
    ? `<span class="${change < 0 ? "delta-up" : "delta-down"}">${change < 0 ? "▼" : "▲"} ${fmt0.format(Math.abs(change))}</span> ${esc(when)}` : "";

  // Points sit at their real dates: older history is weekly and recent days are
  // daily, and spacing them evenly would stretch the last few days across the chart.
  const date = (day) => new Date(day + "T12:00:00");
  const time = (day) => date(day).getTime();
  // A year or month spans all of it, so this one's line stops partway, at today.
  const last = nwView === "all" ? points.at(-1)?.day
    : nwView === "year" ? `${nwPick}-12-31` : isoDay(new Date(Number(nwPick.slice(0, 4)), Number(nwPick.slice(5)), 0));
  const tickDays = () => {
    if (!points.length) return [];
    const first = points[0].day;
    if (nwView === "month") {
      return [1, 8, 15, 22, 29].map((d) => `${nwPick}-${String(d).padStart(2, "0")}`).filter((d) => d <= last);
    }
    // Month starts, thinned to at most 8 labels.
    const months = [];
    for (let y = Number(first.slice(0, 4)), m = Number(first.slice(5, 7)); ; m++) {
      if (m > 12) { m = 1; y++; }
      const d = `${y}-${String(m).padStart(2, "0")}-01`;
      if (d > last) break;
      if (d >= first) months.push(d);
    }
    const every = Math.ceil(months.length / 8);
    return months.filter((_, i) => i % every === 0);
  };
  const tick = nwView === "month" ? { month: "short", day: "numeric" }
    : nwView === "year" ? { month: "short" } : { month: "short", year: "2-digit" };
  const o = baseChartOptions();
  o.plugins.tooltip.callbacks.title = (items) => date(points[items[0].dataIndex].day).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  o.scales.x = { ...o.scales.x, type: "linear", min: points.length ? time(points[0].day) : undefined,
    max: points.length ? time(last) : undefined,
    afterBuildTicks: (axis) => { axis.ticks = tickDays().map((d) => ({ value: time(d) })); },
    ticks: { ...o.scales.x.ticks, autoSkip: false, maxRotation: 0,
             callback: (v) => new Date(v).toLocaleDateString("en-US", tick) } };
  o.scales.y.beginAtZero = false;
  drawChart("chart-networth", {
    type: "line",
    data: {
      datasets: [{
        data: points.map((h) => ({ x: time(h.day), y: h.net_worth })),
        borderColor: css("--accent"), borderWidth: 2, cubicInterpolationMode: "monotone",
        pointRadius: 0, pointHoverRadius: 5, pointHoverBackgroundColor: css("--accent"),
        pointHoverBorderColor: css("--surface"), pointHoverBorderWidth: 2,
        fill: false,
      }],
    },
    options: o,
  });
}

document.querySelectorAll("[data-nw-view]").forEach((btn) => btn.onclick = () => {
  nwView = btn.dataset.nwView;
  try { localStorage.setItem("penny.nwView", nwView); } catch {}
  drawNetWorth();
});
for (const [id, step] of [["#nw-prev", -1], ["#nw-next", 1]]) {
  $(id).onclick = () => {
    const periods = nwPeriods();
    nwPick = periods[periods.indexOf(nwPick) + step] ?? nwPick;
    drawNetWorth();
  };
}

async function loadAccounts() {
  const a = await api("/api/accounts");
  $("#a-networth").textContent = fmt0.format(a.net_worth);
  $("#a-assets").textContent = fmt0.format(a.assets);
  $("#a-debts").textContent = fmt0.format(Math.abs(a.debts));

  nwHistory = a.history;
  drawNetWorth();

  const accountRow = (acc) => `<div data-account-row="${esc(acc.id)}">${itemHTML({
        title: acc.name,
        meta: [acc.org_name, acc.nickname ? `Bank calls it “${acc.bank_name}”` : ""].filter(Boolean).join(" · "),
        amount: money(acc.balance),
        amountMeta: acc.dropped_after ? `stopped syncing ${shortDate(acc.dropped_after * 1000)}`
          : acc.behind && acc.balance_date ? `as of ${shortDate(acc.balance_date * 1000)}`
          : acc.available_balance != null && acc.available_balance !== acc.balance ? `${money(acc.available_balance)} available` : "",
        actions: moreMenu(`Options for ${acc.name}`, [
          menuItem("Rename", `data-rename-account="${esc(acc.id)}" data-name="${esc(acc.name)}" data-bank-name="${esc(acc.bank_name)}"`),
        ]),
      })}</div>`;
  // Money you owe (credit cards, loans) goes under Debts; everything else, $0 included, is an asset.
  const assets = a.accounts.filter((acc) => acc.balance >= 0);
  const debts = a.accounts.filter((acc) => acc.balance < 0);
  $("#assets-total").textContent = money(a.assets);
  $("#debts-total").textContent = money(Math.abs(a.debts));
  $("#account-list").innerHTML = assets.length ? assets.map(accountRow).join("") : `<div class="empty">No accounts.</div>`;
  $("#debt-list").innerHTML = debts.length ? debts.map(accountRow).join("") : `<div class="empty">No debts.</div>`;
}

// Renaming swaps the row for a small form. Saving a blank name goes back to the bank's.
$("#view-accounts").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-rename-account]");
  if (!btn) return;
  const { renameAccount: id, name, bankName } = btn.dataset;
  const row = btn.closest("[data-account-row]");
  row.innerHTML = `<form class="item row rename-form">
      <input name="name" value="${esc(name)}" placeholder="${esc(bankName)}" maxlength="60" aria-label="Account name">
      <button class="btn small">Save</button>
      <button type="button" class="link-btn" data-rename-cancel>Cancel</button>
      <p class="msg"></p>
    </form>`;
  const form = row.querySelector("form");
  form.name.focus();
  form.name.select();
  form.querySelector("[data-rename-cancel]").onclick = loadAccounts;
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await api("/api/accounts/name", { method: "PUT", body: { id, name: form.name.value } });
      loadAccounts();
    } catch (err) {
      const msg = form.querySelector(".msg");
      msg.className = "msg error"; msg.textContent = err.message;
    }
  };
});

// ---------- CSV import (in Settings) ----------

const imp = { text: "", headers: [], sample: [], mapping: null, fromPdf: false };

async function loadImport() {
  const [a, history] = await Promise.all([api("/api/accounts"), api("/api/import/summary")]);
  const sel = $("#imp-account"), current = sel.value;
  sel.innerHTML = a.accounts.map((acc) =>
    `<option value="${esc(acc.id)}">${esc(acc.name)}${acc.org_name ? ` · ${esc(acc.org_name)}` : ""}</option>`).join("") +
    `<option value="__new">New account (not in SimpleFIN)…</option>`;
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
  $("#imp-new-account").hidden = sel.value !== "__new";

  $("#imp-history").innerHTML = history.length ? `<h3>Imported so far</h3>` + history.map((h) => itemHTML({
    title: h.name, meta: `${h.count} imported transactions · ${rangeLabel(h.first_date, h.last_date)}`,
    actions: `<button class="link-btn danger-link" data-undo-import="${esc(h.id)}" data-manual="${h.manual}">Remove</button>`,
  })).join("") : "";
}

$("#imp-account").onchange = () => { $("#imp-new-account").hidden = $("#imp-account").value !== "__new"; };

$("#imp-file").onchange = async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  const pdfs = files.filter((f) => /\.pdf$/i.test(f.name));
  const msg = $("#imp-msg");
  msg.textContent = "";
  $("#imp-statements").innerHTML = "";
  if (pdfs.length && pdfs.length !== files.length || !pdfs.length && files.length > 1) {
    msg.className = "msg error";
    msg.textContent = "Choose one CSV file, or one or more PDF statements, not a mix.";
    return;
  }
  imp.fromPdf = pdfs.length > 0;
  imp.fileName = imp.fromPdf ? null : files[0].name;
  if (!imp.fromPdf) {
    imp.text = await files[0].text();
    imp.mapping = null;
    return previewImport();
  }
  msg.className = "msg"; msg.textContent = `Reading ${pdfs.length} ${pdfs.length === 1 ? "statement" : "statements"}…`;
  try {
    const body = { files: await Promise.all(pdfs.map(async (f) => ({ name: f.name, data: await toBase64(f) }))) };
    const r = await api("/api/import/pdf", { method: "POST", body });
    msg.textContent = "";
    imp.text = r.csv;
    imp.mapping = r.mapping;
    await previewImport();
    renderStatements(r.statements, r.mapping.no_balance);
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
};

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

// One line per PDF: whether its transactions add up to the statement's own totals.
function renderStatements(statements, noBalance) {
  const rows = statements.map((s) => {
    if (s.error) return `<div class="statement error"><span class="icon">✕</span><span>${esc(s.error)}</span></div>`;
    const ok = s.check?.ok;
    const note = !s.check ? "couldn't check totals"
      : ok ? "matches the statement's totals"
      : `doesn't match the statement (expected ${money(Math.abs(s.check.expected))}, read ${money(Math.abs(s.check.found))}). Check this one after importing`;
    return `<div class="statement ${ok ? "ok" : "warn"}"><span class="icon">${ok ? "✓" : "!"}</span>
      <span>${esc(s.name)} <span class="meta">${esc(s.period)} · ${s.count} transactions · ${esc(note)}</span></span></div>`;
  });
  if (noBalance) {
    rows.push(`<p class="muted">Year-end summaries list purchases and refunds but not card payments, so they add to your spending history but aren't used for past balances on the Net worth chart.</p>`);
  }
  $("#imp-statements").innerHTML = rows.join("");
}

async function previewImport() {
  const msg = $("#imp-msg");
  msg.textContent = "";
  try {
    const p = await api("/api/import/preview", { method: "POST", body: { csv: imp.text, mapping: imp.mapping } });
    imp.headers = p.headers; imp.sample = p.sample_rows; imp.mapping = p.mapping;
    renderMapping();
    renderPreview(p);
    $("#imp-mapping").hidden = false;
  } catch (err) {
    $("#imp-mapping").hidden = true;
    msg.className = "msg error"; msg.textContent = err.message;
  }
}

function renderMapping() {
  const example = (i) => imp.sample.map((r) => r[i]).find((v) => v && v.trim()) || "";
  const options = (selected, extra = "") => `<option value="">—</option>${extra}` + imp.headers.map((h, i) =>
    `<option value="${i}"${i === selected ? " selected" : ""}>${esc(h)}${example(i) ? ` (e.g. ${esc(example(i).slice(0, 24))})` : ""}</option>`).join("");
  const m = imp.mapping;
  const split = m.amount == null && (m.debit != null || m.credit != null);
  document.querySelectorAll("#imp-mapping select[data-map]").forEach((sel) => {
    const key = sel.dataset.map;
    sel.innerHTML = key === "amount"
      ? options(m.amount, `<option value="split"${split ? " selected" : ""}>Separate money in / money out columns</option>`)
      : options(m[key]);
  });
  document.querySelectorAll("#imp-mapping [data-split]").forEach((el) => (el.hidden = !split));
  $("#imp-flip").checked = !!m.flip;
  $("#imp-flip").closest("label").hidden = split || imp.fromPdf;
  // PDF statements are already in a fixed layout, so there are no columns to check.
  $("#imp-mapping .map-grid").hidden = imp.fromPdf;
  $("#imp-sign-hint").hidden = imp.fromPdf;
  $("#imp-columns-title").textContent = imp.fromPdf ? "Preview" : "Check the columns";
}

function renderPreview(p) {
  const summary = $("#imp-summary"), go = $("#imp-go");
  if (p.problem) {
    summary.className = "msg error"; summary.textContent = p.problem;
    $("#imp-preview").innerHTML = "";
    go.disabled = true;
    return;
  }
  summary.className = "msg";
  let text = `${p.count} transactions from ${rangeLabel(p.first_date, p.last_date)}.`;
  if (p.error_count) {
    text += ` ${p.error_count} ${p.error_count === 1 ? "row" : "rows"} couldn't be read and will be skipped` +
      ` (for example row ${p.errors[0].row}: "${p.errors[0].text}").`;
  }
  summary.textContent = text;
  $("#imp-preview").innerHTML = p.preview.map((t) => `<tr>
    <td>${dayLabel(t.date)}</td>
    <td class="desc">${esc(t.name)}<div class="meta">${esc(t.description)}</div></td>
    <td>${dot(t.category)}${esc(t.category)}</td>
    <td class="num ${t.amount > 0 ? "positive" : ""}">${t.amount > 0 ? "+" : ""}${money(t.amount)}</td>
  </tr>`).join("");
  go.disabled = !p.count;
  go.textContent = `Import ${p.count} transactions`;
}

$("#imp-mapping").addEventListener("change", (e) => {
  const sel = e.target.closest("select[data-map]");
  const m = imp.mapping;
  if (sel) {
    const key = sel.dataset.map, v = sel.value;
    if (key === "amount" && v === "split") {
      m.amount = null; m.flip = false;
    } else {
      m[key] = v === "" ? null : Number(v);
      if (key === "amount") { m.debit = null; m.credit = null; }
    }
  } else if (e.target.id === "imp-flip") {
    m.flip = e.target.checked;
  } else {
    return;
  }
  renderMapping();
  previewImport();
});

$("#imp-go").onclick = async () => {
  const go = $("#imp-go"), msg = $("#imp-msg");
  const account = $("#imp-account").value;
  const body = { csv: imp.text, mapping: imp.mapping, file_name: imp.fileName };
  if (account === "__new") {
    body.new_account = {
      name: $("#imp-new-name").value, org_name: $("#imp-new-org").value,
      balance: Number($("#imp-new-balance").value || 0),
    };
  } else {
    body.account_id = account;
  }
  go.disabled = true;
  try {
    const r = await api("/api/import", { method: "POST", body });
    msg.className = "msg";
    msg.textContent = `Imported ${r.imported} transactions.` +
      (r.skipped ? ` Skipped ${r.skipped} that Penny already had.` : "") +
      (r.unreadable ? ` ${r.unreadable} unreadable rows were left out.` : "");
    $("#imp-mapping").hidden = true;
    $("#imp-statements").innerHTML = "";
    $("#imp-file").value = "";
    await refreshStatus();
    await loadImport();
    if (account === "__new") $("#imp-account").value = r.account_id;
    $("#imp-new-account").hidden = $("#imp-account").value !== "__new";
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  } finally {
    go.disabled = false;
  }
};

$("#imp-history").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-undo-import]");
  if (!btn) return;
  const manual = btn.dataset.manual === "true";
  if (!confirm(manual
    ? "Remove this account and all of its imported transactions?"
    : "Remove all imported transactions from this account? Transactions from SimpleFIN stay.")) return;
  await api(`/api/import?account_id=${encodeURIComponent(btn.dataset.undoImport)}`, { method: "DELETE" });
  await refreshStatus();
  loadImport();
});

// ---------- categories (in Settings) ----------

async function refreshCategories() {
  categories = await api("/api/categories");
}

async function loadCategories() {
  await refreshCategories();
  $("#category-rows").innerHTML = categories.map((c) => `
    <div class="cat-row" data-name="${esc(c.name)}">
      <span class="cat-name">${dot(c.name)}${esc(c.name)}</span>
      <span class="muted">${c.transactions} ${c.transactions === 1 ? "transaction" : "transactions"}</span>
      ${c.locked
        ? `<span class="muted locked" title="Needed for spending totals">Built in</span>`
        : `<span class="cat-actions">${moreMenu(`Options for ${c.name}`, [
            !c.fixed_name && menuItem("Rename", `data-rename-category="${esc(c.name)}"`),
            menuItem("Delete", `data-delete-category="${esc(c.name)}"`, true),
          ])}</span>`}
    </div>`).join("");
}

// Renaming swaps the row for a small form, like renaming an account.
$("#category-rows").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-rename-category]");
  if (!btn) return;
  const name = btn.dataset.renameCategory;
  const row = btn.closest(".cat-row");
  const form = document.createElement("form");
  form.className = "cat-rename";
  form.innerHTML = `<input name="name" value="${esc(name)}" maxlength="40" required aria-label="New name for ${esc(name)}">
    <button class="btn small">Save</button>
    <button type="button" class="link-btn" data-rename-cancel>Cancel</button>`;
  row.replaceWith(form);
  form.name.focus();
  form.name.select();
  form.querySelector("[data-rename-cancel]").onclick = loadCategories;
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const msg = $("#category-msg");
    try {
      const res = await api("/api/categories", { method: "PUT", body: { name, new_name: form.name.value } });
      msg.className = "msg";
      msg.textContent = res.name === name ? "" : `Renamed ${name} to ${res.name}.`;
      loadCategories();
    } catch (err) {
      msg.className = "msg error"; msg.textContent = err.message;
    }
  };
});

$("#add-category-form").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("#new-category"), msg = $("#category-msg");
  try {
    const res = await api("/api/categories", { method: "POST", body: { name: input.value } });
    input.value = "";
    msg.className = "msg";
    msg.textContent = `Added ${res.name}. Assign merchants to it on the Merchants page.`;
    loadCategories();
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
};

$("#category-rows").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-delete-category]");
  if (!btn) return;
  const cat = categories.find((c) => c.name === btn.dataset.deleteCategory);
  const dlg = $("#delete-category-dialog");
  $("#delete-category-title").textContent = `Delete ${cat.name}?`;
  $("#delete-category-text").textContent = cat.transactions
    ? `Its ${cat.transactions} ${cat.transactions === 1 ? "transaction" : "transactions"} and any merchant rules will move to:`
    : "Any merchant rules and future transactions for it will move to:";
  $("#delete-category-move").innerHTML = categoryNames().filter((n) => n !== cat.name)
    .map((n) => `<option${n === "Other" ? " selected" : ""}>${esc(n)}</option>`).join("");
  dlg.dataset.name = cat.name;
  dlg.showModal();
});

$("#delete-category-form").onsubmit = async (e) => {
  const dlg = $("#delete-category-dialog");
  if (e.submitter?.value !== "delete") return;  // Cancel just closes the dialog
  try {
    const params = new URLSearchParams({ name: dlg.dataset.name, move_to: $("#delete-category-move").value });
    await api(`/api/categories?${params}`, { method: "DELETE" });
    $("#category-msg").className = "msg";
    $("#category-msg").textContent = `Deleted ${dlg.dataset.name}.`;
  } catch (err) {
    $("#category-msg").className = "msg error"; $("#category-msg").textContent = err.message;
  }
  loadCategories();
};

// ---------- your data & backups (in Settings) ----------

const BACKUP_REASONS = {
  daily: "Daily backup", manual: "Made by you", "before-delete": "Before deleting data",
  "before-restore": "Before a restore", "before-undo-import": "Before removing an import",
  "before-category-delete": "Before deleting a category",
  "before-category-rename": "Before renaming a category",
};

// What's in each place Penny keeps data (Settings → Your data → Where it's stored).
const DATA_PLACES = {
  database: "Everything: your transactions, accounts, balances, categories, rules, budgets and merchant pictures, " +
    "the originals of every SimpleFIN download and imported file, your SimpleFIN access key (which lets Penny read " +
    "your bank data), and your iPhone passcode, stored scrambled so it can't be read back.",
  log: "A record of what Penny did, like syncs, sharing and errors, for troubleshooting. It lists the pages Penny " +
    "loaded, which can include merchant names and searches.",
  backups: "Copies of the database: one a day for 14 days, one a month for 12 months, and the last 20 made before " +
    "anything that deletes or replaces data.",
  window: "The Penny window's own browser storage, holding a few display choices, like which net worth view you picked.",
};

async function loadData() {
  const d = await api("/api/data");
  $("#data-summary").innerHTML = d.transactions
    ? `<b>${d.transactions.toLocaleString()} transactions</b> from ${rangeLabel(d.first_date, d.last_date)} ` +
      `in ${d.accounts} ${d.accounts === 1 ? "account" : "accounts"}, saved on this Mac. ` +
      `Transactions stay in Penny after they're older than what SimpleFIN provides.`
    : "No transactions yet.";
  const o = d.originals, parts = [];
  if (o.simplefin) parts.push(`${o.simplefin} SimpleFIN ${o.simplefin === 1 ? "download" : "downloads"}`);
  if (o.pdf) parts.push(`${o.pdf} PDF ${o.pdf === 1 ? "statement" : "statements"}`);
  if (o.csv) parts.push(`${o.csv} CSV ${o.csv === 1 ? "file" : "files"}`);
  $("#data-originals").textContent = parts.length
    ? `Originals kept inside Penny's database, exactly as received: ${parts.join(", ")}.` : "";
  $("#demo-btn").hidden = d.real_data;
  $("#data-places").innerHTML = d.places.map((p) =>
    `<dt><code>${esc(p.path)}</code></dt><dd class="muted">${DATA_PLACES[p.kind] || ""}</dd>`).join("");
  $("#data-reveal").hidden = !!status.remote;  // Finder is on the Mac, not the phone

  const last = d.backups[0];
  $("#backup-summary").textContent = d.real_data
    ? `${last ? `Last backup ${backupTime(last)}. ` : ""}Penny backs up once a day and before anything destructive, ` +
      `keeping 14 daily and 12 monthly copies in ${d.backup_dir}.`
    : "Backups start once you connect a bank or import transactions.";
  $("#backup-list").innerHTML = d.backups.length ? d.backups.map((b) => itemHTML({
    title: backupTime(b), meta: `${BACKUP_REASONS[b.reason] || b.reason} · ${Math.max(1, Math.round(b.bytes / 1024))} KB`,
    actions: `<button class="link-btn" data-restore="${esc(b.name)}">Restore</button>`, icon: false,
  })).join("") : `<div class="empty">No backups yet.</div>`;
}

function backupTime(b) {
  const d = new Date(`${b.day}T${b.time.slice(0, 2)}:${b.time.slice(2, 4)}:00`);
  return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

$("#backup-now").onclick = async () => {
  const msg = $("#data-msg");
  try {
    await api("/api/backups", { method: "POST" });
    msg.className = "msg"; msg.textContent = "Backed up.";
    loadData();
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
};
$("#data-reveal").onclick = () => api("/api/data/reveal", { method: "POST" });
$("#backup-reveal").onclick = () => api("/api/backups/reveal", { method: "POST" });

$("#backup-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-restore]");
  if (!btn) return;
  if (!confirm("Restore this backup? Penny's data goes back to how it was then. The current data is backed up first, so you can switch back.")) return;
  const msg = $("#data-msg");
  try {
    await api("/api/backups/restore", { method: "POST", body: { name: btn.dataset.restore } });
    msg.className = "msg"; msg.textContent = "Restored.";
    await Promise.all([refreshStatus(), refreshCategories(), refreshLogos()]);
    route();
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
});

// ---------- getting started ----------
// A checklist on the dashboard until the main steps are done (or it's hidden),
// and one tip at the top of each page until "Got it". The server works out
// which steps are done and remembers what was dismissed.

const GUIDE_STEPS = {
  demo: { title: "Look around with demo data",
          text: "Made-up transactions, so you can see what Penny does before connecting anything." },
  connect: { title: "Connect your bank",
             text: "Through SimpleFIN Bridge, about $15 a year. It takes about 10 minutes.",
             action: `<a class="btn small" href="#settings/connect">Show me how</a>` },
  import: { title: "Bring in older history",
            text: "Your bank's CSV downloads fill in the months before your first sync.",
            action: `<a class="btn small secondary" href="#settings/import-card">Import</a>` },
  categories: { title: "Check your categories",
                text: "Penny guesses from keywords. Fix a few merchants and it remembers for next time.",
                action: `<a class="btn small secondary" href="#merchants">Open Merchants</a>` },
  subscriptions: { title: "Review subscriptions and bills",
                   text: "See what charges you on a schedule, and hide anything that isn't recurring.",
                   action: `<a class="btn small secondary" href="#subscriptions">Open Subscriptions</a>` },
  review: { title: "Check your new transactions",
            text: "New transactions wait on the Review page. Confirm each category with ✓, or pick a better one.",
            action: `<a class="btn small secondary" href="#review">Open Review</a>` },
  phone: { title: "Use Penny on your iPhone",
           text: "Through NordVPN Meshnet or Tailscale, which connect only your own devices.",
           action: `<a class="btn small secondary" href="#settings/share-card">Set it up</a>` },
};

async function loadGuide(view) {
  if (["dashboard", "review", "subscriptions", "transactions", "merchants", "accounts"].includes(view)) {
    await api("/api/guide/seen", { method: "POST", body: { view } });
  }
  const g = await api("/api/guide");
  document.querySelectorAll("[data-tip]").forEach((tip) => (tip.hidden = g.tips_dismissed.includes(tip.dataset.tip)));
  renderGuide(g);
}

function renderGuide(g) {
  const required = g.steps.filter((s) => !s.optional);
  const el = $("#guide");
  // Setting up happens on the Mac, so the phone doesn't show the checklist.
  el.hidden = status.remote || g.dismissed || required.every((s) => s.done);
  if (el.hidden) return;
  const done = g.steps.filter((s) => s.done).length;
  el.innerHTML = `
    <div class="card-head">
      <h2>Getting started</h2>
      <div class="row"><span class="muted">${done} of ${g.steps.length} done</span>
        <button class="link-btn" data-guide-dismiss>Hide</button></div>
    </div>
    <ol class="guide-steps">${g.steps.map((s, i) => {
      const step = GUIDE_STEPS[s.id];
      return `<li class="${s.done ? "done" : ""}">
        <span class="guide-mark" aria-hidden="true">${s.done ? "✓" : i + 1}</span>
        <div class="guide-text">
          <div class="title">${step.title}${s.optional ? ' <span class="muted">· Optional</span>' : ""}${s.done ? '<span class="sr-only"> (done)</span>' : ""}</div>
          <div class="meta">${step.text}</div>
        </div>
        ${!s.done && step.action ? step.action : ""}
      </li>`;
    }).join("")}</ol>`;
}

document.addEventListener("click", async (e) => {
  const tip = e.target.closest("[data-tip-dismiss]");
  const guideHide = e.target.closest("[data-guide-dismiss]");
  if (tip) {
    tip.closest("[data-tip]").hidden = true;
    await api("/api/guide/dismiss", { method: "POST", body: { view: tip.dataset.tipDismiss } });
  } else if (guideHide) {
    $("#guide").hidden = true;
    await api("/api/guide/dismiss", { method: "POST", body: {} });
  }
});

// Once connected, the connect card shrinks to a status line; the steps stay one click away.
function showConnectState(expand) {
  $("#connect-state").textContent = status.connected ? "Connected" : "";
  $("#connect-steps").open = expand || !status.connected;
}

// ---------- updates (Mac app only) ----------

async function checkForUpdate(force = false) {
  if (!status.desktop) return null;
  const u = await api(`/api/update${force ? "?force=true" : ""}`);
  const banner = $("#update-banner");
  banner.hidden = !u.available;
  if (u.available) {
    banner.innerHTML = `<div><b>Penny ${esc(u.latest)} is out.</b> You have ${esc(u.current)}.
        ${u.notes ? `<div class="meta update-notes">${esc(u.notes)}</div>` : ""}</div>
      <div class="row">
        <a class="btn small" href="${esc(u.url)}" target="_blank" rel="noopener">Download</a>
        <button class="link-btn" data-update-dismiss="${esc(u.latest)}">Not now</button>
      </div>`;
  }
  return u;
}

async function loadUpdatesCard() {
  $("#updates-card").hidden = !status.desktop;
  if (!status.desktop) return;
  const u = await api("/api/update");
  $("#app-version").textContent = `Version ${u.current}`;
  $("#updates-on").checked = u.enabled;
}

$("#updates-on").onchange = async (e) => {
  await api("/api/update", { method: "POST", body: { enabled: e.target.checked } });
};
$("#update-check").onclick = async () => {
  const msg = $("#update-msg");
  msg.className = "msg"; msg.textContent = "Checking…";
  try {
    const u = await checkForUpdate(true);
    msg.textContent = !u.enabled ? "Turn on the checkbox above to check."
      : u.available ? `Penny ${u.latest} is available. See the note at the top.` : "You have the newest version.";
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
};
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-update-dismiss]");
  if (!btn) return;
  $("#update-banner").hidden = true;
  await api("/api/update", { method: "POST", body: { dismiss: btn.dataset.updateDismiss } });
});

// ---------- using Penny on an iPhone (Mac side) ----------
// See app/remote.py: off until turned on, only over Meshnet/Tailscale, passcode required.

async function loadShareCard() {
  $("#share-card").hidden = status.remote;
  if (status.remote) { $("#friend-card").hidden = true; return; }
  const [remote, friend] = await Promise.all([api("/api/remote"), api("/api/share")]);
  renderShare(remote);
  // Only the Mac app can copy itself; running from the code, the build script makes the files.
  $("#friend-card").hidden = !friend.available;
  $("#friend-macs").textContent = `The copy works on ${friend.macs}.`;
}

$("#friend-make").onclick = async () => {
  const msg = $("#friend-msg"), btn = $("#friend-make");
  btn.disabled = true;
  msg.className = "msg"; msg.textContent = "Making and checking the copy…";
  try {
    const r = await api("/api/share", { method: "POST" });
    msg.textContent = `Checked and saved to your Desktop as "${r.name}". Send that file. It has none of your data in it.`;
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

function renderShare(s) {
  const addrs = [...new Set([...(s.address ? [s.address] : []), ...s.addresses])];
  $("#share-addresses").innerHTML = addrs.length
    ? addrs.map((a) => `<label class="check"><input type="radio" name="share-addr" value="${esc(a)}"${a === s.address ? " checked" : ""}>
        ${esc(a)}${s.addresses.includes(a) ? "" : ' <span class="muted">(not on this Mac right now)</span>'}</label>`).join("")
    : `<p class="msg">No Meshnet address found. Turn on Meshnet in NordVPN on this Mac, then come back.</p>`;
  $("#share-pass-state").textContent = s.has_passcode ? "A passcode is set. Saving a new one signs every device out." : "";
  $("#share-on").checked = s.enabled;
  $("#share-on").disabled = !(s.address && s.has_passcode);
  $("#share-awake").checked = s.keep_awake;
  $("#share-state").textContent = s.listening ? "On" : s.enabled ? "Waiting" : "Off";
  const msg = $("#share-msg");
  msg.className = s.error ? "msg error" : "msg";
  msg.textContent = s.error || (s.listening ? `Sharing at ${s.url}. ${s.devices} ${s.devices === 1 ? "device" : "devices"} signed in.` : "");
  $("#share-ready").hidden = !s.listening;
  $("#share-signout").hidden = !s.devices;
  if (s.listening) {
    $("#share-url").textContent = s.url;
    fetch("/api/remote/qr").then((r) => r.text()).then((svg) => { $("#share-qr").innerHTML = svg; });
  }
}

async function saveShare(body) {
  try {
    renderShare(await api("/api/remote", { method: "POST", body }));
  } catch (err) {
    $("#share-msg").className = "msg error"; $("#share-msg").textContent = err.message;
    loadShareCard().catch(() => {});
  }
}

// "Show" lets you check what you typed; a saved passcode can't be shown (only a hash is kept).
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-show-pass]");
  if (!btn) return;
  const input = document.getElementById(btn.dataset.showPass);
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  btn.textContent = show ? "Hide" : "Show";
  btn.setAttribute("aria-pressed", show);
  input.focus();
});

$("#share-addresses").onchange = (e) => e.target.name === "share-addr" && saveShare({ address: e.target.value });
$("#share-pass-form").onsubmit = async (e) => {
  e.preventDefault();
  await saveShare({ passcode: $("#share-pass").value });
  $("#share-pass").value = "";
  $("#share-pass").type = "password";  // hidden again once it's saved
  const show = document.querySelector('[data-show-pass="share-pass"]');
  show.textContent = "Show"; show.setAttribute("aria-pressed", false);
};
$("#share-on").onchange = (e) => saveShare({ enabled: e.target.checked });
$("#share-awake").onchange = (e) => saveShare({ keep_awake: e.target.checked });
$("#share-signout").onclick = async () => {
  if (!confirm("Sign out every phone and device? They'll need the passcode again.")) return;
  await api("/api/remote/sign-out-all", { method: "POST" });
  loadShareCard();
};
$("#phone-signout").onclick = async () => {
  await api("/api/logout", { method: "POST" });
  location.replace("/login");
};

// ---------- settings & actions ----------

// msg is the status line to report into, or null to use alerts.
async function runAction(action, msg) {
  const show = (text, isError = false) => {
    if (!msg) { if (isError) alert(text); return; }
    msg.className = isError ? "msg error" : "msg";
    msg.textContent = text;
  };
  try {
    const confirmations = {
      disconnect: "Disconnect SimpleFIN? Everything already downloaded stays in Penny. You can reconnect anytime with a new setup token.",
      "delete-all-data": "Delete all accounts, transactions and saved originals from Penny? A backup is made first, so this can be undone from Settings → Restore a backup.",
    };
    if (confirmations[action] && !confirm(confirmations[action])) return;
    show({ sync: "Syncing…", demo: "Loading demo data…", disconnect: "Disconnecting…", "delete-all-data": "Deleting…" }[action]);
    const res = await api(`/api/${action}`, { method: "POST" });
    show({
      sync: () => syncSummary(res),
      disconnect: () => "Disconnected. Your data is still here.",
      "delete-all-data": () => `Deleted. A backup was saved first in ${res.backup_dir}.`,
    }[action]?.() ?? "Done.");
    await refreshStatus();
    if (action === "demo") location.hash = "dashboard";
    await route();
  } catch (err) {
    show(err.message, true);
  }
}

function syncSummary(res) {
  let s = `Synced ${res.accounts} accounts and ${res.transactions} transactions.`;
  if (res.errors?.length) s += ` SimpleFIN reported: ${res.errors.join("; ")}`;
  return s;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (btn) runAction(btn.dataset.action, btn.closest("#view-settings") ? $("#data-msg") : null);
});

$("#sync-btn").onclick = async () => {
  const btn = $("#sync-btn");
  btn.disabled = true; btn.textContent = "Syncing…";
  try {
    const res = await api("/api/sync", { method: "POST" });
    if (res.errors?.length) alert(syncSummary(res));
    await refreshStatus();
    await route();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false; btn.textContent = "Sync";
  }
};

$("#connect-form").onsubmit = async (e) => {
  e.preventDefault();
  const msg = $("#connect-msg"), btn = e.target.querySelector("button");
  msg.className = "msg"; msg.textContent = "Connecting and downloading your transactions. This can take a minute…";
  btn.disabled = true;
  try {
    const res = await api("/api/simplefin/connect", { method: "POST", body: { setup_token: $("#setup-token").value } });
    $("#setup-token").value = "";
    msg.textContent = syncSummary(res);
    await refreshStatus();
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

$("#stop-btn").onclick = async () => {
  await api("/api/shutdown", { method: "POST" }).catch(() => {});
  document.body.innerHTML = `<main><div class="card welcome">
    <h1>Penny has stopped</h1>
    <p>Open the Penny app to start it again. You can close this tab.</p>
  </div></main>`;
};

window.addEventListener("hashchange", route);
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", route);

(async () => {
  // Wait for the font (it's bundled, so this is quick) so charts don't draw in a fallback.
  const font = document.fonts?.load('600 13px "Manrope"').catch(() => {});
  await Promise.all([refreshCategories(), refreshStatus(), refreshLogos(), font]);
  route();
  checkForUpdate().catch(() => {});  // offline is fine; it tries again next launch
})();
