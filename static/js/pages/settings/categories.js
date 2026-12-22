// Settings: adding, renaming and deleting categories.
import { api } from "../../api.js";
import { menuItem, moreMenu } from "../../rows.js";
import { categories, categoryNames, dot, refreshCategories } from "../../state.js";
import { $, esc } from "../../util.js";

export async function loadCategories() {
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
