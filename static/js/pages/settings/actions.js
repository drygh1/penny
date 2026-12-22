// Settings: sync, connect, demo data, disconnect, delete, stop.
import { api } from "../../api.js";
import { refreshStatus, route } from "../../router.js";
import { $ } from "../../util.js";

// ---------- settings & actions ----------

// msg is the status line to report into, or null to use alerts.
async function runAction(action, msg) {
  const show = (text, isError = false) => {
    if (!msg) { if (isError) alert(text); return; }
    msg.className = isError ? "msg error" : "msg";
    msg.textContent = text;
  };
  try {
    const confirmations = {
      disconnect: "Disconnect SimpleFIN? Everything already downloaded stays in Penny. You can reconnect anytime with a new setup token.",
      "delete-all-data": "Delete all accounts, transactions and saved originals from Penny? A backup is made first, so this can be undone from Settings → Restore a backup.",
    };
    if (confirmations[action] && !confirm(confirmations[action])) return;
    show({ sync: "Syncing…", demo: "Loading demo data…", disconnect: "Disconnecting…", "delete-all-data": "Deleting…" }[action]);
    const res = await api(`/api/${action}`, { method: "POST" });
    show({
      sync: () => syncSummary(res),
      disconnect: () => "Disconnected. Your data is still here.",
      "delete-all-data": () => `Deleted. A backup was saved first in ${res.backup_dir}.`,
    }[action]?.() ?? "Done.");
    await refreshStatus();
    if (action === "demo") location.hash = "dashboard";
    await route();
  } catch (err) {
    show(err.message, true);
  }
}

function syncSummary(res) {
  let s = `Synced ${res.accounts} accounts and ${res.transactions} transactions.`;
  if (res.errors?.length) s += ` SimpleFIN reported: ${res.errors.join("; ")}`;
  return s;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (btn) runAction(btn.dataset.action, btn.closest("#view-settings") ? $("#data-msg") : null);
});

$("#sync-btn").onclick = async () => {
  const btn = $("#sync-btn");
  btn.disabled = true; btn.textContent = "Syncing…";
  try {
    const res = await api("/api/sync", { method: "POST" });
    if (res.errors?.length) alert(syncSummary(res));
    await refreshStatus();
    await route();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false; btn.textContent = "Sync";
  }
};

$("#connect-form").onsubmit = async (e) => {
  e.preventDefault();
  const msg = $("#connect-msg"), btn = e.target.querySelector("button");
  msg.className = "msg"; msg.textContent = "Connecting and downloading your transactions. This can take a minute…";
  btn.disabled = true;
  try {
    const res = await api("/api/simplefin/connect", { method: "POST", body: { setup_token: $("#setup-token").value } });
    $("#setup-token").value = "";
    msg.textContent = syncSummary(res);
    await refreshStatus();
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

$("#stop-btn").onclick = async () => {
  await api("/api/shutdown", { method: "POST" }).catch(() => {});
  document.body.innerHTML = `<main><div class="card welcome">
    <h1>Penny has stopped</h1>
    <p>Open the Penny app to start it again. You can close this tab.</p>
  </div></main>`;
};
