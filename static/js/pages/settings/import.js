// Settings: importing CSV files and PDF statements.
import { api } from "../../api.js";
import { itemHTML } from "../dashboard.js";
import { refreshStatus } from "../../router.js";
import { dot } from "../../state.js";
import { $, dayLabel, esc, money, rangeLabel } from "../../util.js";

// ---------- CSV import (in Settings) ----------

const imp = { text: "", headers: [], sample: [], mapping: null, fromPdf: false };

export async function loadImport() {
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
