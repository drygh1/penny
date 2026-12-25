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
        ${u.can_install
          ? `<button class="btn small" data-update-install>Update now</button>`
          : `<a class="btn small" href="${esc(u.url)}" target="_blank" rel="noopener">Download</a>`}
        <button class="link-btn" data-update-dismiss="${esc(u.latest)}">Not now</button>
      </div>
      <div class="msg" id="update-progress" role="status"></div>`;
    banner.dataset.url = u.url;
  }
  return u;
}

// "Update now": the server downloads and checks the new version, then Penny quits and
// reopens as the new version (app/mac/updater.py). If it can't, offer the download.
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-update-install]");
  if (!btn) return;
  const msg = $("#update-progress");
  btn.disabled = true;
  msg.className = "msg";
  msg.textContent = "Downloading and checking the new version. This takes a minute or so…";
  try {
    await api("/api/update/install", { method: "POST" });
    msg.textContent = "Restarting Penny…";
  } catch (err) {
    btn.disabled = false;
    msg.className = "msg error";
    msg.innerHTML = `${esc(err.message)} <a href="${esc($("#update-banner").dataset.url)}" target="_blank" rel="noopener">Download it instead</a>`;
  }
});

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
