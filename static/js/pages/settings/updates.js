// Settings: update checks (Mac app only).
import { api } from "../../api.js";
import { status } from "../../state.js";
import { $, esc } from "../../util.js";

// ---------- updates (Mac app only) ----------

export async function checkForUpdate(force = false) {
  if (!status.desktop) return null;
  const u = await api(`/api/update${force ? "?force=true" : ""}`);
  const banner = $("#update-banner");
  banner.hidden = !u.available;
  if (u.available) {
    banner.innerHTML = `<div><b>Penny ${esc(u.latest)} is out.</b> You have ${esc(u.current)}.
        ${u.notes ? `<div class="meta update-notes">${esc(u.notes)}</div>` : ""}</div>
      <div class="row">
        <a class="btn small" href="${esc(u.url)}" target="_blank" rel="noopener">Download</a>
        <button class="link-btn" data-update-dismiss="${esc(u.latest)}">Not now</button>
      </div>`;
  }
  return u;
}

export async function loadUpdatesCard() {
  $("#updates-card").hidden = !status.desktop;
  if (!status.desktop) return;
  const u = await api("/api/update");
  $("#app-version").textContent = `Version ${u.current}`;
  $("#updates-on").checked = u.enabled;
}

$("#updates-on").onchange = async (e) => {
  await api("/api/update", { method: "POST", body: { enabled: e.target.checked } });
};
$("#update-check").onclick = async () => {
  const msg = $("#update-msg");
  msg.className = "msg"; msg.textContent = "Checking…";
  try {
    const u = await checkForUpdate(true);
    msg.textContent = !u.enabled ? "Turn on the checkbox above to check."
      : u.available ? `Penny ${u.latest} is available. See the note at the top.` : "You have the newest version.";
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  }
};
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-update-dismiss]");
  if (!btn) return;
  $("#update-banner").hidden = true;
  await api("/api/update", { method: "POST", body: { dismiss: btn.dataset.updateDismiss } });
});
