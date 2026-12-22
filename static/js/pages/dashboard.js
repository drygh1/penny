// The dashboard: the period picker, income and spending, where it went, where it came from.
import { api } from "../api.js";
import { baseChartOptions, drawChart } from "../charts.js";
import { setTxFilters } from "./transactions.js";
import { OTHER_LABEL, avatar, categories, colorValue, colorVar, dot } from "../state.js";
import { $, css, dayLabel, esc, fmt0, isoDay, money, monthLabel, thisMonth } from "../util.js";

// ---------- dashboard ----------

// The period being looked at: a year, plus a month ("01".."12") or "" for the whole year.
const period = { year: thisMonth().slice(0, 4), month: thisMonth().slice(5) };
const periodKey = () => period.month ? `${period.year}-${period.month}` : period.year;
const periodLabel = (key = periodKey()) => key.length === 4 ? key : monthLabel(key, "long");
let years = [];

export async function loadDashboard() {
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
    setTxFilters({ month: b.period, category: "", q: s.merchant });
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
    setTxFilters({ month: b.period, category: s.label, q: "" });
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
  setTxFilters({ month: row.dataset.month, category: "", q: row.dataset.txMerchant });
  location.hash = "transactions";
});

// One row in a list. `amount`, `extra` and `actions` are HTML; the rest is text.
export function itemHTML({ title, meta = "", amount = "", amountMeta = "", extra = "", category = null, merchant = null, actions = "", icon = true }) {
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
  setTxFilters({ month: row.dataset.month, category: row.dataset.category, q: "" });
  location.hash = "transactions";
});
