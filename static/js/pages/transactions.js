// The Transactions page.
import { api } from "../api.js";
import { renameMerchantForm } from "./merchants.js";
import { refreshStatus } from "../router.js";
import { keepVisible, menuItem, moreMenu, noteLine, noteMenu, ruleAttrs, splitCategory, splitMenu, withKept } from "../rows.js";
import { avatar, categoryNames, dot } from "../state.js";
import { $, dayLabel, esc, money, monthLabel } from "../util.js";

// ---------- transactions ----------

let txFilters = { month: "", category: "", q: "" };
// How the Transactions page is filtered the next time it shows.
export function setTxFilters(f) { txFilters = f; }
let searchTimer;

export async function loadTransactions() {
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
export let txById = {};  // the rows on screen, by id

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
