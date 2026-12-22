// What transaction rows share wherever they show: the ⋯ menu, Make a rule, splits, your own descriptions.
import { api } from "./api.js";
import { loadReview, reviewById } from "./pages/review.js";
import { loadRules } from "./pages/rules.js";
import { loadTransactions, setTxFilters, txById } from "./pages/transactions.js";
import { refreshStatus } from "./router.js";
import { categoryNames, dot } from "./state.js";
import { $, dayLabel, esc, money } from "./util.js";

// On Review and Transactions, a row you just changed stays until you leave the
// page (or change the filters), so its "Make a rule" link is still there to click.
// On Review, making the rule finishes the row and it goes.
export const keepVisible = new Set();

export async function withKept(rows, order) {
  if (!keepVisible.size) return rows;
  const kept = await api(`/api/transactions?${new URLSearchParams([...keepVisible].map((id) => ["id", id]))}`);
  return [...kept, ...rows.filter((t) => !keepVisible.has(t.id))].sort(order);
}

// Offered under every purchase whose category you changed.
export const ruleAttrs = (t) => `data-make-rule="${esc(t.id)}" data-name="${esc(t.name)}" data-category="${esc(t.category)}" data-key="${esc(t.description_key)}"${t.description_rule ? ` data-pattern="${esc(t.description_rule)}"` : ""}`;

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

export const menuItem = (label, attrs, danger = false) =>
  `<button type="button" role="menuitem"${danger ? ' class="danger-link"' : ""} ${attrs}>${esc(label)}</button>`;

export const moreMenu = (label, items) =>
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
  setTxFilters({ month: "", category: "", q: btn.dataset.showMerchant });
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

// ---------- splits ----------
// One transaction divided into parts with their own categories. A split shows
// as one row per part, with ids like "<transaction id>#2".

export const NOT_SPENDING = new Set(["Income", "Transfers", "Credit Card Payments", "Investments", "Reimbursements"]);

// A part's category, which is changed from the split, not a dropdown.
export const splitCategory = (t) =>
  `<span class="rule-cat split-cat">${dot(t.category)}${esc(t.category)}</span>` +
  `<div class="meta tx-edited">Part of a split · ${money(Math.abs(t.whole_amount))} in all</div>`;

export const splitMenu = (t) => t.split_part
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

export const noteLine = (t) => t.note ? `<div class="tx-note">${esc(t.note)}</div>` : "";
export const noteMenu = (t) => menuItem(t.note ? "Edit description…" : "Add description…", `data-note-edit="${esc(t.id)}"`);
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
