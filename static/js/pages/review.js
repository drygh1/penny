// The Review page, and the reimbursements to sort at its top.
import { api } from "../api.js";
import { renameMerchantForm } from "./merchants.js";
import { refreshStatus } from "../router.js";
import { NOT_SPENDING, keepVisible, menuItem, moreMenu, noteLine, noteMenu, ruleAttrs, splitCategory, splitMenu, withKept } from "../rows.js";
import { avatar, categoryNames, dot } from "../state.js";
import { $, dayLabel, esc, money } from "../util.js";

// ---------- review ----------
// New transactions wait here until you check their category. ✓ confirms it;
// picking another category changes just that purchase (and checks it), with
// "Make a rule" to change more than that one.

let reviewShow = "unchecked";
export let reviewById = {};  // the rows on screen, by id
let reviewRemaining = 0;

export function showReviewCount(n) {
  reviewRemaining = n;
  const badge = $("#review-count");
  badge.hidden = !n;
  badge.textContent = n > 99 ? "99+" : n;
}

export async function loadReview() {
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
