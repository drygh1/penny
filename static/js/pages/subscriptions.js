// The Subscriptions page, including ones you add yourself.
import { api } from "../api.js";
import { itemHTML } from "./dashboard.js";
import { renameForm } from "./merchants.js";
import { menuItem, moreMenu } from "../rows.js";
import { categoryNames } from "../state.js";
import { $, dayLabel, esc, fmt0, money } from "../util.js";

// ---------- subscriptions ----------

export async function loadSubscriptions() {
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
