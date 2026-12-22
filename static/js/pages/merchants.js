// The Merchants page: names, pictures, description rules, combining merchants.
import { api } from "../api.js";
import { menuItem, moreMenu } from "../rows.js";
import { avatar, categoryNames, dot, logos, refreshLogos } from "../state.js";
import { $, dayLabel, esc, money } from "../util.js";

// ---------- merchants ----------

let merchantRows = [];
let logoTarget = null;  // merchant whose picture is being picked

export async function loadMerchants() {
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
export function renameMerchantForm(box, { merchant, name, bankName }, done) {
  renameForm(box, { name, placeholder: bankName,
                    save: (value) => api("/api/merchants/name", { method: "PUT", body: { merchant, name: value } }) }, done);
}

// A small inline form for a new name. `save(value)` stores it; `done(saved)` redraws.
export function renameForm(box, { name, placeholder, save }, done) {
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
