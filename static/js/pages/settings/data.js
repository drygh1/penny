// Settings: where your data is stored, and backups.
import { api } from "../../api.js";
import { itemHTML } from "../dashboard.js";
import { refreshStatus, route } from "../../router.js";
import { refreshCategories, refreshLogos, status } from "../../state.js";
import { $, esc, rangeLabel } from "../../util.js";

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

export async function loadData() {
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
