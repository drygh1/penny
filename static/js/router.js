// Which page shows (from the address's #hash), and the banners for sync problems.
import { api } from "./api.js";
import { loadAccounts } from "./pages/accounts.js";
import { loadBudget } from "./pages/budget.js";
import { loadDashboard } from "./pages/dashboard.js";
import { loadGuide, showConnectState } from "./pages/guide.js";
import { loadMerchants } from "./pages/merchants.js";
import { loadReview, showReviewCount } from "./pages/review.js";
import { loadRules } from "./pages/rules.js";
import { loadCategories } from "./pages/settings/categories.js";
import { loadData } from "./pages/settings/data.js";
import { loadImport } from "./pages/settings/import.js";
import { loadShareCard } from "./pages/settings/sharing.js";
import { loadUpdatesCard } from "./pages/settings/updates.js";
import { loadSubscriptions } from "./pages/subscriptions.js";
import { loadTransactions } from "./pages/transactions.js";
import { keepVisible } from "./rows.js";
import { setStatus, status } from "./state.js";
import { $, esc, money } from "./util.js";

// ---------- routing ----------

const VIEWS = ["dashboard", "accounts", "budget", "review", "subscriptions", "transactions", "merchants", "rules", "settings"];

// "#settings/connect" shows Settings and scrolls to the element with id "connect".
export async function route() {
  let [view, anchor] = (location.hash.slice(1) || "dashboard").split("/");
  if (!VIEWS.includes(view)) view = "dashboard";
  const hasData = !!status.mode;
  if (!hasData && view !== "settings") view = "welcome";

  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== `view-${view}`));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.hash === `#${view}`));
  movePill();

  const loaders = { settings: () => Promise.all([loadCategories(), loadImport(), status.remote ? null : loadData(),
                                                 status.remote ? null : loadUpdatesCard(), loadShareCard()]), dashboard: loadDashboard, budget: loadBudget, review: () => { keepVisible.clear(); return loadReview(); }, subscriptions: loadSubscriptions, transactions: () => { keepVisible.clear(); return loadTransactions(); }, merchants: loadMerchants, rules: loadRules, accounts: loadAccounts };
  await Promise.all([loaders[view]?.(), hasData && loadGuide(view)]);
  if (view === "settings") showConnectState(anchor === "connect");
  if (anchor) document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// The pill behind the current tab. The first time it just appears; after that it glides.
// With no current tab (the welcome page) it fades out where it is.
function movePill() {
  const pill = $(".nav-pill"), tab = $("#nav a.active");
  if (tab) {
    pill.style.transform = `translateX(${tab.offsetLeft}px)`;
    pill.style.width = `${tab.offsetWidth}px`;
  }
  pill.style.opacity = tab ? 1 : 0;
  if (!pill.classList.contains("glide")) requestAnimationFrame(() => pill.classList.add("glide"));
  // In a narrow window the tabs scroll sideways: bring the current one into view.
  const nav = $("#nav");
  if (tab && (tab.offsetLeft < nav.scrollLeft || tab.offsetLeft + tab.offsetWidth > nav.scrollLeft + nav.clientWidth)) {
    nav.scrollTo({ left: tab.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2, behavior: "smooth" });
  }
}

// ← and → go to the previous or next tab, stopping at the ends. They're left alone
// while typing or picking in a field, in an open menu or dialog, and in a table that
// scrolls sideways, where the arrows already mean something.
document.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const t = e.target;
  if (t.closest?.("input, textarea, select, [contenteditable], [role=menu]") || $("dialog[open]")) return;
  const wrap = t.closest?.(".table-wrap");
  if (wrap && wrap.scrollWidth > wrap.clientWidth) return;
  const tabs = [...document.querySelectorAll("#nav a")];
  const i = tabs.findIndex((a) => a.classList.contains("active"));
  const next = tabs[i + (e.key === "ArrowRight" ? 1 : -1)];
  if (i < 0 || !next) return;
  e.preventDefault();
  location.hash = next.hash;
});
// A wider window or a review count appearing moves the tabs; the pill follows without gliding.
const tabsMoved = new ResizeObserver(() => {
  $(".nav-pill").classList.remove("glide");
  movePill();
});
for (const el of [$("#nav"), ...document.querySelectorAll("#nav a")]) tabsMoved.observe(el);

export async function refreshStatus() {
  setStatus(await api("/api/status"));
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

export const shortDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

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
